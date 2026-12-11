const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "retcon-workspace.tsx"), "utf8");
const sourceFile = ts.createSourceFile("retcon-workspace.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const declaration = sourceFile.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "replaySessionHref");
assert.ok(declaration, "replay session navigation should remain testable");
const compiled = ts.transpileModule(`exports.replaySessionHref = ${declaration.getText(sourceFile)}`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(compiled, { exports: helper });
const filterRetconRequestsDeclaration = sourceFile.statements.find((statement) =>
  ts.isFunctionDeclaration(statement) && statement.name?.text === "filterRetconRequests",
);
assert.ok(filterRetconRequestsDeclaration, "history-retcon request filtering should remain testable");
const currentRetconRequestFilterDeclaration = sourceFile.statements.find((statement) =>
  ts.isFunctionDeclaration(statement) && statement.name?.text === "currentRetconRequestFilter",
);
assert.ok(currentRetconRequestFilterDeclaration, "request filters should be scoped to the current project generation");
const filterRetconRequestsCompiled = ts.transpileModule(
  `${filterRetconRequestsDeclaration.getText(sourceFile)}\n${currentRetconRequestFilterDeclaration.getText(sourceFile)}\nexports.filterRetconRequests = filterRetconRequests;\nexports.currentRetconRequestFilter = currentRetconRequestFilter;`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;
const requestFilterHelper = {};
vm.runInNewContext(filterRetconRequestsCompiled, { exports: requestFilterHelper });

function retconRequestSection() {
  const start = source.indexOf('<SectionCard title="历史改写请求">');
  const end = source.indexOf('<SectionCard title="已应用的历史修改">', start);
  assert.ok(start >= 0 && end > start, "history-retcon requests should remain separate from applied history");
  return source.slice(start, end);
}

function findButtonContaining(text) {
  let found;
  const visit = (node) => {
    if (found) return;
    if (ts.isJsxElement(node) && node.openingElement.tagName.getText(sourceFile) === "button" && node.getText(sourceFile).includes(text)) {
      found = node;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

function findDialogContaining(text) {
  let found;
  const visit = (node) => {
    if (found) return;
    if (ts.isJsxElement(node)
      && ["div", "form"].includes(node.openingElement.tagName.getText(sourceFile))
      && node.openingElement.attributes.properties.some((property) =>
        ts.isJsxAttribute(property)
        && property.name.text === "className"
        && property.initializer?.getText(sourceFile) === '"dialog"',
      )
      && node.getText(sourceFile).includes(text)) {
      found = node;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

function descendantButtons(node) {
  const buttons = [];
  const visit = (child) => {
    if (ts.isJsxElement(child) && child.openingElement.tagName.getText(sourceFile) === "button") buttons.push(child);
    ts.forEachChild(child, visit);
  };
  visit(node);
  return buttons;
}

function descendantElements(node, tagName) {
  const elements = [];
  const visit = (child) => {
    if (ts.isJsxElement(child) && child.openingElement.tagName.getText(sourceFile) === tagName) elements.push(child);
    if (ts.isJsxSelfClosingElement(child) && child.tagName.getText(sourceFile) === tagName) elements.push(child);
    ts.forEachChild(child, visit);
  };
  visit(node);
  return elements;
}

function jsxAttribute(element, name) {
  const attributes = ts.isJsxElement(element) ? element.openingElement.attributes.properties : element.attributes.properties;
  return attributes.find((property) =>
    ts.isJsxAttribute(property) && property.name.text === name,
  );
}

function assertPendingDialog(dialog, mutation, heading) {
  assert.ok(dialog, `${heading} confirmation dialog should remain identifiable`);
  const busy = dialog.openingElement.attributes.properties.find((property) =>
    ts.isJsxAttribute(property) && property.name.text === "aria-busy",
  );
  assert.equal(busy?.initializer?.getText(sourceFile), `{${mutation}.isPending}`, `${heading} dialog should expose its pending state`);

  const buttons = descendantButtons(dialog);
  assert.ok(buttons.some((button) => button.getText(sourceFile).includes("取消") || button.getText(sourceFile).includes("关闭")), `${heading} dialog should retain an identifiable close/cancel affordance`);
  for (const button of buttons) {
    const disabled = button.openingElement.attributes.properties.find((property) =>
      ts.isJsxAttribute(property) && property.name.text === "disabled",
    );
    assert.ok(disabled, `all ${heading} dialog buttons should be disabled while the mutation is pending`);
    assert.match(disabled.getText(sourceFile), new RegExp(`${mutation}\\.isPending`), `the button must stay disabled for the pending ${mutation} request`);
  }

  let status;
  const visit = (node) => {
    if (ts.isJsxElement(node) && node.openingElement.tagName.getText(sourceFile) === "p"
      && node.openingElement.attributes.properties.some((property) =>
        ts.isJsxAttribute(property) && property.name.text === "role" && property.initializer?.getText(sourceFile) === '"status"',
      )) status = node;
    ts.forEachChild(node, visit);
  };
  visit(dialog);
  assert.ok(status, `${heading} dialog should provide an accessible pending status`);
  assert.ok(status.getText(sourceFile).includes(mutation === "apply" ? "正在应用" : "正在回滚"));
}

function mutationCallbacks(name) {
  let initializer;
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) initializer = node.initializer;
    if (!initializer) ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  assert.ok(initializer && ts.isCallExpression(initializer), `${name} mutation should remain declared`);
  const options = initializer.arguments[0];
  assert.ok(options && ts.isObjectLiteralExpression(options), `${name} mutation options should stay inspectable`);
  return new Map(options.properties
    .filter(ts.isPropertyAssignment)
    .map((property) => [property.name.getText(sourceFile), property.initializer.getText(sourceFile)]));
}

function componentInitializer(name) {
  const component = sourceFile.statements.find((statement) =>
    ts.isFunctionDeclaration(statement) && statement.name?.text === "RetconWorkspace",
  );
  let initializer;
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) initializer = node.initializer;
    if (!initializer) ts.forEachChild(node, visit);
  };
  visit(component);
  assert.ok(initializer, `${name} should remain inspectable in the Retcon workspace`);
  return initializer.getText(sourceFile);
}

function replayCallbacksHarness(projectId = "project-a", pendingReplayLocks = { current: new Set() }, currentProjectId = { current: projectId }) {
  const replayCallbacks = mutationCallbacks("replay");
  const callbackCode = ts.transpileModule(`exports.callbacks = {
    onSuccess: ${replayCallbacks.get("onSuccess")},
    onError: ${replayCallbacks.get("onError")},
    onSettled: ${replayCallbacks.get("onSettled")},
  };`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const events = { successes: [], errors: [], routes: [], settled: [] };
  const exports = {};
  vm.runInNewContext(callbackCode, {
    exports,
    projectId,
    currentProjectId,
    replaySessionHref: helper.replaySessionHref,
    router: { push(href) { events.routes.push(href); } },
    toast: {
      success(message) { events.successes.push(message); },
      error(message) { events.errors.push(message); },
    },
    pendingReplayLocks,
    Error,
  });
  return { events, pendingReplayLocks, ...exports.callbacks };
}

function startReplayHarness(projectId = "project-a") {
  const code = ts.transpileModule(`exports.startReplay = ${componentInitializer("startReplay")};`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const pendingReplayLocks = { current: new Set() };
  const pendingReplayApplicationIds = [];
  const calls = [];
  const exports = {};
  vm.runInNewContext(code, {
    exports,
    projectId,
    pendingReplayLocks,
    pendingReplayApplicationIds,
    replay: { mutate(applicationId) { calls.push(applicationId); } },
  });
  return { startReplay: exports.startReplay, pendingReplayLocks, pendingReplayApplicationIds, calls };
}

function assertPendingButton(button, mutation, pendingLabel, idleLabel) {
  assert.ok(button, `the button for ${idleLabel} should remain identifiable`);
  const disabled = button.openingElement.attributes.properties.find((property) =>
    ts.isJsxAttribute(property) && property.name.text === "disabled",
  );
  assert.ok(disabled, `the ${idleLabel} button should expose a disabled condition`);
  assert.match(disabled.getText(sourceFile), mutation === "create" ? /create\.isPending/ : new RegExp(`pending${mutation === "analyze" ? "Analyzes" : "Aborts"}\\.includes\\(item\\.id\\)`));
  assert.match(button.getText(sourceFile), new RegExp(pendingLabel));
  assert.match(button.getText(sourceFile), new RegExp(idleLabel));
}

test("replay session navigation accepts a returned session id", () => {
  assert.equal(helper.replaySessionHref("book", "session-1"), "/projects/book/retcon/replay/session-1");
  assert.equal(helper.replaySessionHref("book", "  "), null);
  assert.equal(helper.replaySessionHref("book", null), null);
  assert.equal(helper.replaySessionHref("book", 42), null);
});

test("impact analysis export uses a safe project-specific filename and keeps the loaded JSON local", () => {
  const downloadDeclaration = sourceFile.statements.find((statement) =>
    ts.isFunctionDeclaration(statement) && statement.name?.text === "downloadRetconImpactPlan",
  );
  assert.ok(downloadDeclaration, "impact plan download should be exposed through a testable helper");
  const safeProjectIdDeclaration = sourceFile.statements.find((statement) =>
    ts.isFunctionDeclaration(statement) && statement.name?.text === "safeRetconProjectId",
  );
  assert.ok(safeProjectIdDeclaration, "project IDs should be sanitized by a directly testable helper");
  const downloadCompiled = ts.transpileModule(`${safeProjectIdDeclaration.getText(sourceFile)}\n${downloadDeclaration.getText(sourceFile)}\nexports.downloadRetconImpactPlan = downloadRetconImpactPlan;`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const downloadHelper = {};
  const downloads = { blobParts: null, blobType: null, filename: null, appended: 0, clicked: 0, removed: 0, createdUrl: null, revokedUrl: null };
  class FakeBlob {
    constructor(parts, options) { downloads.blobParts = parts; downloads.blobType = options.type; }
  }
  const downloadUrl = "blob:retcon-impact-plan";
  vm.runInNewContext(downloadCompiled, {
    exports: downloadHelper,
    Blob: FakeBlob,
    URL: {
      createObjectURL(blob) { assert.equal(blob instanceof FakeBlob, true); downloads.createdUrl = downloadUrl; return downloadUrl; },
      revokeObjectURL(url) { downloads.revokedUrl = url; },
    },
    document: {
      createElement(name) { assert.equal(name, "a"); return {
        set download(value) { downloads.filename = value; },
        set href(value) { downloads.href = value; },
        click() { downloads.clicked += 1; },
        remove() { downloads.removed += 1; },
      }; },
      body: { appendChild(anchor) { downloads.appended += 1; } },
    },
    window: { setTimeout(callback, delay) { assert.equal(delay, 1000); callback(); } },
  });

  const plan = { id: "private-plan-id", version: 7, impact_summary: { replay_scene_count: 2 } };
  const items = [{ id: "private-item-id", classification: "REPLAY_REQUIRED" }];
  downloadHelper.downloadRetconImpactPlan("book-123", plan, items);

  assert.equal(downloads.blobType, "application/json;charset=utf-8");
  assert.deepEqual(JSON.parse(downloads.blobParts[0]), { plan, items });
  assert.equal(downloads.href, downloadUrl);
  assert.equal(downloads.filename, "retcon-impact-plan-book-123-v7.json");
  assert.equal(downloads.appended, 1);
  assert.equal(downloads.clicked, 1);
  assert.equal(downloads.removed, 1);
  assert.equal(downloads.createdUrl, downloadUrl);
  assert.equal(downloads.revokedUrl, downloadUrl);
  assert.match(source, /onClick=\{\(\)=>downloadRetconImpactPlan\(projectId,plan,items\)\}/, "the button must export the current project, loaded plan, and items");
  assert.match(source, /下载影响分析 JSON/);
  assert.doesNotMatch(downloadDeclaration.getText(sourceFile), /\bapi\s*\(|\bfetch\s*\(|localStorage/, "the export helper must stay local and read-only");

  downloadHelper.downloadRetconImpactPlan("folder/../unsafe:id", plan, items);
  assert.equal(downloads.filename, "retcon-impact-plan-folderunsafeid-v7.json");
  assert.doesNotMatch(downloads.filename, /[\\/]/, "path separators must not reach the filename");

  downloadHelper.downloadRetconImpactPlan("🌊", plan, items);
  assert.equal(downloads.filename, "retcon-impact-plan-project-v7.json", "an ID with no safe characters should use the stable fallback");
});

test("replay pending feedback is isolated to the application that is starting", () => {
  const button = findButtonContaining("startReplay(item.id)");
  assert.ok(button, "the applied history row should expose its replay action");
  assert.match(button.getText(sourceFile), /正在启动…/);
  assert.match(button.getText(sourceFile), /开始历史重演/);
  const disabled = jsxAttribute(button, "disabled");
  assert.ok(disabled, "the replay action should be disabled while its application is pending");
  assert.ok(ts.isJsxExpression(disabled.initializer) && disabled.initializer.expression,
    "the disabled state should be driven by an inspectable row expression");

  const pendingCode = ts.transpileModule(`exports.pending = (pendingReplayApplicationIds, item) => (${disabled.initializer.expression.getText(sourceFile)});`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const labelExpression = button.children.find((child) => ts.isJsxExpression(child) && child.expression)?.expression;
  assert.ok(labelExpression && ts.isConditionalExpression(labelExpression), "the row label should derive from its pending state");
  const labelCode = ts.transpileModule(`exports.label = (pendingReplayApplicationIds, item) => (${labelExpression.getText(sourceFile)});`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const pending = {};
  const label = {};
  vm.runInNewContext(pendingCode, { exports: pending });
  vm.runInNewContext(labelCode, { exports: label });

  assert.equal(pending.pending(["application-a"], { id: "application-a" }), true);
  assert.equal(pending.pending(["application-a"], { id: "application-b" }), false,
    "a different replay row remains enabled while this application is pending");
  assert.equal(label.label(["application-a"], { id: "application-a" }), "正在启动…");
  assert.equal(label.label(["application-a"], { id: "application-b" }), "开始历史重演");
});

test("synchronous duplicate replay starts are blocked per application while other rows can proceed", () => {
  assert.match(source, /mutationKey: \["retcon-replay", projectId\]/);
  assert.match(source, /const pendingReplayApplicationIds = useMutationState\([\s\S]*?mutationKey: \["retcon-replay", projectId\][\s\S]*?\) as string\[\]/);
  const harness = startReplayHarness();

  harness.startReplay("application-a");
  harness.startReplay("application-a");
  harness.startReplay("application-b");

  assert.deepEqual(harness.calls, ["application-a", "application-b"],
    "same-render duplicate clicks should send one request per application ID");
  assert.deepEqual([...harness.pendingReplayLocks.current], ["project-a\u0000application-a", "project-a\u0000application-b"]);

  const callbacks = replayCallbacksHarness("project-a", harness.pendingReplayLocks);
  callbacks.onSettled(undefined, undefined, "application-a");
  harness.startReplay("application-a");
  assert.deepEqual(harness.calls, ["application-a", "application-b", "application-a"],
    "settled replay actions should release the same application lock for a later retry");
});

test("valid replay responses navigate to the current project's replay session", () => {
  const callbacks = replayCallbacksHarness("project-a");
  callbacks.onSuccess({ id: "session-a" });

  assert.deepEqual(callbacks.events.routes, ["/projects/project-a/retcon/replay/session-a"]);
  assert.deepEqual(callbacks.events.successes, ["历史重演已开始"]);
  assert.deepEqual(callbacks.events.errors, []);
});

test("a replay response from a previous project cannot toast or navigate after switching projects", () => {
  const currentProjectId = { current: "project-a" };
  const callbacks = replayCallbacksHarness("project-a", { current: new Set() }, currentProjectId);

  currentProjectId.current = "project-b";
  callbacks.onSuccess({ id: "late-session-a" });

  assert.deepEqual(callbacks.events.routes, [], "the old project's replay must not navigate from the new project");
  assert.deepEqual(callbacks.events.successes, [], "the old project's response must not announce success in project B");
  assert.deepEqual(callbacks.events.errors, [], "a stale success is ignored without showing an error");
});

test("missing replay session IDs show retry guidance without navigating", () => {
  for (const session of [{}, { id: " " }, { id: null }, null]) {
    const callbacks = replayCallbacksHarness("project-a");
    callbacks.onSuccess(session);

    assert.deepEqual(callbacks.events.routes, [], "an invalid replay response must not navigate");
    assert.deepEqual(callbacks.events.successes, [], "an invalid replay response must not announce success");
    assert.deepEqual(callbacks.events.errors, ["无法开始历史重演：未收到有效会话 ID，请重试。"]);
  }
});

test("history-retcon requests filter by effective status and fall back to stored status", () => {
  const requests = [
    { id: "stale-request", status: "PENDING", effective_status: "STALE" },
    { id: "pending-request", status: "PENDING" },
    { id: "rolled-back-request", status: "APPLIED_PENDING_REPLAY", effective_status: "ROLLED_BACK" },
  ];

  assert.deepEqual(
    JSON.parse(JSON.stringify(requestFilterHelper.filterRetconRequests(requests, "STALE").map((item) => item.id))),
    ["stale-request"],
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(requestFilterHelper.filterRetconRequests(requests, "PENDING").map((item) => item.id))),
    ["pending-request"],
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(requestFilterHelper.filterRetconRequests(requests, "ROLLED_BACK").map((item) => item.id))),
    ["rolled-back-request"],
  );
});

test("request status selection is retained only for the same project generation", () => {
  assert.equal(requestFilterHelper.currentRetconRequestFilter(
    { projectId: "project-a", generation: 0, value: "STALE" },
    { projectId: "project-a", generation: 0 },
  ), "STALE");
  assert.equal(requestFilterHelper.currentRetconRequestFilter(
    { projectId: "project-a", generation: 0, value: "STALE" },
    { projectId: "project-b", generation: 1 },
  ), "all");
  assert.equal(requestFilterHelper.currentRetconRequestFilter(null, { projectId: "project-a", generation: 0 }), "all");
});

test("returning to a project does not revive its previous request filter generation", () => {
  const previousProjectASelection = { projectId: "project-a", generation: 0, value: "PENDING" };
  assert.equal(requestFilterHelper.currentRetconRequestFilter(previousProjectASelection, { projectId: "project-b", generation: 1 }), "all");
  assert.equal(requestFilterHelper.currentRetconRequestFilter(previousProjectASelection, { projectId: "project-a", generation: 2 }), "all");
});

test("request status chips expose their selection and filter only the request list", () => {
  const section = retconRequestSection();

  assert.match(source, /const requestFilterScope = useRef\(\{ projectId, generation: 0 \}\)/);
  assert.match(source, /if \(requestFilterScope\.current\.projectId !== projectId\)\s*\{\s*requestFilterScope\.current = \{ projectId, generation: requestFilterScope\.current\.generation \+ 1 \};\s*\}/);
  assert.match(source, /const requestStatusFilter = currentRetconRequestFilter\(requestStatusSelection, requestFilterScope\.current\)/);
  assert.match(source, /const setRequestStatusFilter = \(value: string\) => setRequestStatusSelection\(\{ \.\.\.requestFilterScope\.current, value \}\)/);
  assert.match(section, /role="group" aria-label="筛选历史改写请求状态"/);
  assert.match(section, /requestStatuses\.map\(\(status\) => <button/);
  assert.match(section, /aria-pressed=\{requestStatusFilter === status\}/);
  assert.match(section, /onClick=\{\(\) => setRequestStatusFilter\(status\)\}/);
  assert.match(source, /const visibleRequests = filterRetconRequests\(requestItems, requestStatusFilter\)/);
  assert.match(section, /visibleRequests\.length > 0 \? visibleRequests\.map/);
});

test("a no-match request filter can be cleared to restore all requests", () => {
  const requests = [
    { id: "request-a", effective_status: "READY" },
    { id: "request-b", effective_status: "STALE" },
  ];
  const section = retconRequestSection();

  assert.deepEqual(requestFilterHelper.filterRetconRequests(requests, "UNKNOWN"), []);
  assert.match(section, /没有匹配的历史改写请求/);
  assert.match(section, /onClick=\{\(\) => setRequestStatusFilter\("all"\)\}>清除筛选/);
  assert.deepEqual(
    JSON.parse(JSON.stringify(requestFilterHelper.filterRetconRequests(requests, "all").map((item) => item.id))),
    ["request-a", "request-b"],
  );
});

test("request status filtering does not alter the applied-history list", () => {
  const start = source.indexOf('<SectionCard title="已应用的历史修改">');
  const end = source.indexOf("{open&&", start);
  assert.ok(start >= 0 && end > start, "applied history should remain in a separate section");
  const section = source.slice(start, end);

  assert.match(section, /applications\.data\?\.length\?applications\.data\.map/);
  assert.doesNotMatch(section, /visibleRequests|requestStatusFilter|filterRetconRequests/);
});

test("applied history read failures show a separate accessible error instead of an empty state", () => {
  const start = source.indexOf('<SectionCard title="已应用的历史修改">');
  const end = source.indexOf("{open&&", start);
  assert.ok(start >= 0 && end > start, "the applied history section should stay identifiable");
  const section = source.slice(start, end);

  assert.match(section, /applications\.isError/);
  assert.match(section, /role="alert"/);
  assert.match(section, /暂时无法读取已应用的历史修改/);
  assert.ok(section.indexOf("applications.isError") < section.indexOf("applications.data?.length"), "the failed read must be handled before testing for an empty list");
});

test("applied history load stays distinct from a successfully empty list", () => {
  const start = source.indexOf('<SectionCard title="已应用的历史修改">');
  const end = source.indexOf("{open&&", start);
  const section = source.slice(start, end);

  const loadingIndex = section.indexOf("applications.isLoading");
  const errorIndex = section.indexOf("applications.isError");
  const emptyListIndex = section.indexOf("applications.data?.length");
  const emptyMessageIndex = section.indexOf("还没有已应用的历史修改");
  assert.ok(loadingIndex >= 0, "the section should have a loading branch");
  assert.match(section, /role="status"/);
  assert.match(section, /正在读取已应用的历史修改/);
  assert.ok(errorIndex > loadingIndex, "loading should be distinguished before the error branch");
  assert.ok(emptyListIndex > errorIndex, "the empty check should follow loading and error states");
  assert.ok(emptyMessageIndex > emptyListIndex, "the empty message should only appear after checking the loaded data length");
});

test("applied history read retry refetches and reports its pending state", () => {
  const start = source.indexOf('<SectionCard title="已应用的历史修改">');
  const end = source.indexOf("{open&&", start);
  const section = source.slice(start, end);

  assert.match(section, /onClick=\{\(\)\s*=>\s*void applications\.refetch\(\)\}/);
  assert.match(section, /disabled=\{applications\.isFetching\}/);
  assert.match(section, /applications\.isFetching\s*\?\s*"正在重试…"\s*:\s*"重试"/);
});

test("creating a request disables both creation buttons and shows progress text", () => {
  assertPendingButton(findButtonContaining("setOpen(true)"), "create", "正在创建…", "新建影响分析");
  assertPendingButton(findButtonContaining("创建请求"), "create", "正在创建…", "创建请求");
});

test("pending request creation keeps its dialog open and disables every control", () => {
  const dialog = findDialogContaining("新建历史改写");
  assert.ok(dialog, "the new-history-revision dialog should remain identifiable");

  for (const button of descendantButtons(dialog)) {
    const disabled = jsxAttribute(button, "disabled");
    assert.ok(disabled, `dialog button ${button.getText(sourceFile)} should be disabled while creation is pending`);
    assert.match(disabled.getText(sourceFile), /create\.isPending/,
      `dialog button ${button.getText(sourceFile)} should become available again when creation settles`);
  }

  for (const tagName of ["select", "textarea"]) {
    const controls = descendantElements(dialog, tagName);
    assert.ok(controls.length > 0, `the ${tagName} control should remain available in the creation dialog`);
    for (const control of controls) {
      const disabled = jsxAttribute(control, "disabled");
      assert.ok(disabled, `${tagName} should be disabled while the request is pending`);
      assert.match(disabled.getText(sourceFile), /create\.isPending/);
    }
  }

  const pendingStatus = descendantElements(dialog, "p").find((paragraph) =>
    jsxAttribute(paragraph, "role")?.initializer?.getText(sourceFile) === '"status"',
  );
  assert.ok(pendingStatus, "the pending creation dialog should announce progress with role=status");
  assert.match(pendingStatus.getText(sourceFile), /正在创建/);
});

test("failed request creation leaves the dialog open and restores retry controls", () => {
  const callbacks = mutationCallbacks("create");
  const onError = callbacks.get("onError");
  assert.ok(onError, "creation failure should keep a recovery callback");
  assert.match(onError, /创建失败/);
  assert.doesNotMatch(onError, /setOpen\(false\)/, "failure must not close the dialog so the author can retry");

  const dialog = findDialogContaining("新建历史改写");
  for (const button of descendantButtons(dialog)) {
    assert.match(jsxAttribute(button, "disabled")?.getText(sourceFile) || "", /create\.isPending/,
      "close, cancel, and retry controls should only be disabled for the active request");
  }
});

test("successful request creation keeps its existing close and refresh behavior", () => {
  const callbacks = mutationCallbacks("create");
  const onSuccess = callbacks.get("onSuccess");
  assert.ok(onSuccess, "successful creation should keep a completion callback");
  assert.match(onSuccess, /toast\.success\("历史改写请求已创建"\)/);
  assert.match(onSuccess, /setOpen\(false\)/, "success should close the creation dialog");
  assert.match(onSuccess, /invalidateQueries\(\{queryKey:\["retcon-requests",projectId\]\}\)/,
    "success should refresh the request list");
});

test("starting impact analysis disables its action and shows progress text", () => {
  assertPendingButton(findButtonContaining("开始分析"), "analyze", "正在分析…", "开始分析");
});

test("reanalyzing impact disables its action and shows progress text", () => {
  assertPendingButton(findButtonContaining("重新分析"), "analyze", "正在重新分析…", "重新分析");
});

test("abandoning a request disables its action and shows progress text", () => {
  assertPendingButton(findButtonContaining("放弃修改"), "abort", "正在放弃…", "放弃修改");
});

test("analysis and abandon pending states are scoped to their request rows", () => {
  assert.match(source, /mutationKey:\["retcon-analyze",projectId\]/);
  assert.match(source, /mutationKey:\["retcon-abort",projectId\]/);
  assert.match(source, /const pendingAnalyzes=useMutationState\([\s\S]*?mutationKey:\["retcon-analyze",projectId\][\s\S]*?\) as string\[\]/);
  assert.match(source, /const pendingAborts=useMutationState\([\s\S]*?mutationKey:\["retcon-abort",projectId\][\s\S]*?\) as string\[\]/);
  assert.doesNotMatch(source, /disabled=\{analyze\.isPending\}|disabled=\{abort\.isPending\}/);
});

test("abandon failure displays the API error so the request can be retried", () => {
  const start = source.indexOf("const abort=useMutation(");
  const end = source.indexOf("const replay=", start);
  const mutation = source.slice(start, end);

  assert.match(mutation, /onError/);
  assert.match(mutation, /toast\.error\(`放弃失败：\$\{\(e as ApiError\)\.message\|\|e\.message\}`\)/);
});

test("impact application confirmation is disabled and labels the pending request", () => {
  const applyButton = sourceFile.statements.length
    ? (() => {
      let found;
      const visit = (node) => {
        if (found || !ts.isJsxElement(node) || node.openingElement.tagName.getText(sourceFile) !== "button") {
          ts.forEachChild(node, visit);
          return;
        }
        if (node.getText(sourceFile).includes("apply.mutate()")) found = node;
      };
      visit(sourceFile);
      return found;
    })()
    : null;

  assert.ok(applyButton, "the impact confirmation button should remain identifiable");
  const buttonText = applyButton.getText(sourceFile);
  const disabled = applyButton.openingElement.attributes.properties.find((property) =>
    ts.isJsxAttribute(property) && property.name.text === "disabled",
  );
  assert.ok(disabled, "the confirmation button must expose a disabled condition");
  assert.match(disabled.getText(sourceFile), /apply\.isPending/);
  assert.match(buttonText, /正在应用…/);
  assert.match(buttonText, /确认应用历史修改/);
  assert.match(buttonText, /apply\.mutate\(\)/);
});

test("impact application keeps its existing success refresh and failure recovery callbacks", () => {
  let applyInitializer;
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "apply") {
      applyInitializer = node.initializer;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  assert.ok(applyInitializer, "the impact application mutation should remain declared in the page");
  const mutation = applyInitializer.getText(sourceFile);
  assert.match(mutation, /onSuccess/);
  assert.match(mutation, /setConfirmOpen\(false\)/);
  assert.match(mutation, /\["retcon-plan",projectId,planId\]/);
  assert.match(mutation, /\["retcon-applications",projectId\]/);
  assert.match(mutation, /onError/);
  assert.match(mutation, /应用失败/);
});

test("impact plan query cache key includes the project ID", () => {
  const planViewStart = source.indexOf("export function RetconPlanView");
  assert.notEqual(planViewStart, -1);
  assert.match(source.slice(planViewStart), /query=useQuery\(\{queryKey:\["retcon-plan",projectId,planId\]/);
});

test("impact plan detail returns to the current project's history rewrite list in every query state", () => {
  const planView = sourceFile.statements.find((statement) =>
    ts.isFunctionDeclaration(statement) && statement.name?.text === "RetconPlanView",
  );
  assert.ok(planView, "the impact plan detail should remain identifiable");
  const planViewSource = planView.getText(sourceFile);

  assert.match(planViewSource, /const backToRetcon = <Link className="button secondary" href=\{`\/projects\/\$\{projectId\}\/retcon`\}>返回历史改写<\/Link>/);
  assert.match(planViewSource, /if\(query\.isLoading\)return <main className="stack">\{backToRetcon\}<LoadingState\/>/);
  assert.match(planViewSource, /if\(query\.isError\)return <main className="stack">\{backToRetcon\}<ErrorState/);
  assert.match(planViewSource, /action=\{<span className="actions">\{backToRetcon\}/,
    "the loaded plan heading should keep the same return link alongside its actions");
});

test("rollback success closes and refreshes while failure leaves the confirmation retryable", () => {
  const callbacks = mutationCallbacks("rollback");
  const onSuccess = callbacks.get("onSuccess");
  const onError = callbacks.get("onError");

  assert.ok(onSuccess, "a successful rollback should have a completion callback");
  assert.match(onSuccess, /setRollbackId\(null\)/, "success should close the confirmation dialog");
  assert.match(onSuccess, /\["retcon-applications",projectId\]/, "success should refresh applied rollback status");
  assert.match(onSuccess, /\["retcon-requests",projectId\]/, "success should refresh the request status");

  assert.ok(onError, "rollback failures should be reported");
  assert.match(onError, /toast\.error\(`回滚失败：/);
  assert.doesNotMatch(onError, /setRollbackId\(null\)/, "failure should leave the dialog available for retry");
  assert.match(source, /onClick=\{\(\)=>rollback\.mutate\(rollbackId\)\} disabled=\{rollback\.isPending\}/,
    "the retry action should be enabled again when the failed mutation settles");
});

test("pending impact application keeps every dialog control disabled and announces progress", () => {
  assertPendingDialog(findDialogContaining("确认应用历史修改"), "apply", "impact application");
});

test("pending rollback keeps every dialog control disabled and announces progress", () => {
  assertPendingDialog(findDialogContaining("回滚本次历史修改"), "rollback", "rollback");
});

test("failed impact application keeps the dialog available without optimistic data changes", () => {
  const callbacks = mutationCallbacks("apply");
  const failureHandler = callbacks.get("onError");
  assert.ok(failureHandler);
  assert.match(failureHandler, /应用失败/);
  assert.doesNotMatch(failureHandler, /setConfirmOpen\(false\)/);
  assert.doesNotMatch([...callbacks.values()].join(" "), /setQueryData|onMutate/);
  const successHandler = callbacks.get("onSuccess");
  assert.match(successHandler, /setConfirmOpen\(false\)/);
  assert.match(successHandler, /invalidateQueries\(\{queryKey:\["retcon-plan",projectId,planId\]\}\)/);
  assert.match(successHandler, /invalidateQueries\(\{queryKey:\["retcon-applications",projectId\]\}\)/);
});
