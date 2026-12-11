const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "project-shell.tsx"), "utf8");
const sourceFile = ts.createSourceFile("project-shell.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const declarations = sourceFile.statements.filter((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "activeNavigationHref");
assert.equal(declarations.length, 1, "sidebar route matching should stay testable");
const compiled = ts.transpileModule(`export ${declarations[0].getText(sourceFile)}`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(compiled, { exports: helper });

const projectStatusDeclarations = sourceFile.statements.filter((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "projectStatusLabel");
assert.equal(projectStatusDeclarations.length, 1, "project status labeling should stay testable");
const projectStatusCompiled = ts.transpileModule(`${projectStatusDeclarations[0].getText(sourceFile)}\nexports.projectStatusLabel = projectStatusLabel;`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const projectStatusHelper = {};
const displayStatusCalls = [];
vm.runInNewContext(projectStatusCompiled, {
  exports: projectStatusHelper,
  displayStatus: (status) => { displayStatusCalls.push(status); return `mapped:${status}`; },
});

const projectLoadFunction = sourceFile.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "isCurrentProjectLoad");
assert.ok(projectLoadFunction, "project summary requests should expose a testable ownership guard");
const projectLoadCompiled = ts.transpileModule(`export ${projectLoadFunction.getText(sourceFile)}`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const projectLoadHelper = {};
vm.runInNewContext(projectLoadCompiled, { exports: projectLoadHelper });

const pageDraftStorageDeclarations = sourceFile.statements.filter((statement) => ts.isFunctionDeclaration(statement)
  && ["readLocalPageDraft", "removeLocalPageDraft"].includes(statement.name?.text || ""));
assert.equal(pageDraftStorageDeclarations.length, 2, "page draft storage access should stay independently testable");
const pageDraftStorageCompiled = ts.transpileModule(
  `${pageDraftStorageDeclarations.map((declaration) => declaration.getText(sourceFile)).join("\n")}\nexports.readLocalPageDraft = readLocalPageDraft; exports.removeLocalPageDraft = removeLocalPageDraft;`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;
const pageDraftStorageHelper = {};
vm.runInNewContext(pageDraftStorageCompiled, { exports: pageDraftStorageHelper, window: { localStorage: {} } });
const pageDraftValidator = sourceFile.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "isPageDraft");
assert.ok(pageDraftValidator, "page draft structure validation should remain testable");
const pageDraftValidatorCompiled = ts.transpileModule(`${pageDraftValidator.getText(sourceFile)}\nexports.isPageDraft = isPageDraft;`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const pageDraftValidatorHelper = {};
vm.runInNewContext(pageDraftValidatorCompiled, { exports: pageDraftValidatorHelper });
const pageDraftDeniedStorageHelper = {};
const deniedStorageWindow = {};
Object.defineProperty(deniedStorageWindow, "localStorage", { get() { throw new Error("storage denied"); } });
vm.runInNewContext(pageDraftStorageCompiled, { exports: pageDraftDeniedStorageHelper, window: deniedStorageWindow });

let projectLoadEffect;
let retryHandler;
const findProjectLoadEffect = (node) => {
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "useEffect"
    && node.arguments[1]?.getText(sourceFile) === "[projectId, projectRetry]") {
    projectLoadEffect = node.arguments[0];
  }
  if (ts.isJsxAttribute(node) && node.name.getText(sourceFile) === "onClick" && node.initializer && ts.isJsxExpression(node.initializer)
    && node.initializer.expression?.getText(sourceFile).includes("setProjectRetry((value) => value + 1)")) {
    retryHandler = node.initializer.expression;
  }
  ts.forEachChild(node, findProjectLoadEffect);
};
findProjectLoadEffect(sourceFile);
assert.ok(projectLoadEffect && ts.isArrowFunction(projectLoadEffect), "the project summary request effect should remain testable");
assert.ok(retryHandler, "the topbar retry button should expose a testable local handler");
const projectLoadRuntimeCompiled = ts.transpileModule(`exports.loadEffect = ${projectLoadEffect.getText(sourceFile)}; exports.retry = ${retryHandler.getText(sourceFile)};`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
  return { promise, resolve, reject };
}

function createProjectLoadHarness(initialProjectId = "project-a") {
  const calls = [];
  const states = [];
  let projectId = initialProjectId;
  let retryCount = 0;
  const requestSequence = { current: 0 };
  const pageDraftSyncSequence = { current: 0 };
  const projectIdRef = { current: initialProjectId };
  const currentProjectRef = { current: null };
  function makeRuntime() {
    const runtime = {};
    vm.runInNewContext(projectLoadRuntimeCompiled, {
      exports: runtime,
      AbortController,
      localStorage: { getItem: () => null },
      projectId,
      projectRetry: retryCount,
      projectLoadSequence: requestSequence,
      pageDraftSyncSequence,
      currentProjectId: projectIdRef,
      currentProjectRef,
      isCurrentProjectLoad: projectLoadHelper.isCurrentProjectLoad,
      readLocalPageDraft(key) { try { return localStorage.getItem(key); } catch { return null; } },
      setCollapsed() {},
      setProjectLoadState(value) { states.push(JSON.parse(JSON.stringify(value))); },
      setProjectRetry(update) { retryCount = typeof update === "function" ? update(retryCount) : update; },
      api(url, options) {
        const request = deferred();
        calls.push({ url, signal: options.signal, ...request });
        return request.promise;
      },
    });
    return runtime;
  }
  return {
    calls,
    states,
    requestSequence,
    projectIdRef,
    get retryCount() { return retryCount; },
    get projectId() { return projectId; },
    setProjectId(value) {
      projectId = value;
      projectIdRef.current = value;
    },
    loadEffect() { return makeRuntime().loadEffect(); },
    retry() {
      const retryRuntime = {};
      vm.runInNewContext(`exports.retry = ${retryHandler.getText(sourceFile)};`, {
        exports: retryRuntime,
        projectId,
        setProjectLoadState(value) { states.push(JSON.parse(JSON.stringify(value))); },
        setProjectRetry(update) { retryCount = typeof update === "function" ? update(retryCount) : update; },
      });
      retryRuntime.retry();
    },
  };
}

async function flushPromises() {
  for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
}

let drawerPathEffect;
let drawerPathEffectDependencies;
const findDrawerPathEffect = (node) => {
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "useEffect"
    && node.arguments[1]?.getText(sourceFile) === "[pathname]") {
    drawerPathEffect = node.arguments[0];
    drawerPathEffectDependencies = node.arguments[1];
  }
  ts.forEachChild(node, findDrawerPathEffect);
};
findDrawerPathEffect(sourceFile);
assert.ok(drawerPathEffect && ts.isArrowFunction(drawerPathEffect), "mobile drawer route cleanup should remain directly testable");
const drawerPathEffectCompiled = ts.transpileModule(`exports.closeOnPathChange = ${drawerPathEffect.getText(sourceFile)};`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;

let drawerFocusEffect;
let drawerFocusEffectDependencies;
const findDrawerFocusEffect = (node) => {
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "useEffect"
    && node.arguments[1]?.getText(sourceFile) === "[drawer]") {
    drawerFocusEffect = node.arguments[0];
    drawerFocusEffectDependencies = node.arguments[1];
  }
  ts.forEachChild(node, findDrawerFocusEffect);
};
findDrawerFocusEffect(sourceFile);
assert.ok(drawerFocusEffect && ts.isArrowFunction(drawerFocusEffect), "drawer focus containment should remain directly testable");
assert.equal(drawerFocusEffectDependencies?.getText(sourceFile), "[drawer]");
const drawerFocusEffectCompiled = ts.transpileModule(`exports.containFocus = ${drawerFocusEffect.getText(sourceFile)};`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;

function runDrawerPathEffect(drawerOpen) {
  const runtime = {
    exports: {},
    drawer: drawerOpen,
    setDrawer(value) {
      runtime.drawer = typeof value === "function" ? value(runtime.drawer) : value;
    },
  };
  vm.runInNewContext(drawerPathEffectCompiled, runtime);
  runtime.exports.closeOnPathChange();
  return runtime.drawer;
}

function createFocusable(name, options = {}) {
  const element = {
    name,
    display: options.display || "block",
    visibility: options.visibility || "visible",
    ariaDisabled: options.ariaDisabled || null,
    focusCount: 0,
    focus() { element.focusCount += 1; element.document.activeElement = element; },
    getAttribute(attribute) { return attribute === "aria-disabled" ? element.ariaDisabled : null; },
    document: null,
  };
  return element;
}

function createDrawerFocusHarness(candidates) {
  const sidebar = {
    focusCount: 0,
    focus() { sidebar.focusCount += 1; document.activeElement = sidebar; },
    contains(node) { return node === sidebar || candidates.includes(node); },
    querySelectorAll() { return candidates; },
  };
  const menu = { focusCount: 0, focus() { menu.focusCount += 1; document.activeElement = menu; } };
  const document = { activeElement: null, handler: null, addEventListener(name, handler) { if (name === "keydown") document.handler = handler; }, removeEventListener() {} };
  for (const candidate of candidates) candidate.document = document;
  const runtime = { exports: {}, drawer: true, sidebarRef: { current: sidebar }, menuRef: { current: menu }, setDrawer(value) { runtime.drawer = typeof value === "function" ? value(runtime.drawer) : value; }, document, getComputedStyle(element) { return { display: element.display, visibility: element.visibility }; } };
  vm.runInNewContext(drawerFocusEffectCompiled, runtime);
  const cleanup = runtime.exports.containFocus();
  return { runtime, sidebar, menu, document, cleanup };
}

function keyboardEvent(key, shiftKey = false) {
  return { key, shiftKey, prevented: false, preventDefault() { this.prevented = true; } };
}

test("page draft recovery falls back safely when browser storage is unavailable", () => {
  assert.equal(pageDraftStorageHelper.readLocalPageDraft("draft-key", { getItem: () => "local draft" }), "local draft");
  assert.equal(pageDraftStorageHelper.readLocalPageDraft("draft-key", { getItem() { throw new Error("storage denied"); } }), null);
  assert.doesNotThrow(() => pageDraftStorageHelper.removeLocalPageDraft("draft-key", { removeItem() { throw new Error("storage denied"); } }));
  assert.equal(pageDraftDeniedStorageHelper.readLocalPageDraft("draft-key"), null);
  assert.doesNotThrow(() => pageDraftDeniedStorageHelper.removeLocalPageDraft("draft-key"));
  assert.match(source, /const localRaw = readLocalPageDraft\(key\)/);
  assert.match(source, /setCollapsed\(readLocalPageDraft\("nwe-sidebar-collapsed"\) === "true"\)/);
  assert.match(source, /function toggle\(\) \{ const next = !collapsed; setCollapsed\(next\); try \{ localStorage\.setItem\("nwe-sidebar-collapsed", String\(next\)\); \} catch \{/);
  assert.match(source, /const localServerDraft = project\?\.autonomy_settings\?\.page_drafts\?\.\[pathname\]/);
  assert.match(source, /if \(isPageDraft\(parsed\)\) localDraft = parsed/);
  assert.match(source, /else removeLocalPageDraft\(key\)/);
  assert.match(source, /pageDraftRecoveryOrder\(localDraft, serverDraft\)/);
  assert.match(source, /if \(isPageDraft\(localServerDraft\)\) serverDraft = localServerDraft/);
});

test("nested routes select only the longest matching sidebar destination", () => {
  const hrefs = ["/projects/book", "/projects/book/director", "/projects/book/director/auto"];
  assert.equal(helper.activeNavigationHref("/projects/book/director/auto/runs/42", hrefs), "/projects/book/director/auto");
  assert.equal(helper.activeNavigationHref("/projects/book/director/volume", hrefs), "/projects/book/director");
  assert.equal(helper.activeNavigationHref("/projects/book/characters/42", ["/projects/book/characters"]), "/projects/book/characters");
});

test("route matching respects segment boundaries and active links expose current-page state", () => {
  assert.equal(helper.activeNavigationHref("/projects/book/director-old", ["/projects/book/director"]), null);
  assert.match(source, /const active = href === activeHref/);
  assert.match(source, /aria-current=\{active \? "page" : undefined\}/);
});

test("mobile navigation drawer closes when the pathname changes", () => {
  assert.equal(runDrawerPathEffect(true), false);
});

test("mobile navigation drawer stays open when a rerender keeps the pathname", () => {
  assert.equal(drawerPathEffectDependencies.getText(sourceFile), "[pathname]");
  let drawerOpen = false;
  let previousPathname;
  const render = (pathname) => {
    if (previousPathname !== pathname) drawerOpen = runDrawerPathEffect(drawerOpen);
    previousPathname = pathname;
  };

  render("/projects/book/planning");
  drawerOpen = true;
  render("/projects/book/planning");

  assert.equal(drawerOpen, true);
});

test("Escape continues to close the drawer and restore menu-button focus", () => {
  const harness = createDrawerFocusHarness([createFocusable("first-link")]);
  const event = keyboardEvent("Escape");
  harness.document.handler(event);

  assert.equal(event.prevented, true);
  assert.equal(harness.runtime.drawer, false);
  assert.equal(harness.menu.focusCount, 1);
  harness.cleanup?.();
});

test("opening the drawer focuses its first visible enabled navigation link", () => {
  const hidden = createFocusable("hidden-link", { display: "none" });
  const disabled = createFocusable("disabled-link", { ariaDisabled: "true" });
  const first = createFocusable("first-link");
  const second = createFocusable("second-link");
  const harness = createDrawerFocusHarness([hidden, disabled, first, second]);

  assert.equal(first.focusCount, 1);
  assert.equal(second.focusCount, 0);
  assert.equal(harness.sidebar.focusCount, 0);
  harness.cleanup?.();
});

test("Tab at the drawer boundary cycles from the last link to the first", () => {
  const first = createFocusable("first-link");
  const last = createFocusable("last-link");
  const harness = createDrawerFocusHarness([first, last]);
  harness.document.activeElement = last;

  const event = keyboardEvent("Tab");
  harness.document.handler(event);

  assert.equal(event.prevented, true);
  assert.equal(first.focusCount, 2, "opening focuses first, then the forward boundary returns to first");
  assert.equal(harness.document.activeElement, first);
  harness.cleanup?.();
});

test("Shift+Tab at the drawer boundary cycles from the first link to the last", () => {
  const first = createFocusable("first-link");
  const last = createFocusable("last-link");
  const harness = createDrawerFocusHarness([first, last]);
  harness.document.activeElement = first;

  const event = keyboardEvent("Tab", true);
  harness.document.handler(event);

  assert.equal(event.prevented, true);
  assert.equal(last.focusCount, 1);
  assert.equal(harness.document.activeElement, last);
  harness.cleanup?.();
});

test("a Tab event that starts outside the drawer is redirected inside", () => {
  const first = createFocusable("first-link");
  const last = createFocusable("last-link");
  const outside = createFocusable("outside");
  const harness = createDrawerFocusHarness([first, last]);
  harness.document.activeElement = outside;

  const forward = keyboardEvent("Tab");
  harness.document.handler(forward);
  assert.equal(forward.prevented, true);
  assert.equal(harness.document.activeElement, first);

  harness.document.activeElement = outside;
  const backward = keyboardEvent("Tab", true);
  harness.document.handler(backward);
  assert.equal(backward.prevented, true);
  assert.equal(harness.document.activeElement, last);
  harness.cleanup?.();
});

test("an empty drawer keeps focus on the sidebar and Escape returns to the menu button", () => {
  const harness = createDrawerFocusHarness([]);
  assert.equal(harness.sidebar.focusCount, 1);

  const event = keyboardEvent("Escape");
  harness.document.handler(event);

  assert.equal(event.prevented, true);
  assert.equal(harness.runtime.drawer, false);
  assert.equal(harness.menu.focusCount, 1);
  harness.cleanup?.();
});

test("the project topbar labels ACTIVE as enabled and delegates other statuses", () => {
  displayStatusCalls.length = 0;
  assert.equal(projectStatusHelper.projectStatusLabel("ACTIVE"), "已启用");
  assert.deepEqual(displayStatusCalls, [], "ACTIVE has a project-specific label");
  assert.equal(projectStatusHelper.projectStatusLabel("DRAFT"), "mapped:DRAFT");
  assert.deepEqual(displayStatusCalls, ["DRAFT"], "non-ACTIVE statuses keep the shared displayStatus mapping");
});

test("project header failure exposes an in-place retry that reloads and shows the successful project name", async () => {
  const harness = createProjectLoadHarness();
  const cleanup = harness.loadEffect();
  assert.equal(harness.calls.length, 1);
  assert.equal(harness.calls[0].url, "/projects/project-a");
  assert.deepEqual(harness.states.at(-1), { projectId: "project-a", status: "loading" });

  harness.calls[0].reject(new Error("synthetic unavailable"));
  await flushPromises();
  assert.deepEqual(harness.states.at(-1), { projectId: "project-a", status: "failed" });
  assert.match(source, /projectState\.status === "failed" \? <span role="alert">/);
  assert.match(source, /无法读取项目。/);
  assert.match(source, /重试<\/button>/);
  assert.match(source, /projectState\.status === "ready" \? <strong>\{project\?\.name \|\| "未命名项目"\}<\/strong>/);

  harness.retry();
  assert.equal(harness.retryCount, 1);
  assert.deepEqual(harness.states.at(-1), { projectId: "project-a", status: "loading" });
  cleanup();
  const retryCleanup = harness.loadEffect();
  assert.equal(harness.calls.length, 2);
  assert.equal(harness.calls[1].url, "/projects/project-a", "retry must fetch the same project again");
  harness.calls[1].resolve({ name: "Recovered project" });
  await flushPromises();
  assert.deepEqual(harness.states.at(-1), { projectId: "project-a", status: "ready", project: { name: "Recovered project" } });
  retryCleanup();
});

test("late project responses cannot replace a newer project or retry state", async () => {
  const harness = createProjectLoadHarness();
  const cleanupA = harness.loadEffect();
  cleanupA();
  harness.setProjectId("project-b");
  const cleanupB = harness.loadEffect();
  assert.equal(harness.calls[0].signal.aborted, true);
  assert.equal(harness.calls[1].url, "/projects/project-b");

  harness.calls[0].resolve({ name: "Stale project A" });
  await flushPromises();
  assert.deepEqual(harness.states.at(-1), { projectId: "project-b", status: "loading" });

  harness.calls[1].resolve({ name: "Current project B" });
  await flushPromises();
  assert.deepEqual(harness.states.at(-1), { projectId: "project-b", status: "ready", project: { name: "Current project B" } });
  cleanupB();
});

test("a superseded same-project request cannot turn a successful retry back into failure", async () => {
  const harness = createProjectLoadHarness();
  const cleanupOld = harness.loadEffect();
  harness.retry();
  cleanupOld();
  const cleanupNew = harness.loadEffect();
  harness.calls[0].reject(new Error("stale failure"));
  await flushPromises();
  assert.deepEqual(harness.states.at(-1), { projectId: "project-a", status: "loading" });
  harness.calls[1].resolve({ name: "Latest project" });
  await flushPromises();
  assert.deepEqual(harness.states.at(-1), { projectId: "project-a", status: "ready", project: { name: "Latest project" } });
  cleanupNew();
});

function pageDraftFunctionSource(name) {
  let functionSource;
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && node.name.getText(sourceFile) === name) functionSource = node.initializer;
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  assert.ok(functionSource && ts.isArrowFunction(functionSource), `${name} should remain directly testable`);
  return functionSource.getText(sourceFile);
}

let pageDraftRecoveryEffect;
const findPageDraftRecoveryEffect = (node) => {
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "useEffect"
    && node.arguments[1]?.getText(sourceFile) === "[pathname, projectId, project]") {
    pageDraftRecoveryEffect = node.arguments[0];
  }
  ts.forEachChild(node, findPageDraftRecoveryEffect);
};
findPageDraftRecoveryEffect(sourceFile);
assert.ok(pageDraftRecoveryEffect && ts.isArrowFunction(pageDraftRecoveryEffect), "page draft recovery effect should remain testable");
const pageDraftRecoveryOrderDeclaration = sourceFile.statements.find((statement) =>
  ts.isFunctionDeclaration(statement) && statement.name?.text === "pageDraftRecoveryOrder");
assert.ok(pageDraftRecoveryOrderDeclaration, "page draft source priority should remain independently testable");
const pageDraftRecoveryOrderCompiled = ts.transpileModule(`${pageDraftRecoveryOrderDeclaration.getText(sourceFile)}\nexports.pageDraftRecoveryOrder = pageDraftRecoveryOrder;`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const pageDraftRecoveryOrderHelper = {};
vm.runInNewContext(pageDraftRecoveryOrderCompiled, { exports: pageDraftRecoveryOrderHelper, Date, Number });
const pageDraftFieldKeyDeclaration = sourceFile.statements.find((statement) =>
  ts.isFunctionDeclaration(statement) && statement.name?.text === "pageDraftFieldKey");
assert.ok(pageDraftFieldKeyDeclaration, "page draft fields should expose a stable identity key");
const pageDraftFieldKeyCompiled = ts.transpileModule(
  `${pageDraftFieldKeyDeclaration.getText(sourceFile)}\nexports.pageDraftFieldKey = pageDraftFieldKey;`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;

class PageDraftHTMLInputElement {
  constructor({ type = "text", value = "initial", checked = false, label = "", sectionTitle = "", name = "", id = "", ariaLabel = "" } = {}) {
    this.tagName = "INPUT";
    this.type = type;
    this._value = value;
    this._checked = checked;
    this.name = name;
    this.id = id;
    this.labels = label ? [{ textContent: label }] : [];
    this.sectionTitle = sectionTitle;
    this.ariaLabel = ariaLabel;
  }
  get value() { return this._value; }
  set value(value) { this._value = value; }
  get checked() { return this._checked; }
  set checked(value) { this._checked = value; }
  getAttribute(name) { return name === "aria-label" ? this.ariaLabel || null : null; }
  closest(selector) {
    return selector === ".section-card"
      ? { querySelector: (query) => query === ".section-heading h2" ? { textContent: this.sectionTitle } : null }
      : null;
  }
  dispatchEvent() {
    if (this.dispatchError) throw new Error("synthetic DOM dispatch failure");
    return true;
  }
}

class PageDraftHTMLTextAreaElement {
  constructor({ value = "initial", label = "", sectionTitle = "" } = {}) {
    this.tagName = "TEXTAREA";
    this._value = value;
    this.labels = label ? [{ textContent: label }] : [];
    this.sectionTitle = sectionTitle;
  }
  get value() { return this._value; }
  set value(value) { this._value = value; }
  getAttribute() { return null; }
  closest(selector) {
    return selector === ".section-card"
      ? { querySelector: (query) => query === ".section-heading h2" ? { textContent: this.sectionTitle } : null }
      : null;
  }
  dispatchEvent() {
    if (this.dispatchError) throw new Error("synthetic DOM dispatch failure");
    return true;
  }
}

const pageDraftFieldKeyHelper = {};
vm.runInNewContext(pageDraftFieldKeyCompiled, {
  exports: pageDraftFieldKeyHelper,
  HTMLInputElement: PageDraftHTMLInputElement,
});
const pageDraftSaveHelperDeclarations = ["isPageDraft", "parsePageDraft", "preserveLegacyPageDrafts"]
  .map((name) => sourceFile.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === name));
assert.ok(pageDraftSaveHelperDeclarations.every(Boolean), "page draft saves should preserve prior legacy copies");
const pageDraftRecoveryCompiled = ts.transpileModule(`exports.recover = ${pageDraftRecoveryEffect.getText(sourceFile)};`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;

function createPageDraftRecoveryHarness(localRaw, serverDraft, options = {}) {
  let recoveryTimer;
  let beforeUnloadHandler;
  const removedKeys = [];
  let localReadCount = 0;
  let localParseCount = 0;
  const validatedDrafts = [];
  const storage = {
    getItem() { return localRaw; },
    removeItem(key) { removedKeys.push(key); },
  };
  const field = options.fields?.[0] || new PageDraftHTMLTextAreaElement({ label: "默认草稿字段", sectionTitle: "草稿测试" });
  const fields = options.fields || [field];
  fields.forEach((item) => { item.dispatchError = Boolean(options.dispatchError); });
  const runtime = {};
  vm.runInNewContext(pageDraftRecoveryCompiled, {
    exports: runtime,
    projectId: "project-a",
    pathname: "/planning",
    project: { autonomy_settings: { page_drafts: { "/planning": serverDraft } } },
    draftKey() { return "nwe-page-draft:project-a:/planning"; },
    readLocalPageDraft(key) { localReadCount += 1; return pageDraftStorageHelper.readLocalPageDraft(key, storage); },
    removeLocalPageDraft(key) {
      pageDraftStorageHelper.removeLocalPageDraft(key, storage);
    },
    pageDraftFieldKey: pageDraftFieldKeyHelper.pageDraftFieldKey,
    isPageDraft(value) { validatedDrafts.push(value); return pageDraftValidatorHelper.isPageDraft(value); },
    pageDraftRecoveryOrder: pageDraftRecoveryOrderHelper.pageDraftRecoveryOrder,
    JSON: { parse(value) { localParseCount += 1; return JSON.parse(value); } },
    editableFields() { return fields; },
    savePageDraft: options.savePageDraft || (() => {}),
    localStorage: storage,
    window: {
      setTimeout(callback) { recoveryTimer = callback; return 1; },
      clearTimeout() {},
      addEventListener(name, handler) { if (name === "beforeunload") beforeUnloadHandler = handler; },
      removeEventListener() {},
    },
    HTMLInputElement: PageDraftHTMLInputElement,
    HTMLTextAreaElement: PageDraftHTMLTextAreaElement,
    Event: class Event { constructor(type, init) { this.type = type; this.bubbles = init.bubbles; } },
  });
  runtime.recover();
  assert.equal(typeof recoveryTimer, "function", "recovery should schedule delayed form restoration");
  recoveryTimer();
  return {
    field,
    fields,
    removedKeys,
    saveBeforeExit() { assert.equal(typeof beforeUnloadHandler, "function"); beforeUnloadHandler(); },
    get localReadCount() { return localReadCount; },
    get localParseCount() { return localParseCount; },
    validatedDrafts,
  };
}

test("invalid local page drafts are removed and recovery continues with the server copy", () => {
  const invalidLocalDrafts = ["{}", '{"values":null}', '"not a draft object"'];
  const serverDraft = pageRecoveryDraft("2026-12-11T00:00:00.000Z", "server draft");

  for (const localRaw of invalidLocalDrafts) {
    const harness = createPageDraftRecoveryHarness(localRaw, serverDraft);
    assert.equal(harness.field.value, "server draft", `server draft should recover after local data ${localRaw}`);
    assert.deepEqual(harness.removedKeys, ["nwe-page-draft:project-a:/planning"]);
  }
});

function pageRecoveryDraft(savedAt, value) {
  const field = new PageDraftHTMLTextAreaElement({ label: "默认草稿字段", sectionTitle: "草稿测试" });
  return { version: 2, saved_at: savedAt, values: [{ key: pageDraftFieldKeyHelper.pageDraftFieldKey(field, 0), value }] };
}

test("page draft recovery prefers the newer local copy", () => {
  const localDraft = pageRecoveryDraft("2026-12-11T01:00:00.000Z", "newer local draft");
  const serverDraft = pageRecoveryDraft("2026-12-11T00:00:00.000Z", "older server draft");
  const harness = createPageDraftRecoveryHarness(JSON.stringify(localDraft), serverDraft);

  assert.equal(harness.field.value, "newer local draft");
});

test("local draft text is read and parsed once and each source object is validated once", () => {
  const localDraft = pageRecoveryDraft("2026-12-11T02:00:00.000Z", "newer local draft");
  const serverDraft = pageRecoveryDraft("2026-12-11T01:00:00.000Z", "older server draft");
  const harness = createPageDraftRecoveryHarness(JSON.stringify(localDraft), serverDraft);

  assert.equal(harness.localReadCount, 1);
  assert.equal(harness.localParseCount, 1);
  assert.equal(harness.validatedDrafts.length, 2);
  assert.equal(harness.validatedDrafts[0].values[0].value, "newer local draft");
  assert.equal(harness.validatedDrafts[1], serverDraft);
});

test("page draft recovery order sorts valid timestamps newest first and keeps local on ties or invalid timestamps", () => {
  const newest = pageRecoveryDraft("2026-12-11T02:00:00.000Z", "newest");
  const oldest = pageRecoveryDraft("2026-12-11T01:00:00.000Z", "oldest");
  const tiedServer = pageRecoveryDraft(newest.saved_at, "tied server");
  const invalidServer = pageRecoveryDraft("not-a-date", "invalid server");

  assert.deepEqual(Array.from(pageDraftRecoveryOrderHelper.pageDraftRecoveryOrder(oldest, newest)), [newest, oldest]);
  assert.deepEqual(Array.from(pageDraftRecoveryOrderHelper.pageDraftRecoveryOrder(newest, tiedServer)), [newest, tiedServer]);
  assert.deepEqual(Array.from(pageDraftRecoveryOrderHelper.pageDraftRecoveryOrder(
    pageRecoveryDraft("also-invalid", "invalid local"), invalidServer,
  )), [pageRecoveryDraft("also-invalid", "invalid local"), invalidServer]);
});

test("page draft recovery prefers the newer server copy", () => {
  const localDraft = pageRecoveryDraft("2026-12-11T00:00:00.000Z", "older local draft");
  const serverDraft = pageRecoveryDraft("2026-12-11T01:00:00.000Z", "newer server draft");
  const harness = createPageDraftRecoveryHarness(JSON.stringify(localDraft), serverDraft);

  assert.equal(harness.field.value, "newer server draft");
});

test("page draft recovery prefers the local copy when timestamps are equal", () => {
  const savedAt = "2026-12-11T01:00:00.000Z";
  const localDraft = pageRecoveryDraft(savedAt, "local draft on timestamp tie");
  const serverDraft = pageRecoveryDraft(savedAt, "server draft on timestamp tie");
  const harness = createPageDraftRecoveryHarness(JSON.stringify(localDraft), serverDraft);

  assert.equal(harness.field.value, "local draft on timestamp tie");
});

test("page draft recovery prefers the only copy with a valid timestamp", () => {
  const validTimestamp = "2026-12-11T01:00:00.000Z";
  const invalidTimestamp = "not-a-date";
  const cases = [
    [pageRecoveryDraft(invalidTimestamp, "invalid local draft"), pageRecoveryDraft(validTimestamp, "valid server draft"), "valid server draft"],
    [pageRecoveryDraft(validTimestamp, "valid local draft"), pageRecoveryDraft(invalidTimestamp, "invalid server draft"), "valid local draft"],
  ];

  for (const [localDraft, serverDraft, expectedValue] of cases) {
    const harness = createPageDraftRecoveryHarness(JSON.stringify(localDraft), serverDraft);
    assert.equal(harness.field.value, expectedValue);
  }
});

test("page draft recovery falls back to the local copy when both timestamps are invalid", () => {
  const localDraft = pageRecoveryDraft("invalid local date", "local draft with invalid timestamp");
  const serverDraft = pageRecoveryDraft("also invalid", "server draft with invalid timestamp");
  const harness = createPageDraftRecoveryHarness(JSON.stringify(localDraft), serverDraft);

  assert.equal(harness.field.value, "local draft with invalid timestamp");
});

test("page draft field identity follows its section and label instead of its position", () => {
  const oldVolumeTitle = new PageDraftHTMLInputElement({ label: "卷标题", sectionTitle: "第 2 卷" });
  const newMacroTitle = new PageDraftHTMLInputElement({ label: "故事发动机", sectionTitle: "整本故事" });
  const oldVolumeTheme = new PageDraftHTMLTextAreaElement({ label: "卷主题", sectionTitle: "第 2 卷" });
  const reorderedVolumeTheme = new PageDraftHTMLTextAreaElement({ label: "卷主题", sectionTitle: "第 2 卷" });

  assert.notEqual(
    pageDraftFieldKeyHelper.pageDraftFieldKey(oldVolumeTitle, 0),
    pageDraftFieldKeyHelper.pageDraftFieldKey(newMacroTitle, 0),
    "same-position same-type fields with different section and label should not share an identity",
  );
  assert.equal(
    pageDraftFieldKeyHelper.pageDraftFieldKey(oldVolumeTheme, 1),
    pageDraftFieldKeyHelper.pageDraftFieldKey(reorderedVolumeTheme, 0),
    "the same labelled field should keep its identity after its position changes",
  );
});

test("page draft restoration leaves a same-position different field alone and restores the matching field", () => {
  const savedFields = [
    new PageDraftHTMLInputElement({ type: "text", value: "旧卷标题", label: "卷标题", sectionTitle: "第 2 卷" }),
    new PageDraftHTMLTextAreaElement({ value: "旧卷主题", label: "卷主题", sectionTitle: "第 2 卷" }),
  ];
  const draft = {
    version: 2,
    saved_at: "2026-12-11T00:00:00.000Z",
    values: savedFields.map((field, index) => ({
      key: pageDraftFieldKeyHelper.pageDraftFieldKey(field, index),
      value: field.value,
    })),
  };
  const currentFields = [
    new PageDraftHTMLInputElement({ type: "text", value: "当前故事发动机", label: "故事发动机", sectionTitle: "整本故事" }),
    new PageDraftHTMLTextAreaElement({ value: "当前卷主题", label: "卷主题", sectionTitle: "第 2 卷" }),
  ];
  const harness = createPageDraftRecoveryHarness(JSON.stringify(draft), null, { fields: currentFields });

  assert.equal(harness.fields[0].value, "当前故事发动机", "a different field at the same position must retain its current value");
  assert.equal(harness.fields[1].value, "旧卷主题", "a field with the same identity should still recover its saved value");
});

test("version-one drafts remain valid but are neither applied nor deleted", () => {
  const oldDraft = {
    version: 1,
    saved_at: "2026-12-11T00:00:00.000Z",
    values: [{ key: "0:TEXTAREA:value", value: "legacy draft" }],
  };
  assert.equal(pageDraftValidatorHelper.isPageDraft(oldDraft), true, "v1 remains a structurally valid saved draft");
  const harness = createPageDraftRecoveryHarness(JSON.stringify(oldDraft), oldDraft);

  assert.equal(harness.field.value, "initial", "a v1 draft has no stable field identity and must not be restored");
  assert.deepEqual(harness.removedKeys, [], "a valid older draft should remain available rather than be deleted");
});

test("newer local v1 draft blocks recovery from an older matching server v2 draft", () => {
  const localDraft = {
    version: 1,
    saved_at: "2026-12-11T01:00:00.000Z",
    values: [{ key: "0:TEXTAREA:value", value: "newer local v1 draft" }],
  };
  const serverDraft = pageRecoveryDraft("2026-12-11T00:00:00.000Z", "older server v2 draft");
  const orderedDrafts = pageDraftRecoveryOrderHelper.pageDraftRecoveryOrder(localDraft, serverDraft);
  const harness = createPageDraftRecoveryHarness(JSON.stringify(localDraft), serverDraft);

  assert.equal(orderedDrafts[0], localDraft, "the newer local v1 draft should be considered first");
  assert.equal(
    serverDraft.values[0].key,
    pageDraftFieldKeyHelper.pageDraftFieldKey(harness.field, 0),
    "the older server v2 draft should match the current field identity",
  );
  assert.equal(harness.field.value, "initial", "recovery should stop at the newer v1 draft instead of applying the older v2 value");
});

test("valid local page draft is retained when applying it to the DOM throws", () => {
  const localDraft = JSON.stringify(pageRecoveryDraft("2026-12-11T00:00:00.000Z", "local draft"));
  const serverDraft = pageRecoveryDraft("2026-12-11T00:00:00.000Z", "server draft");
  const harness = createPageDraftRecoveryHarness(localDraft, serverDraft, { dispatchError: true });

  assert.deepEqual(harness.removedKeys, [], "DOM restoration errors must not delete a structurally valid local recovery copy");
});

function createPageDraftHarness(options = {}) {
  const requests = [];
  const localDrafts = new Map();
  if (options.localDraft) localDrafts.set("nwe-page-draft:project-a:/planning", JSON.stringify(options.localDraft));
  const states = [];
  const fields = options.fields || [
    new PageDraftHTMLTextAreaElement({ value: "原始草稿", label: "正文", sectionTitle: "草稿表单" }),
    new PageDraftHTMLInputElement({ type: "text", value: "初始标题", label: "标题", sectionTitle: "草稿表单" }),
  ];
  let saveState = null;
  const runtime = {
    exports: {},
    fields,
    projectId: "project-a",
    pathname: "/planning",
    visiblePageDraftSaveState: null,
    pageDraftIsForCurrentPath: true,
    project: { autonomy_settings: { existing_setting: true, page_drafts: { ...(options.serverDraft ? { "/planning": options.serverDraft } : {}), "/other": { marker: "kept" } } } },
    currentProjectId: { current: "project-a" },
    currentProjectRef: {
      current: {
        projectId: "project-a",
        project: { autonomy_settings: { existing_setting: true, page_drafts: { ...(options.serverDraft ? { "/planning": options.serverDraft } : {}), "/other": { marker: "kept" } } } },
      },
    },
    pageDraftSyncSequence: { current: 0 },
    pageDraftSyncQueue: { current: Promise.resolve() },
    Date,
    HTMLInputElement: PageDraftHTMLInputElement,
    readLocalPageDraft(key) { return pageDraftStorageHelper.readLocalPageDraft(key, { getItem: (storageKey) => localDrafts.get(storageKey) ?? null }); },
    editableFields() { return fields; },
    draftKey() { return `nwe-page-draft:${runtime.projectId}:${runtime.pathname}`; },
    localStorage: {
      getItem(key) { return localDrafts.get(key) ?? null; },
      setItem(key, value) { localDrafts.set(key, value); },
    },
    setPageDraftSaveState(value) {
      saveState = value;
      states.push(value);
      refreshVisibleState();
    },
    setProjectLoadState(update) {
      const current = runtime.projectLoadState;
      runtime.projectLoadState = typeof update === "function" ? update(current) : update;
    },
    projectLoadState: { projectId: "project-a", status: "ready", project: { autonomy_settings: {} } },
    api(url, options) {
      const request = deferred();
      requests.push({ url, options, ...request });
      return request.promise;
    },
  };

  function refreshVisibleState() {
    runtime.visiblePageDraftSaveState = saveState?.projectId === runtime.projectId ? saveState : null;
    runtime.pageDraftIsForCurrentPath = runtime.visiblePageDraftSaveState?.pathname === runtime.pathname;
  }

  const extractedFunctions = [
    pageDraftFieldKeyDeclaration.getText(sourceFile),
    ...pageDraftSaveHelperDeclarations.map((declaration) => declaration.getText(sourceFile)),
    ...["syncPageDraft", "savePageDraft", "retryPageDraftSave", "handlePageDraftButton"]
      .map((name) => `const ${name} = ${pageDraftFunctionSource(name)};`),
  ].join("\n");
  const compiledActions = ts.transpileModule(`${extractedFunctions}\nexports.actions = { savePageDraft, retryPageDraftSave, handlePageDraftButton };`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  vm.runInNewContext(compiledActions, runtime);
  return {
    fields,
    localDrafts,
    requests,
    states,
    runtime,
    get saveState() { return saveState; },
    savePageDraft: () => runtime.exports.actions.savePageDraft(),
    retryPageDraft: () => runtime.exports.actions.handlePageDraftButton(),
    setPathname(pathname) {
      runtime.pathname = pathname;
      refreshVisibleState();
    },
    draft: (pathname = runtime.pathname) => JSON.parse(localDrafts.get(`nwe-page-draft:project-a:${pathname}`)),
  };
}

test("beforeunload keeps the skipped v1 draft inside the new v2 local and server copies", async () => {
  const legacyDraft = {
    version: 1,
    saved_at: "2026-12-11T00:00:00.000Z",
    values: [{ key: "0:TEXTAREA:value", value: "旧版草稿内容" }],
  };
  const fields = [
    new PageDraftHTMLTextAreaElement({ value: "当前页面值", label: "正文", sectionTitle: "草稿表单" }),
    new PageDraftHTMLInputElement({ type: "text", value: "当前标题", label: "标题", sectionTitle: "草稿表单" }),
  ];
  const saveHarness = createPageDraftHarness({ localDraft: legacyDraft, serverDraft: legacyDraft, fields });
  const recoveryHarness = createPageDraftRecoveryHarness(JSON.stringify(legacyDraft), legacyDraft, {
    fields,
    savePageDraft: saveHarness.savePageDraft,
  });

  assert.equal(recoveryHarness.field.value, "当前页面值", "the v1 draft remains unapplied because its field positions are ambiguous");
  recoveryHarness.saveBeforeExit();

  const localDraft = saveHarness.draft();
  assert.equal(localDraft.version, 2);
  assert.deepEqual(localDraft.legacy_v1_drafts, [legacyDraft], "the exact v1 payload remains available in local storage");
  assert.equal(localDraft.values[0].value, "当前页面值", "the new v2 copy contains the current form state");
  await flushPromises();

  const serverDraft = JSON.parse(saveHarness.requests[0].options.body).autonomy_settings.page_drafts["/planning"];
  assert.equal(serverDraft.version, 2);
  assert.deepEqual(serverDraft.legacy_v1_drafts, [legacyDraft], "the server copy also retains the original v1 payload");
  assert.match(source, /const saveBeforeExit = \(\) => savePageDraft\(\);\s*window\.addEventListener\("beforeunload", saveBeforeExit\)/);
});

test("page draft is retained locally immediately while project synchronization is pending", () => {
  const harness = createPageDraftHarness();
  harness.savePageDraft();

  assert.equal(harness.draft().values[0].value, "原始草稿");
  assert.equal(harness.draft().values[1].value, "初始标题");
  assert.equal(harness.draft().version, 2);
  assert.ok(harness.draft().values.every((item) => item.key.startsWith("field:")));
  assert.equal(harness.saveState.localStatus, "saved");
  assert.equal(harness.saveState.syncStatus, "saving");
  assert.match(source, /正在同步到项目/);
  assert.match(source, /pageDraftStatusPrefix/);
  assert.match(source, /onClick=\{handlePageDraftButton\}/);
  assert.match(source, /onClick=\{\(\) => \{ savePageDraft\(\); setDrawer\(false\); \}\}/);
});

test("page draft shows synchronized success only after the project PATCH resolves", async () => {
  const harness = createPageDraftHarness();
  harness.savePageDraft();
  await flushPromises();

  assert.equal(harness.requests.length, 1);
  assert.equal(harness.requests[0].url, "/projects/project-a");
  assert.equal(harness.requests[0].options.method, "PATCH");
  assert.equal(harness.saveState.syncStatus, "saving");
  const body = JSON.parse(harness.requests[0].options.body);
  assert.deepEqual(body.autonomy_settings.page_drafts["/planning"].values.map((item) => item.value), ["原始草稿", "初始标题"]);
  assert.equal(body.autonomy_settings.existing_setting, true);
  assert.deepEqual(body.autonomy_settings.page_drafts["/other"], { marker: "kept" });

  harness.requests[0].resolve({ name: "project-a", autonomy_settings: body.autonomy_settings });
  await flushPromises();

  assert.equal(harness.saveState.syncStatus, "synced");
  assert.match(source, /visiblePageDraftSaveState\?\.syncStatus === "synced"/);
  assert.match(source, /已保留在本机并同步到项目/);
});

test("failed project synchronization uses a generic error and retry saves the latest current-page values", async () => {
  const legacyDraft = {
    version: 1,
    saved_at: "2026-12-11T00:00:00.000Z",
    values: [{ key: "0:TEXTAREA:value", value: "旧版草稿内容" }],
  };
  const harness = createPageDraftHarness({ localDraft: legacyDraft, serverDraft: legacyDraft });
  harness.savePageDraft();
  assert.deepEqual(harness.draft().legacy_v1_drafts, [legacyDraft], "matching local and server v1 sources should be stored once");
  await flushPromises();
  const firstBody = JSON.parse(harness.requests[0].options.body);
  assert.deepEqual(firstBody.autonomy_settings.page_drafts["/planning"].legacy_v1_drafts, [legacyDraft]);
  harness.requests[0].reject(new Error("private synthetic backend detail"));
  await flushPromises();

  assert.equal(harness.saveState.syncStatus, "failed");
  assert.match(source, /项目同步失败/);
  assert.match(source, /重试保存当前草稿/);
  assert.doesNotMatch(source, /private synthetic backend detail/);

  harness.fields[0].value = "修订后的最新草稿";
  harness.fields[1].value = "最新标题";
  harness.retryPageDraft();
  assert.equal(harness.draft().values[0].value, "修订后的最新草稿");
  assert.equal(harness.draft().values[1].value, "最新标题");
  assert.deepEqual(harness.draft().legacy_v1_drafts, [legacyDraft], "saving again during retry must not duplicate or discard v1");
  await flushPromises();

  assert.equal(harness.requests.length, 2);
  const retryBody = JSON.parse(harness.requests[1].options.body);
  assert.deepEqual(retryBody.autonomy_settings.page_drafts["/planning"].values.map((item) => item.value), ["修订后的最新草稿", "最新标题"]);
  assert.deepEqual(retryBody.autonomy_settings.page_drafts["/planning"].legacy_v1_drafts, [legacyDraft], "the retry PATCH must carry the original v1 payload exactly once");
  harness.requests[1].resolve({ name: "project-a", autonomy_settings: retryBody.autonomy_settings });
  await flushPromises();
  assert.equal(harness.saveState.syncStatus, "synced");
});

test("failed previous-page synchronization stays visible after navigation and retries its saved path and draft", async () => {
  const harness = createPageDraftHarness();
  harness.savePageDraft();
  await flushPromises();
  harness.requests[0].reject(new Error("private synthetic backend detail"));
  await flushPromises();

  assert.equal(harness.saveState.pathname, "/planning");
  assert.equal(harness.saveState.syncStatus, "failed");
  harness.setPathname("/volumes");
  assert.equal(harness.runtime.visiblePageDraftSaveState.syncStatus, "failed");
  assert.equal(harness.runtime.pageDraftIsForCurrentPath, false);
  assert.match(source, /pageDraftSaveState\?\.projectId === projectId/);
  assert.doesNotMatch(source.match(/const visiblePageDraftSaveState = ([\s\S]*?);/)?.[1] || "", /pathname/);

  harness.retryPageDraft();
  await flushPromises();

  assert.equal(harness.requests.length, 2);
  const retryBody = JSON.parse(harness.requests[1].options.body);
  assert.deepEqual(retryBody.autonomy_settings.page_drafts["/planning"].values.map((item) => item.value), ["原始草稿", "初始标题"]);
  assert.equal(retryBody.autonomy_settings.page_drafts["/volumes"], undefined);
  assert.match(source, /syncPageDraft\(visiblePageDraftSaveState\)/);

  harness.requests[1].resolve({ name: "project-a", autonomy_settings: retryBody.autonomy_settings });
  await flushPromises();
  assert.equal(harness.saveState.syncStatus, "synced");
  assert.equal(harness.saveState.pathname, "/planning");
});

test("serialized saves on different paths preserve an earlier successful draft when its status is stale", async () => {
  const harness = createPageDraftHarness();
  harness.savePageDraft();
  await flushPromises();
  assert.equal(harness.requests.length, 1);

  const firstBody = JSON.parse(harness.requests[0].options.body);
  harness.setPathname("/volumes");
  harness.fields[0].value = "新卷草稿";
  harness.fields[1].value = "新卷标题";
  harness.savePageDraft();
  await flushPromises();
  assert.equal(harness.requests.length, 1, "the second PATCH waits for the first queued request");

  harness.requests[0].resolve({ name: "project-a", autonomy_settings: firstBody.autonomy_settings });
  await flushPromises();

  assert.equal(harness.requests.length, 2);
  const secondBody = JSON.parse(harness.requests[1].options.body);
  assert.deepEqual(secondBody.autonomy_settings.page_drafts["/planning"].values.map((item) => item.value), ["原始草稿", "初始标题"]);
  assert.deepEqual(secondBody.autonomy_settings.page_drafts["/volumes"].values.map((item) => item.value), ["新卷草稿", "新卷标题"]);
  assert.equal(harness.saveState.pathname, "/volumes");
  assert.equal(harness.saveState.syncStatus, "saving");

  harness.requests[1].resolve({ name: "project-a", autonomy_settings: secondBody.autonomy_settings });
  await flushPromises();
  assert.equal(harness.saveState.pathname, "/volumes");
  assert.equal(harness.saveState.syncStatus, "synced");
});
