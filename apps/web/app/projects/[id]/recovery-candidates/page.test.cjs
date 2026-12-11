const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const ts = require("typescript");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "page.tsx"), "utf8");
const sourceFile = ts.createSourceFile("page.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

function findVariable(name) {
  let found;
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) found = node;
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

function findStateInitializer(name) {
  let initializer;
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isArrayBindingPattern(node.name)
      && ts.isCallExpression(node.initializer)
      && node.initializer.expression.getText(sourceFile) === "useState"
      && ts.isIdentifier(node.name.elements[0]?.name)
      && node.name.elements[0].name.text === name) {
      initializer = node.initializer.arguments[0];
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return initializer;
}

const visibleItemsDeclaration = findVariable("visibleItems");
assert.ok(visibleItemsDeclaration?.initializer, "the selected recovery candidate list should be derived as visibleItems");
const normalizedSearchDeclaration = findVariable("normalizedSearch");
assert.ok(normalizedSearchDeclaration?.initializer, "candidate search should normalize its query before filtering");
const visibleItemsCompiled = ts.transpileModule(
  `exports.selectVisibleItems = (items, filter, search = "") => { const normalizedSearch = ${normalizedSearchDeclaration.initializer.getText(sourceFile)}; return (${visibleItemsDeclaration.initializer.getText(sourceFile)}); };`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;
const visibleItemsHelper = {};
vm.runInNewContext(visibleItemsCompiled, { exports: visibleItemsHelper, Array });

let resultCountNode;
const findResultCount = (node) => {
  if (ts.isJsxElement(node)
    && node.openingElement.tagName.getText(sourceFile) === "small"
    && node.getText(sourceFile).includes("匹配 ")) {
    resultCountNode = node;
    return;
  }
  ts.forEachChild(node, findResultCount);
};
findResultCount(sourceFile);
assert.ok(resultCountNode, "the loaded candidate list should expose its matching result count");
const resultCountExpressions = resultCountNode.children
  .filter(ts.isJsxExpression)
  .map((child) => child.expression?.getText(sourceFile));
assert.deepEqual(resultCountExpressions, ["visibleItems.length", "items.length"]);
const resultCountTemplate = resultCountExpressions.map((expression) => `\${${expression}}`).join(" / ");
const resultCountCompiled = ts.transpileModule(
  `exports.render = (visibleItems, items) => \`${resultCountTemplate}\`;`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;
const resultCountHelper = {};
vm.runInNewContext(resultCountCompiled, { exports: resultCountHelper });

const loadDeclaration = findVariable("load");
assert.ok(loadDeclaration?.initializer && ts.isCallExpression(loadDeclaration.initializer), "candidate loading should remain testable through its real callback");
const loadCallback = loadDeclaration.initializer.arguments[0];
assert.ok(loadCallback && (ts.isArrowFunction(loadCallback) || ts.isFunctionExpression(loadCallback)), "load should be a callback");
let loadEffectCallback;
const visitLoadEffect = (node) => {
  if (ts.isCallExpression(node) && node.expression.getText(sourceFile) === "useEffect"
    && node.arguments[0] && (ts.isArrowFunction(node.arguments[0]) || ts.isFunctionExpression(node.arguments[0]))
    && node.arguments[1] && ts.isArrayLiteralExpression(node.arguments[1])
    && node.arguments[1].elements.some((element) => element.getText(sourceFile) === "load")) {
    loadEffectCallback = node.arguments[0];
  }
  ts.forEachChild(node, visitLoadEffect);
};
visitLoadEffect(sourceFile);
assert.ok(loadEffectCallback, "project changes should be wired through the load effect");
const loadHelperSource = sourceFile.statements
  .filter((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text !== "RecoveryCandidatesPage")
  .map((statement) => statement.getText(sourceFile))
  .join("\n");
const loadHarnessCompiled = ts.transpileModule(
  `${loadHelperSource}\nexports.load = ${loadCallback.getText(sourceFile)}; exports.startLoadEffect = ${loadEffectCallback.getText(sourceFile)};`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;

let projectFilterResetEffect;
let projectFilterResetDependencies;
const findProjectFilterResetEffect = (node) => {
  if (ts.isCallExpression(node) && node.expression.getText(sourceFile) === "useEffect"
    && node.arguments[1]?.getText(sourceFile) === "[params.id]") {
    projectFilterResetEffect = node.arguments[0];
    projectFilterResetDependencies = node.arguments[1];
  }
  ts.forEachChild(node, findProjectFilterResetEffect);
};
findProjectFilterResetEffect(sourceFile);
assert.ok(projectFilterResetEffect, "recovery search and filter reset should track project changes");
const projectFilterResetCompiled = ts.transpileModule(
  `exports.reset = ${projectFilterResetEffect.getText(sourceFile)};`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;

function createProjectFilterHarness(initialProjectId = "project-A") {
  const state = { projectId: initialProjectId, search: "candidate-A", filter: "actionable" };
  const runtime = {
    exports: {},
    setSearch(value) { state.search = value; },
    setFilter(value) { state.filter = value; },
  };
  vm.runInNewContext(projectFilterResetCompiled, runtime);
  let previousProjectId = initialProjectId;
  return {
    state,
    renderProject(projectId) {
      if (projectId !== previousProjectId) {
        previousProjectId = projectId;
        state.projectId = projectId;
        runtime.exports.reset();
      }
    },
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
  return { promise, resolve, reject };
}

function createLoadHarness(projectId = "project-A") {
  const requests = [];
  const loadPromises = [];
  const state = { items: [], itemWrites: [], loadState: null, requestSequence: { current: 0 }, loadController: { current: null } };
  const runtime = {
    exports: {},
    params: { id: projectId },
    requestSequence: state.requestSequence,
    loadController: state.loadController,
    AbortController,
    ApiError: class ApiError extends Error {},
    setItems(items) { state.items = items; state.itemWrites.push(items); },
    setLoadState(loadState) { state.loadState = loadState; },
    api(url, options) {
      const pending = deferred();
      requests.push({ url, options, ...pending });
      return pending.promise;
    },
  };
  vm.runInNewContext(loadHarnessCompiled, runtime);
  const load = (...args) => {
    const pending = runtime.exports.load(...args);
    loadPromises.push(pending);
    return pending;
  };
  runtime.load = load;
  return { requests, loadPromises, runtime, state, load, startLoadEffect: runtime.exports.startLoadEffect };
}

test("recovery candidates distinguish loading, read failure, empty results, and available results", () => {
  assert.match(source, /status: "loading" \| "failed" \| "ready"/);
  assert.match(source, /setLoadState\(\{ projectId, status: "failed", error:/);
  assert.match(source, /state\.status === "loading" \? <LoadingState \/> : state\.status === "failed" \? <ErrorState[^>]+retry=\{\(\) => void load\(\)\} \/> : items\.length \?/);
  assert.match(source, /<EmptyState title="当前没有待处理的恢复候选"/);
});

test("project changes and later responses cannot publish stale recovery candidates", () => {
  assert.match(source, /const requestId = \+\+requestSequence\.current/);
  assert.match(source, /if \(controller\.signal\.aborted \|\| requestId !== requestSequence\.current\) return;[\s\S]*setItems\(nextItems\)/);
  assert.match(source, /if \(controller\.signal\.aborted \|\| requestId !== requestSequence\.current\) return;[\s\S]*status: "failed"/);
  assert.match(source, /return \(\) => \{[\s\S]*requestSequence\.current \+= 1;[\s\S]*loadController\.current\?\.abort\(\)/);
  assert.match(source, /loadState\.projectId === params\.id \? loadState : \{ projectId: params\.id, status: "loading" as const \}/);
});

test("changing projects clears the recovery candidate search and actionable filter", () => {
  const harness = createProjectFilterHarness("project-A");
  harness.renderProject("project-B");

  assert.deepEqual(harness.state, { projectId: "project-B", search: "", filter: "all" });
  assert.equal(projectFilterResetDependencies.getText(sourceFile), "[params.id]");
});

test("refreshing the same project preserves recovery candidate filters", () => {
  const harness = createProjectFilterHarness("project-A");
  harness.renderProject("project-A");

  assert.deepEqual(harness.state, { projectId: "project-A", search: "candidate-A", filter: "actionable" });
});

test("a new list read aborts the older request and only its result becomes ready", async () => {
  const harness = createLoadHarness("project-A");
  const oldLoad = harness.load();
  const oldRequest = harness.requests[0];
  assert.equal(oldRequest.url, "/projects/project-A/recovery-candidates");
  assert.equal(oldRequest.options.method, undefined, "candidate list reads remain GET requests");
  assert.ok(oldRequest.options.signal instanceof AbortSignal);

  harness.runtime.params.id = "project-B";
  const newLoad = harness.load();
  const newRequest = harness.requests[1];
  assert.equal(oldRequest.options.signal.aborted, true, "starting the next project read aborts the older GET");
  assert.equal(newRequest.url, "/projects/project-B/recovery-candidates");
  assert.equal(newRequest.options.method, undefined);
  assert.equal(newRequest.options.signal.aborted, false);

  newRequest.resolve([{ candidate: { id: "candidate-B" }, available_actions: ["retry"] }]);
  await newLoad;
  oldRequest.resolve([{ candidate: { id: "candidate-A" }, available_actions: ["retry"] }]);
  await oldLoad;

  assert.deepEqual(Array.from(harness.state.items, (item) => item.candidate.id), ["candidate-B"]);
  assert.equal(harness.state.loadState.projectId, "project-B");
  assert.equal(harness.state.loadState.status, "ready");
});

test("route cleanup aborts the old list GET while the new project's request can complete", async () => {
  const harness = createLoadHarness("project-A");
  const cleanupA = harness.startLoadEffect();
  const requestA = harness.requests[0];
  assert.equal(requestA.options.signal.aborted, false);
  assert.equal(typeof cleanupA, "function");

  harness.runtime.params.id = "project-B";
  cleanupA();
  assert.equal(requestA.options.signal.aborted, true, "the route effect cleanup aborts the in-flight GET");
  assert.equal(harness.state.requestSequence.current, 2, "cleanup invalidates the old response generation");

  const cleanupB = harness.startLoadEffect();
  const requestB = harness.requests[1];
  requestA.reject(new Error("synthetic late failure"));
  requestB.resolve([{ candidate: { id: "candidate-B" }, available_actions: ["retry"] }]);
  await Promise.all(harness.loadPromises);

  assert.deepEqual(Array.from(harness.state.items, (item) => item.candidate.id), ["candidate-B"]);
  assert.equal(harness.state.loadState.projectId, "project-B");
  assert.equal(harness.state.loadState.status, "ready", "the late A failure cannot replace project B's successful state");
  cleanupB();
});

test("a non-array list response fails safely and a retry restores the candidate list", async () => {
  const harness = createLoadHarness("project-A");
  const malformedLoad = harness.load();
  harness.requests[0].resolve({ items: [{ candidate: { id: "candidate-hidden" }, available_actions: ["MANUAL_EDIT"] }] });

  await assert.doesNotReject(malformedLoad, "malformed response should use the handled load failure path");
  assert.equal(harness.state.items.length, 0, "unrecognized response data must not reach the array filter/render path");
  assert.equal(harness.state.loadState.projectId, "project-A");
  assert.equal(harness.state.loadState.status, "failed");
  assert.equal(harness.state.loadState.error, "暂时无法读取恢复候选。");
  assert.match(source, /state\.status === "failed" \? <ErrorState[^>]+retry=\{\(\) => void load\(\)\} \/>/,
    "a failed read should keep the existing retry control available");

  const retry = harness.load();
  assert.equal(harness.state.loadState.status, "loading", "retry should re-enter loading before reading again");
  const candidates = [{
    candidate: {
      id: "candidate-restored",
      candidate_type: "WORLD_RULE",
      status: "READY",
      source_trace_id: "trace-restored",
    },
    available_actions: ["MANUAL_EDIT"],
  }];
  harness.requests[1].resolve(candidates);
  await retry;

  assert.equal(harness.state.loadState.status, "ready", "valid retry should clear the failed state");
  assert.deepEqual(Array.from(harness.state.items, (item) => item.candidate.id), ["candidate-restored"]);
  assert.deepEqual(
    Array.from(visibleItemsHelper.selectVisibleItems(harness.state.items, "all"), (item) => item.candidate.id),
    ["candidate-restored"],
    "the recovered array should be safe for the existing filter/render selector",
  );
});

const malformedCandidateEntries = [
  ["null entry", null],
  ["array entry", []],
  ["missing candidate", { available_actions: [] }],
  ["null candidate", { candidate: null, available_actions: [] }],
  ["array candidate", { candidate: [], available_actions: [] }],
  ["missing candidate id", { candidate: {}, available_actions: [] }],
  ["empty candidate id", { candidate: { id: "" }, available_actions: [] }],
  ["blank candidate id", { candidate: { id: " \t" }, available_actions: [] }],
  ["candidate id with surrounding whitespace", { candidate: { id: " candidate-a " }, available_actions: [] }],
  ["non-string candidate id", { candidate: { id: 7 }, available_actions: [] }],
  ["missing actions", { candidate: { id: "invalid-actions" } }],
  ["null actions", { candidate: { id: "invalid-actions" }, available_actions: null }],
  ["string actions", { candidate: { id: "invalid-actions" }, available_actions: "MANUAL_EDIT" }],
  ["object actions", { candidate: { id: "invalid-actions" }, available_actions: {} }],
  ["mixed actions", { candidate: { id: "invalid-actions" }, available_actions: ["MANUAL_EDIT", null] }],
  ["numeric actions", { candidate: { id: "invalid-actions" }, available_actions: [1] }],
];

for (const [caseName, malformedEntry] of malformedCandidateEntries) {
  test(`candidate list rejects a ${caseName} before publishing any response items`, async () => {
    const harness = createLoadHarness("project-A");
    const load = harness.load();
    harness.requests[0].resolve([
      { candidate: { id: "valid-neighbor" }, available_actions: ["MANUAL_EDIT"] },
      malformedEntry,
    ]);

    await assert.doesNotReject(load, "malformed entries should use the handled read failure path");
    assert.equal(harness.state.loadState.status, "failed");
    assert.equal(harness.state.loadState.error, "暂时无法读取恢复候选。");
    assert.equal(harness.state.items.length, 0, "a malformed entry must reject the complete response");
    assert.ok(harness.state.itemWrites.every((items) => items.length === 0),
      "neither malformed entries nor a partial success may enter the filtering/rendering state");
  });
}

test("a candidate-entry failure can retry successfully and preserve the detail destination", async () => {
  const harness = createLoadHarness("project-A");
  const failedLoad = harness.load();
  harness.requests[0].resolve([{ candidate: { id: "bad-actions" }, available_actions: "MANUAL_EDIT" }]);
  await failedLoad;
  assert.equal(harness.state.loadState.status, "failed");

  const retry = harness.load();
  assert.equal(harness.state.loadState.status, "loading");
  const recoveredItem = {
    candidate: {
      id: "candidate-recovered",
      candidate_type: "WORLD_RULE",
      status: "READY",
      current_version_number: 1,
      source_trace_id: "trace-recovered",
      created_at: "2026-12-11T00:00:00Z",
    },
    available_actions: ["MANUAL_EDIT"],
  };
  harness.requests[1].resolve([recoveredItem]);
  await retry;

  assert.equal(harness.state.loadState.status, "ready");
  assert.equal(harness.state.items[0], recoveredItem, "valid candidates should retain the original record");
  const visibleItems = visibleItemsHelper.selectVisibleItems(harness.state.items, "actionable", "candidate-recovered");
  assert.deepEqual(Array.from(visibleItems, (item) => item.candidate.id), ["candidate-recovered"]);
  assert.equal(resultCountHelper.render(visibleItems, harness.state.items), "1 / 1");
  assert.match(source, /href=\{`\/projects\/\$\{params\.id\}\/recovery-candidates\/\$\{item\.candidate\.id\}`\}/,
    "the recovered candidate should keep the existing detail-page destination");
});

test("a valid empty candidate list remains a successful empty read", async () => {
  const harness = createLoadHarness("project-A");
  const load = harness.load();
  harness.requests[0].resolve([]);
  await load;

  assert.equal(harness.state.loadState.status, "ready");
  assert.equal(harness.state.items.length, 0);
  assert.equal(harness.state.loadState.error, undefined);
  assert.match(source, /<EmptyState title="当前没有待处理的恢复候选"/);
});

test("unmount cleanup aborts the active list GET and prevents its late success from publishing", async () => {
  const harness = createLoadHarness("project-A");
  const cleanup = harness.startLoadEffect();
  const request = harness.requests[0];
  cleanup();

  assert.equal(request.options.signal.aborted, true, "unmount cleanup aborts the in-flight GET");
  request.resolve([{ candidate: { id: "candidate-after-unmount" }, available_actions: ["retry"] }]);
  await harness.loadPromises[0];

  assert.equal(harness.state.items.length, 0, "a cancelled success cannot publish list items after unmount");
  assert.equal(harness.state.loadState.status, "loading");
});

test("the heading exposes a manual refresh that is disabled while loading", () => {
  assert.match(source, /import \{ RefreshCw \} from "lucide-react"/);
  assert.match(source, /<button className="secondary" onClick=\{\(\) => void load\(\)\} disabled=\{state\.status === "loading"\}><RefreshCw size=\{15\} \/>刷新<\/button>/);
  assert.match(source, /state\.status === "failed" \? <ErrorState[^>]+retry=\{\(\) => void load\(\)\} \/>/);
});

test("recovery candidate filtering defaults to all and keeps the full list in all mode", () => {
  const defaultFilter = findStateInitializer("filter");
  assert.equal(defaultFilter?.getText(sourceFile), '"all"', "the filter should default to all candidates");

  const actionable = { candidate: { id: "actionable" }, available_actions: ["retry"] };
  const noActions = { candidate: { id: "no-actions" }, available_actions: [] };
  const candidates = [actionable, noActions];
  assert.deepEqual(Array.from(visibleItemsHelper.selectVisibleItems(candidates, "all")), candidates);
});

test("actionable recovery candidate filtering excludes candidates without available actions", () => {
  const candidates = [
    { candidate: { id: "actionable" }, available_actions: ["retry"] },
    { candidate: { id: "no-actions" }, available_actions: [] },
    { candidate: { id: "missing-actions" } },
    { candidate: { id: "invalid-actions" }, available_actions: null },
  ];

  assert.deepEqual(
    Array.from(visibleItemsHelper.selectVisibleItems(candidates, "actionable"), (item) => item.candidate.id),
    ["actionable"],
  );
});

const searchableCandidates = [
  {
    candidate: {
      id: "candidate-actionable",
      candidate_type: "WORLD_RULE",
      status: "READY",
      initial_error_code: "ProviderX.Timeout",
      source_trace_id: "Trace-Alpha",
    },
    available_actions: ["MANUAL_EDIT"],
  },
  {
    candidate: {
      id: "candidate-closed",
      candidate_type: "CHARACTER",
      status: "BLOCKED",
      initial_error_code: "WORLD_INFORMATION_MISSING",
      source_trace_id: "Trace-Beta",
    },
    available_actions: [],
  },
];

test("recovery candidate search matches type, status, error code, and source trace case-insensitively", () => {
  for (const query of ["world_rule", "ready", "timeout", "trace-alpha"]) {
    assert.deepEqual(
      Array.from(visibleItemsHelper.selectVisibleItems(searchableCandidates, "all", query), (item) => item.candidate.id),
      ["candidate-actionable"],
      `query ${query} should match metadata on the actionable candidate`,
    );
  }
  assert.deepEqual(
    Array.from(visibleItemsHelper.selectVisibleItems(searchableCandidates, "all", "  TrAcE-AlPhA  "), (item) => item.candidate.id),
    ["candidate-actionable"],
    "search should trim surrounding whitespace",
  );
});

test("recovery candidate ID search matches partial case-insensitive IDs and combines with actionable filtering", () => {
  const candidates = [
    {
      candidate: { id: "candidate-Alpha-01", candidate_type: "WORLD_RULE", status: "READY", initial_error_code: "TIMEOUT", source_trace_id: "trace-01" },
      available_actions: ["MANUAL_EDIT"],
    },
    {
      candidate: { id: "candidate-Alpha-02", candidate_type: "CHARACTER", status: "BLOCKED", initial_error_code: "MISSING", source_trace_id: "trace-02" },
      available_actions: [],
    },
  ];

  assert.deepEqual(
    Array.from(visibleItemsHelper.selectVisibleItems(candidates, "all", "CANDIDATE-aLpHa"), (item) => item.candidate.id),
    ["candidate-Alpha-01", "candidate-Alpha-02"],
    "a partial candidate ID query should match regardless of letter case",
  );
  assert.deepEqual(
    Array.from(visibleItemsHelper.selectVisibleItems(candidates, "actionable", "CANDIDATE-aLpHa"), (item) => item.candidate.id),
    ["candidate-Alpha-01"],
    "ID search must not bypass the actionable filter",
  );
});

test("recovery candidate search combines with the actionable filter", () => {
  assert.deepEqual(
    Array.from(visibleItemsHelper.selectVisibleItems(searchableCandidates, "actionable", "world_information_missing"), (item) => item.candidate.id),
    [],
    "a search match without available actions must not pass the actionable filter",
  );
  assert.deepEqual(
    Array.from(visibleItemsHelper.selectVisibleItems(searchableCandidates, "actionable", "providerx.timeout"), (item) => item.candidate.id),
    ["candidate-actionable"],
    "an actionable candidate must also match the search query",
  );
});

test("no search matches show a clear action while an actually empty list keeps its existing empty state", () => {
  assert.deepEqual(Array.from(visibleItemsHelper.selectVisibleItems(searchableCandidates, "all", "not-present")), []);
  assert.match(source, /items\.length \? <section className="stack">[\s\S]*visibleItems\.length \? visibleItems\.map\([\s\S]*<EmptyState title="没有匹配结果"[\s\S]*setSearch\(""\); setFilter\("all"\); \}\}>清除搜索与筛选/);
  assert.match(source, /<EmptyState title="当前没有待处理的恢复候选"/);
  assert.match(source, /: normalizedSearch \? <EmptyState title="没有匹配结果"[\s\S]*: <EmptyState title="当前没有可处理的恢复候选" description="所有候选当前都没有可执行操作。"/);
});

test("the result count follows the current search and actionable filter", () => {
  const allMatches = visibleItemsHelper.selectVisibleItems(searchableCandidates, "all");
  const actionableMatches = visibleItemsHelper.selectVisibleItems(searchableCandidates, "actionable");
  const searchedMatches = visibleItemsHelper.selectVisibleItems(searchableCandidates, "all", "trace-alpha");

  assert.equal(resultCountHelper.render(allMatches, searchableCandidates), "2 / 2");
  assert.equal(resultCountHelper.render(actionableMatches, searchableCandidates), "1 / 2");
  assert.equal(resultCountHelper.render(searchedMatches, searchableCandidates), "1 / 2");
});

test("zero matching candidates keep the zero count visible beside the existing empty state", () => {
  const noMatches = visibleItemsHelper.selectVisibleItems(searchableCandidates, "all", "not-present");

  assert.equal(resultCountHelper.render(noMatches, searchableCandidates), "0 / 2");
  assert.match(source, /<small className="muted" role="status" aria-live="polite">匹配 \{visibleItems\.length\} \/ \{items\.length\} 个恢复候选<\/small>\{visibleItems\.length \? visibleItems\.map/);
  assert.match(source, /normalizedSearch \? <EmptyState title="没有匹配结果"/);
  assert.match(source, /setSearch\(""\); setFilter\("all"\); \}\}>清除搜索与筛选/);
});

test("loading and failed list reads do not show a candidate result count", () => {
  assert.match(source, /state\.status === "loading" \? <LoadingState \/> : state\.status === "failed" \? <ErrorState[^>]+retry=\{\(\) => void load\(\)\} \/> : items\.length \? <section className="stack">[\s\S]*?<small className="muted" role="status" aria-live="polite">匹配/);
});

test("candidate search input has an accessible visible label", () => {
  assert.match(source, /<label className="field"><span>搜索恢复候选<\/span><input type="search" value=\{search\}/);
  assert.match(source, /placeholder="[^"]*候选 ID[^"]*"/);
});
