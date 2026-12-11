const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "page.tsx"), "utf8");
const sourceFile = ts.createSourceFile("page.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const declarations = sourceFile.statements.filter((statement) => ts.isFunctionDeclaration(statement) && ["volumeActionSubmittedMessage", "volumesForProject", "isCurrentVolumeProjectRequest", "filterVolumesByQuery", "draftSuccessorForVolume"].includes(statement.name?.text));
assert.equal(declarations.length, 5, "volume action feedback, project ownership, local search, and successor recovery should stay testable");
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
  const opening = ts.isJsxSelfClosingElement(element) ? element : element.openingElement;
  return opening.attributes.properties.find((attribute) =>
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
    editedScope: null,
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
    setPlanDraftEditedScope(value) { state.editedScope = typeof value === "function" ? value(state.editedScope) : value; },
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

function createVolumeSingleFlightHarness({ onRefresh } = {}) {
  const state = {
    busy: [],
    errors: [],
    messages: [],
    planErrors: [],
    confirmationVolumeIds: [],
    editingVolumeIds: [],
    editedScopes: [],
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
    setPlanDraftEditedScope(value) { state.editedScopes.push(value); },
    setPlanDraftStorageError(value) { state.storageErrors.push(value); },
    setSealConfirmationVolumeId(value) { state.confirmationVolumeIds.push(value); },
    setEditingVolumeId(value) { state.editingVolumeIds.push(value); },
    showActionError(reason, fallback) { state.errors.push(reason instanceof TestApiError ? reason.message : fallback); },
    pollerRef: { current: { refresh() { state.refreshes += 1; onRefresh?.(); } } },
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

function createVolumePlanLeaveGuardHarness({ storageFails = true, confirmResult = false, apiHandler } = {}) {
  const component = sourceFile.statements.find((statement) => ts.isFunctionDeclaration(statement)
    && statement.name?.text === "VolumesPage");
  const boundary = component.body.statements.findIndex((statement) => ts.isVariableStatement(statement)
    && statement.declarationList.declarations.some((declaration) => declaration.name.getText(sourceFile) === "syncLabel"));
  assert.ok(boundary > 0, "the volume plan lifecycle should remain testable without rendering JSX");
  const statements = component.body.statements.slice(0, boundary);
  const stateNames = statements.filter(ts.isVariableStatement).flatMap((statement) =>
    [...statement.declarationList.declarations].filter((declaration) => ts.isArrayBindingPattern(declaration.name)
      && declaration.initializer && ts.isCallExpression(declaration.initializer)
      && declaration.initializer.expression.getText(sourceFile) === "useState")
      .map((declaration) => declaration.name.elements[0].name.getText(sourceFile)));
  const cancelButton = jsxElements(sourceFile).find((element) => element.openingElement.tagName.getText(sourceFile) === "button"
    && jsxAttribute(element, "onClick")?.getText(sourceFile).includes("setEditingVolumeId(null)"));
  assert.ok(cancelButton, "the plan editor should keep an explicit cancel action");
  const cancelHandler = jsxAttribute(cancelButton, "onClick").initializer.expression.getText(sourceFile);
  const setup = sourceFile.statements.filter((statement) => ts.isVariableStatement(statement)
    || (ts.isFunctionDeclaration(statement) && statement !== component)).map((statement) => statement.getText(sourceFile));
  const lifecycle = ts.transpileModule([
    ...setup,
    `exports.render = function(params) { ${statements.map((statement) => statement.getText(sourceFile)).join("\n")}
      const volume = projectVolumes.find((item) => item.id === editingVolumeId);
      return { editSuccessorPlan, resumeSuccessorRun, activePlanDraftStorageScope, cancelEditing: ${cancelHandler} };
    };`,
  ].join("\n"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
  const draftModule = {};
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join(__dirname, "../../../volume-plan-draft.ts"), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText, { exports: draftModule });
  const params = { id: "project-a" };
  const volume = successorVolume();
  const state = { volumes: [volume, successorVolume("volume-b", 2)], loadedProjectId: params.id, planDraftEditedScope: null };
  const refs = [];
  const storage = new Map();
  const listeners = { window: new Map(), document: new Map() };
  const confirmCalls = [];
  const historyCalls = [];
  const requests = [];
  const location = new URL("http://localhost/projects/project-a/volumes");
  const register = (target, type, listener) => {
    const callbacks = listeners[target].get(type) || [];
    listeners[target].set(type, [...callbacks, listener]);
  };
  const unregister = (target, type, listener) => {
    listeners[target].set(type, (listeners[target].get(type) || []).filter((callback) => callback !== listener));
  };
  const dispatch = (target, type, event) => {
    for (const listener of [...(listeners[target].get(type) || [])]) {
      listener(event);
      if (event.immediatePropagationStopped) break;
    }
  };
  class MockElement {
    constructor(anchor) { this.anchor = anchor; }
    closest() { return this.anchor; }
  }
  const history = {
    state: { page: "volumes" },
    pushState(value, title, href) { historyCalls.push(href); location.href = new URL(href, location.href).href; this.state = value; },
    replaceState(value, title, href) { historyCalls.push(href); location.href = new URL(href, location.href).href; this.state = value; },
  };
  let stateIndex = 0;
  let refIndex = 0;
  let effects = [];
  let cleanup;
  let actions;
  const runtime = {
    exports: {},
    ...draftModule,
    JSON,
    URL,
    Element: MockElement,
    ApiError: class extends Error {},
    useState(initial) {
      const name = stateNames[stateIndex++];
      if (!Object.hasOwn(state, name)) state[name] = typeof initial === "function" ? initial() : initial;
      return [state[name], (value) => { state[name] = typeof value === "function" ? value(state[name]) : value; }];
    },
    useRef(initial) {
      const index = refIndex++;
      if (!refs[index]) refs[index] = { current: initial };
      return refs[index];
    },
    useEffect(callback) { effects.push(callback); },
    api(endpoint, options) {
      requests.push({ endpoint, options });
      return apiHandler ? apiHandler(endpoint, options) : Promise.resolve({ ok: true });
    },
    window: {
      location,
      history,
      confirm(message) { confirmCalls.push(message); return confirmResult; },
      addEventListener(type, listener) { register("window", type, listener); },
      removeEventListener(type, listener) { unregister("window", type, listener); },
      sessionStorage: {
        getItem(key) { return storage.get(key) ?? null; },
        setItem(key, value) { if (storageFails) throw new Error("synthetic storage unavailable"); storage.set(key, value); },
        removeItem(key) { storage.delete(key); },
      },
    },
    document: {
      addEventListener(type, listener) { register("document", type, listener); },
      removeEventListener(type, listener) { unregister("document", type, listener); },
    },
  };
  vm.runInNewContext(lifecycle, runtime);
  const render = ({ persist = false } = {}) => {
    stateIndex = 0;
    refIndex = 0;
    effects = [];
    actions = runtime.exports.render(params);
    if (persist) {
      const persistence = effects.find((effect) => effect.toString().includes("sessionStorage.setItem"));
      assert.ok(persistence, "the harness should execute the real draft storage effect");
      persistence();
      return render();
    }
    cleanup?.();
    const guard = effects.find((effect) => effect.toString().includes("beforeunload"));
    assert.ok(guard, "unsaved volume plans should install a testable navigation guard effect");
    cleanup = guard();
  };
  render();
  return {
    state, params, volume, listeners, confirmCalls, historyCalls, requests, location, storage,
    draftKey: draftModule.volumePlanDraftStorageKey(params.id, volume.id, volume.auto_cross_volume_checkpoint),
    render,
    open(nextVolume = volume) { actions.editSuccessorPlan(nextVolume); render({ persist: true }); },
    edit(patch) {
      state.planDraftEditedScope = actions.activePlanDraftStorageScope;
      state.planDraft = { ...state.planDraft, ...patch };
      render({ persist: true });
    },
    recoverStorage() { storageFails = false; render({ persist: true }); },
    async submit() { await actions.resumeSuccessorRun(volume, true); render(); },
    cancel() { actions.cancelEditing(); render(); },
    unmount() { cleanup?.(); },
    unload() {
      const event = { defaultPrevented: false, returnValue: undefined, preventDefault() { this.defaultPrevented = true; } };
      dispatch("window", "beforeunload", event);
      return event;
    },
    click(href, overrides = {}) {
      const anchor = { href, target: "", hasAttribute(name) { return name === "download" && Boolean(overrides.download); } };
      const event = {
        target: new MockElement(anchor), button: 0, defaultPrevented: false, immediatePropagationStopped: false,
        preventDefault() { this.defaultPrevented = true; },
        stopImmediatePropagation() { this.immediatePropagationStopped = true; },
        ...overrides,
      };
      dispatch("document", "click", event);
      return event;
    },
    back(href) {
      location.href = href;
      const event = { immediatePropagationStopped: false, stopImmediatePropagation() { this.immediatePropagationStopped = true; } };
      dispatch("window", "popstate", event);
      return event;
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

test("volume search matches Chinese title, status, and goal without changing volume identity or order", () => {
  const volumes = [
    { id: "volume-a", volume_number: 1, title: "潮汐初响", status: "DRAFT", volume_goal: "找到风暴预警来源" },
    { id: "volume-b", volume_number: 2, title: "远岸来信", status: "RUNNING", volume_goal: "修复旧港通讯" },
    { id: "volume-c", volume_number: 3, title: "终章回声", status: "SEALED", volume_goal: "等待潮汐" },
  ];

  for (const query of ["初响", "RUNNING", "旧港"]) {
    const matches = Array.from(helper.filterVolumesByQuery(volumes, query), (volume) => volume.id);
    assert.deepEqual(matches.length > 0 ? matches : [], [
      "初响".includes(query) ? "volume-a" : "volume-b",
    ], `the query ${query} should match the intended volume field`);
  }
  assert.deepEqual(
    Array.from(helper.filterVolumesByQuery(volumes, "远岸"), (volume) => volume.id),
    ["volume-b"],
  );
  assert.deepEqual(
    Array.from(helper.filterVolumesByQuery(volumes, ""), (volume) => volume.id),
    ["volume-a", "volume-b", "volume-c"],
    "an empty query should restore all volumes in their original order",
  );
});

test("volume search is case-insensitive for English and trims surrounding whitespace", () => {
  const volumes = [
    { id: "volume-a", title: "North Gate", status: "RUNNING", volume_goal: "Find the Archive" },
    { id: "volume-b", title: "South Gate", status: "DRAFT", volume_goal: "Wait for the tide" },
  ];

  assert.deepEqual(
    Array.from(helper.filterVolumesByQuery(volumes, "  nOrTh gAtE  "), (volume) => volume.id),
    ["volume-a"],
  );
  assert.deepEqual(
    Array.from(helper.filterVolumesByQuery(volumes, "aRcHiVe"), (volume) => volume.id),
    ["volume-a"],
  );
});

test("no-match volume search offers a clear action and preserves the original volume IDs for actions", () => {
  const noMatch = helper.filterVolumesByQuery([
    { id: "volume-a", title: "潮汐初响", status: "DRAFT", volume_goal: "找到来源" },
  ], "不存在的目标");
  assert.equal(Array.from(noMatch).length, 0);
  assert.match(source, /没有匹配的卷。请更换关键词或[\s\S]*?清除搜索/,
    "a non-empty search with no result should explain how to restore the list");
  assert.match(source, /aria-label="搜索卷"/);
  assert.match(source, /onClick=\{\(\) => setVolumeSearch\(""\)\}/,
    "the empty state should clear the search query");
  assert.match(source, /\{filteredVolumes\.length \? filteredVolumes\.map\(\(volume\) => \{/);
  assert.match(source, /key=\{volume\.id\}/,
    "filtering should retain the original volume object as each card's key");
  assert.match(source, /void action\(volume, "extend"/,
    "actions inside a filtered card should still receive the original volume object and id");
  assert.match(source, /void resumeSuccessorRun\(volume, false\)/,
    "successor continuation should remain bound to the original volume object");
});

test("project changes reset the volume search query", () => {
  assert.match(source, /setLoadedProjectId\(null\);\s*setVolumes\(\[\]\);\s*setVolumeSearch\(""\)/,
    "switching projects should not carry the previous volume query into the new project");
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
  assert.match(source, /setPlanDraftStorageError\(null\);\s*setPlanDraftEditedScope\(null\);\s*setError\(""\)/);
  assert.match(source, /function editSuccessorPlan\(volume: Volume\) \{\s*setPlanDraftStorageError\(null\)/);
});

test("a failed temporary write of unchanged server plan values does not block leaving", () => {
  const page = createVolumePlanLeaveGuardHarness();
  page.open();

  assert.ok(page.state.planDraftStorageError, "the dependency failure must actually occur in this fixture");
  assert.equal(page.unload().defaultPrevented, false);
  assert.equal(page.click("http://localhost/projects/project-a/chapters").defaultPrevented, false);
  assert.equal(page.confirmCalls.length, 0, "unmodified server values must not trigger a navigation prompt");
});

test("an edited plan with failed temporary storage requests browser unload confirmation", () => {
  const page = createVolumePlanLeaveGuardHarness();
  page.open();
  page.edit({ goal: "合成修改后的卷目标" });

  const unload = page.unload();

  assert.equal(unload.defaultPrevented, true);
  assert.equal(unload.returnValue, "");
  assert.equal(page.state.planDraft.goal, "合成修改后的卷目标");
});

test("rejecting internal navigation retains the unsaved plan and stops later route handlers", () => {
  const page = createVolumePlanLeaveGuardHarness();
  page.open();
  page.edit({ conflict: "合成未存冲突" });
  const before = JSON.stringify(page.state.planDraft);
  let routeChanges = 0;
  const click = page.click("http://localhost/projects/project-a/chapters");
  if (!click.immediatePropagationStopped) routeChanges += 1;

  assert.equal(click.defaultPrevented, true);
  assert.equal(click.immediatePropagationStopped, true);
  assert.equal(routeChanges, 0);
  assert.equal(page.confirmCalls.length, 1);
  assert.equal(JSON.stringify(page.state.planDraft), before);
  assert.equal(page.unload().defaultPrevented, true, "rejecting navigation must leave protection active");
});

test("accepting internal navigation allows the original route change", () => {
  const page = createVolumePlanLeaveGuardHarness({ confirmResult: true });
  page.open();
  page.edit({ goal: "已明确允许离开的合成内容" });

  const click = page.click("http://localhost/projects/project-a/chapters");

  assert.equal(page.confirmCalls.length, 1);
  assert.equal(click.defaultPrevented, false);
  assert.equal(click.immediatePropagationStopped, false);
});

test("rejecting browser back restores the plan editor URL and preserves edited text", () => {
  const page = createVolumePlanLeaveGuardHarness();
  page.open();
  page.edit({ closingState: '{"world.status":"synthetic-edited"}' });
  const before = JSON.stringify(page.state.planDraft);

  const event = page.back("http://localhost/projects/project-a/chapters");

  assert.equal(page.confirmCalls.length, 1);
  assert.equal(event.immediatePropagationStopped, true);
  assert.equal(page.location.href, "http://localhost/projects/project-a/volumes");
  assert.equal(JSON.stringify(page.state.planDraft), before);
});

test("accepting browser back does not restore the plan editor URL", () => {
  const page = createVolumePlanLeaveGuardHarness({ confirmResult: true });
  page.open();
  page.edit({ goal: "明确放弃离页保护的合成目标" });

  const event = page.back("http://localhost/projects/project-a/chapters");

  assert.equal(page.confirmCalls.length, 1);
  assert.equal(event.immediatePropagationStopped, false);
  assert.equal(page.location.href, "http://localhost/projects/project-a/chapters");
  assert.deepEqual(page.historyCalls, []);
});

test("successful temporary storage releases the edited plan leave guard", () => {
  const page = createVolumePlanLeaveGuardHarness();
  page.open();
  page.edit({ goal: "本机存储恢复前的合成目标" });
  assert.equal(page.unload().defaultPrevented, true);

  page.recoverStorage();

  assert.equal(page.state.planDraftStorageError, null);
  assert.equal(page.unload().defaultPrevented, false);
  assert.equal(page.click("http://localhost/projects/project-a/chapters").defaultPrevented, false);
  assert.equal(page.confirmCalls.length, 0);
});

test("successful plan submission releases the leave guard", async () => {
  const page = createVolumePlanLeaveGuardHarness();
  page.storage.set(page.draftKey, JSON.stringify({ goal: "合成旧卷目标", conflict: "合成旧冲突", closingState: '{"world.status":"resolved"}' }));
  page.open();
  page.edit({ goal: "待提交的合成卷目标" });
  assert.equal(page.storage.has(page.draftKey), true, "the current unsaved plan should be stored before submission");
  assert.equal(page.unload().defaultPrevented, true);

  await page.submit();

  assert.equal(page.requests.length, 2, "the fixture should exercise both the contract PATCH and original run continuation");
  assert.equal(page.state.editingVolumeId, null);
  assert.equal(page.state.planDraftStorageError, null);
  assert.equal(page.storage.has(page.draftKey), false, "successful resume should clear the temporary plan draft");
  assert.equal(page.unload().defaultPrevented, false);
});

test("failed deferred plan save keeps the draft and releases pending state", async () => {
  const request = deferred();
  const page = createVolumePlanLeaveGuardHarness({
    storageFails: false,
    apiHandler: () => request.promise,
  });
  page.open();
  page.edit({ goal: "等待保存失败的合成卷目标" });
  const draftBefore = JSON.stringify(page.state.planDraft);
  assert.equal(page.storage.get(page.draftKey), draftBefore);

  const submission = page.submit();

  assert.equal(page.state.busy, true, "the editor should be pending while the contract request is unresolved");
  assert.equal(page.requests.length, 1, "only the contract PATCH should be pending");
  request.reject(new Error("synthetic contract failure"));
  await submission;

  assert.equal(page.state.busy, false, "the failed request should release the pending state");
  assert.equal(page.state.editingVolumeId, page.volume.id, "failure should keep the editor open");
  assert.equal(JSON.stringify(page.state.planDraft), draftBefore, "failure should preserve the in-memory draft");
  assert.equal(page.storage.get(page.draftKey), draftBefore, "failure should preserve the temporary draft");
  assert.equal(page.state.error, "无法恢复原自动运行");
});

test("failed successor plan validation releases pending state without requests", async () => {
  const harness = createVolumeSingleFlightHarness();
  const volume = successorVolume();
  harness.planDraft.closingState = "{invalid json";
  const draftBefore = JSON.stringify(harness.planDraft);
  await harness.resumeSuccessorRun(volume, true);

  assert.deepEqual(harness.state.busy, [true, false]);
  assert.equal(JSON.stringify(harness.planDraft), draftBefore);
  assert.equal(harness.state.planErrors.at(-1), "结束状态必须是有效的 JSON 对象。");
  assert.equal(harness.state.requests.length, 0, "invalid draft input must not submit either request");
  assert.equal(harness.volumeActionLock.current, null, "failed save must release the resume lock");
});

test("successor plan fields stay disabled and announce save-and-resume while pending", () => {
  const form = jsxElements(sourceFile).find((element) => element.openingElement.tagName.getText(sourceFile) === "div"
    && jsxAttribute(element, "className")?.getText(sourceFile).includes("successor-plan-form"));
  assert.ok(form, "the successor plan editor should remain a bounded form group");

  const textareas = [];
  const collectTextareas = (node) => {
    if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(sourceFile) === "textarea") textareas.push(node);
    ts.forEachChild(node, collectTextareas);
  };
  collectTextareas(form);
  assert.equal(textareas.length, 3, "all three successor plan fields should remain present");
  for (const textarea of textareas) {
    assert.equal(jsxAttribute(textarea, "disabled")?.initializer?.getText(sourceFile), "{busy}");
  }

  const buttons = jsxElements(form).filter((element) => element.openingElement.tagName.getText(sourceFile) === "button");
  const save = buttons.find((element) => element.getText(sourceFile).includes("保存并从原检查点继续"));
  const cancel = buttons.find((element) => element.getText(sourceFile).includes("取消"));
  assert.ok(save && cancel, "save and cancel controls should remain available in the plan editor");
  for (const button of [save, cancel]) {
    assert.equal(jsxAttribute(button, "disabled")?.initializer?.getText(sourceFile), "{busy}");
  }

  assert.equal(jsxAttribute(form, "aria-busy")?.initializer?.getText(sourceFile), "{busy}");
  const status = jsxElements(form).find((element) => jsxAttribute(element, "role")?.initializer?.getText(sourceFile) === '"status"');
  assert.ok(status, "pending save and resume should expose a status announcement");
  assert.match(status.getText(sourceFile), /正在.*(?:提交|保存)/);
  assert.match(status.getText(sourceFile), /继续|恢复/);
});

test("explicitly cancelling plan editing releases the leave guard", () => {
  const page = createVolumePlanLeaveGuardHarness();
  page.open();
  page.edit({ goal: "明确取消的合成卷目标" });
  assert.equal(page.unload().defaultPrevented, true);

  page.cancel();

  assert.equal(page.state.editingVolumeId, null);
  assert.equal(page.state.planDraftStorageError, null);
  assert.equal(page.unload().defaultPrevented, false);
  assert.equal(page.requests.length, 0);
});

test("old plan storage failures cannot protect another project, volume, or returning scope", () => {
  for (const dimension of ["project", "volume"]) {
    const page = createVolumePlanLeaveGuardHarness();
    page.open();
    page.edit({ goal: "旧作用域合成目标" });
    assert.equal(page.unload().defaultPrevented, true);

    if (dimension === "project") page.params.id = "project-b";
    else page.state.editingVolumeId = "volume-b";
    page.render();
    assert.equal(page.unload().defaultPrevented, false, `stale ${dimension} storage failure must not block the current page`);

    if (dimension === "project") page.params.id = "project-a";
    else page.state.editingVolumeId = "volume-a";
    page.render();
    assert.equal(page.unload().defaultPrevented, false, `a returning ${dimension} must not revive the old storage error generation`);
    assert.equal(page.confirmCalls.length, 0);
  }
});

test("unmount removes all unsaved plan navigation listeners", () => {
  const page = createVolumePlanLeaveGuardHarness();
  page.open();
  page.edit({ goal: "卸载前的合成卷目标" });
  assert.equal(page.unload().defaultPrevented, true);

  page.unmount();

  for (const callbacks of [...page.listeners.window.values(), ...page.listeners.document.values()]) {
    assert.equal(callbacks.length, 0);
  }
  assert.equal(page.unload().defaultPrevented, false);
  assert.equal(page.click("http://localhost/projects/project-a/chapters").defaultPrevented, false);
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

test("a failed successor start refreshes the created draft and its card starts without creating it again", async () => {
  const sealedVolume = { ...successorVolume("sealed-volume", 1), status: "SEALED" };
  const createdDraft = {
    id: "volume-next",
    volume_number: 2,
    status: "DRAFT",
    source_snapshot: { volume_id: sealedVolume.id },
  };
  let visibleVolumes = [sealedVolume];
  const harness = createVolumeSingleFlightHarness({
    onRefresh() { visibleVolumes = [sealedVolume, createdDraft]; },
  });

  const attempt = harness.startNextVolume(sealedVolume);
  harness.state.requests[0].resolve({ volume: { id: createdDraft.id, volume_number: createdDraft.volume_number } });
  await new Promise((resolve) => setImmediate(resolve));
  harness.state.requests[1].reject(new Error("synthetic successor start failure"));
  await attempt;

  assert.deepEqual(harness.state.requests.map((request) => request.path), [
    "/projects/project-a/volumes/sealed-volume/next",
    "/projects/project-a/volumes/volume-next/start",
  ], "a failed start should leave the created successor available for recovery");
  assert.equal(harness.state.errors.at(-1), "无法开始下一卷", "the start failure remains visible after the directory refresh");
  assert.equal(harness.state.refreshes, 1, "a prepared successor must refresh the volume directory after start failure");
  assert.equal(helper.draftSuccessorForVolume(sealedVolume, visibleVolumes), createdDraft,
    "the refreshed draft is linked back to its sealed source volume");

  const recoveredStartButton = jsxElements(sourceFile).find((element) =>
    element.openingElement.tagName.getText(sourceFile) === "button"
      && element.getText(sourceFile).includes("启动已创建的下一卷"));
  assert.ok(recoveredStartButton, "the recovered draft card should expose a direct start action");
  let directStart;
  invokeClick(recoveredStartButton, {
    volume: createdDraft,
    action(volume, path) { directStart = harness.action(volume, path); },
  });
  assert.equal(harness.state.requests.length, 3, "the recovery action should send only the draft start request");
  assert.equal(harness.state.requests[2].path, "/projects/project-a/volumes/volume-next/start");
  harness.state.requests[2].resolve({ status: "RUNNING" });
  await directStart;
  assert.equal(harness.state.requests.filter((request) => request.path.endsWith("/next")).length, 1,
    "starting the recovered draft must not create a second successor");
});

test("successor recovery only matches the next draft created from the sealed volume snapshot", () => {
  const sourceVolume = { id: "sealed-volume", volume_number: 4, status: "SEALED" };
  const matching = {
    id: "matching-draft",
    volume_number: 5,
    status: "DRAFT",
    source_snapshot: { volume_id: sourceVolume.id },
  };
  const mismatchedCandidates = [
    { ...matching, id: "wrong-source", source_snapshot: { volume_id: "another-volume" } },
    { ...matching, id: "wrong-number", volume_number: 6 },
    { ...matching, id: "already-started", status: "RUNNING" },
  ];

  assert.equal(helper.draftSuccessorForVolume(sourceVolume, [matching]), matching);
  for (const candidate of mismatchedCandidates) {
    assert.equal(helper.draftSuccessorForVolume(sourceVolume, [candidate]), null, candidate.id);
  }
});

test("a successor-creation response from an old project does not start or refresh either project", async () => {
  const harness = createVolumeSingleFlightHarness();
  const start = harness.startNextVolume({ id: "sealed-volume", volume_number: 1, status: "SEALED" });

  harness.params.id = "project-b";
  harness.currentProjectScope.current = { projectId: "project-b", generation: 2 };
  harness.state.requests[0].resolve({ volume: { id: "stale-volume", volume_number: 2 } });
  await start;

  assert.equal(harness.state.requests.length, 1, "a stale creation response must not trigger the successor start request");
  assert.deepEqual(harness.state.errors.filter(Boolean), [], "a stale project response must not replace current feedback");
  assert.equal(harness.state.refreshes, 0, "a stale project response must not refresh the current directory");
  assert.deepEqual(harness.state.busy, [true], "the old request must not clear the new project's pending state");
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
  assert.match(action, /catch \(reason: unknown\)\s*\{\s*if \(isCurrentVolumeProjectRequest\(requestScope, currentProjectScope\.current\)\) \{\s*showActionError/);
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
