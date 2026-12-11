const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const page = fs.readFileSync(path.join(__dirname, "resource-workspace.tsx"), "utf8");
const sourceFile = ts.createSourceFile("resource-workspace.tsx", page, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let currentSelectionGuard;
let currentRenderGuard;
let currentAdoptionGuard;
let selectChapterDeclaration;
let renderDeclaration;
let adoptDeclaration;
let resourceCreateLockHelper;
let resourceItemsInitializer;
let resourceTypesInitializer;
let resourceThreadStatusesInitializer;
const visit = (node) => {
  if (ts.isFunctionDeclaration(node) && node.name?.text === "isCurrentChapterSelection") currentSelectionGuard = node;
  if (ts.isFunctionDeclaration(node) && node.name?.text === "isCurrentChapterRender") currentRenderGuard = node;
  if (ts.isFunctionDeclaration(node) && node.name?.text === "isCurrentChapterAdoption") currentAdoptionGuard = node;
  if (ts.isFunctionDeclaration(node) && node.name?.text === "acquireResourceCreateLock") resourceCreateLockHelper = node;
  if (ts.isFunctionDeclaration(node) && node.name?.text === "selectChapter") selectChapterDeclaration = node;
  if (ts.isFunctionDeclaration(node) && node.name?.text === "render") renderDeclaration = node;
  if (ts.isFunctionDeclaration(node) && node.name?.text === "adopt") adoptDeclaration = node;
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "items"
    && node.initializer?.getText(sourceFile).includes("spec.itemTitle")) resourceItemsInitializer = node.initializer;
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "types") resourceTypesInitializer = node.initializer;
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "threadStatuses") resourceThreadStatusesInitializer = node.initializer;
  ts.forEachChild(node, visit);
};
visit(sourceFile);
assert.ok(currentSelectionGuard, "chapter selection freshness should stay testable");
assert.ok(currentRenderGuard, "chapter render freshness should stay testable");
assert.ok(currentAdoptionGuard, "chapter adoption freshness should stay testable");
assert.ok(selectChapterDeclaration, "chapter selection should stay testable through its real handler");
assert.ok(renderDeclaration, "chapter render should stay testable through its real handler");
assert.ok(adoptDeclaration, "chapter adoption should stay testable through its real handler");
assert.ok(resourceCreateLockHelper, "resource creation should expose its small single-flight lock helper");
assert.ok(resourceItemsInitializer, "resource search should stay testable through its real filter expression");
assert.ok(resourceTypesInitializer, "resource type options should stay testable through their real expression");
assert.ok(resourceThreadStatusesInitializer, "story thread status options should stay testable through their real expression");
const compiledGuard = ts.transpileModule(`${currentSelectionGuard.getText(sourceFile)}\nexports.guard = isCurrentChapterSelection;`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const guardExports = {};
vm.runInNewContext(compiledGuard, { exports: guardExports });
const compiledRender = ts.transpileModule(
  `${currentSelectionGuard.getText(sourceFile)}\n${currentRenderGuard.getText(sourceFile)}\n${renderDeclaration.getText(sourceFile)}\nexports.render = render;`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;
const compiledAdopt = ts.transpileModule(
  `${currentSelectionGuard.getText(sourceFile)}\n${currentAdoptionGuard.getText(sourceFile)}\n${adoptDeclaration.getText(sourceFile)}\nexports.adopt = adopt;`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;
const compiled = ts.transpileModule(
  `${currentSelectionGuard.getText(sourceFile)}\n${selectChapterDeclaration.getText(sourceFile)}\nexports.isCurrentChapterSelection = isCurrentChapterSelection;\nexports.selectChapter = selectChapter;`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;
const compiledCreateLock = ts.transpileModule(
  `${resourceCreateLockHelper.getText(sourceFile)}\nexports.acquireResourceCreateLock = acquireResourceCreateLock;`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;
const createLockExports = {};
vm.runInNewContext(compiledCreateLock, { exports: createLockExports });
const compiledResourceSearch = ts.transpileModule(
  `exports.filterResources = (query, resource, spec, search, filter, term, storyThreadStatusFilter = "全部") => ${resourceItemsInitializer.getText(sourceFile)};`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;
const resourceSearchExports = {};
vm.runInNewContext(compiledResourceSearch, { exports: resourceSearchExports });
const compiledResourceTypes = ts.transpileModule(
  `exports.resourceTypes = (query, resource, term) => ${resourceTypesInitializer.getText(sourceFile)};`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;
const resourceTypesExports = {};
vm.runInNewContext(compiledResourceTypes, { exports: resourceTypesExports, Array, Set });
const compiledResourceThreadStatuses = ts.transpileModule(
  `exports.threadStatuses = (query, resource) => ${resourceThreadStatusesInitializer.getText(sourceFile)};`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;
const resourceThreadStatusExports = {};
vm.runInNewContext(compiledResourceThreadStatuses, { exports: resourceThreadStatusExports, Array, Set });

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
  return { promise, resolve, reject };
}

function createHarness(projectId = "project-a") {
  const calls = { requests: [], selected: [], drafts: [], draftStatuses: [], draftErrors: [], refreshErrors: [] };
  const pending = new Map();
  const state = {
    projectId,
    selectionRequest: { current: 0 },
    renderRequest: { current: 0 },
    renderInFlight: { current: new Set() },
    adoptRequest: { current: 0 },
    adoptInFlight: { current: new Set() },
    currentProjectId: { current: projectId },
    selectedChapterId: { current: null },
  };
  const exports = {};
  vm.runInNewContext(compiled, {
    exports,
    projectId: state.projectId,
    selectionRequest: state.selectionRequest,
    renderRequest: state.renderRequest,
    renderInFlight: state.renderInFlight,
    adoptRequest: state.adoptRequest,
    adoptInFlight: state.adoptInFlight,
    currentProjectId: state.currentProjectId,
    selectedChapterId: state.selectedChapterId,
    setSelected(value) { calls.selected.push(value); },
    setDraft(value) { calls.drafts.push(value); },
    setChapterDraftStatus(value) { calls.draftStatuses.push(value); },
    setChapterDraftError(value) { calls.draftErrors.push(value); },
    setAdoptionRefreshError(value) { calls.refreshErrors.push(value); },
    setMessage() {},
    setRenderingChapterId() {},
    setAdoptingChapterId() {},
    api(requestPath) {
      calls.requests.push(requestPath);
      const request = deferred();
      pending.set(requestPath, request);
      return request.promise;
    },
  });
  return { calls, pending, state, ...exports };
}

function createRenderHarness(chapterId = "chapter-a", projectId = "project-a") {
  const state = {
    projectId,
    selected: { id: chapterId },
    chapterDraftStatus: "ready",
    renderRequest: { current: 0 },
    renderInFlight: { current: new Set() },
    currentProjectId: { current: projectId },
    selectedChapterId: { current: chapterId },
    drafts: [],
    draftStatuses: [],
    draftErrors: [],
    messages: [],
    pending: [],
    errors: [],
    requests: [],
  };
  const exports = {};
  vm.runInNewContext(compiledRender, {
    exports,
    selected: state.selected,
    chapterDraftStatus: state.chapterDraftStatus,
    chapterDraftError: "",
    projectId: state.projectId,
    renderRequest: state.renderRequest,
    renderInFlight: state.renderInFlight,
    currentProjectId: state.currentProjectId,
    selectedChapterId: state.selectedChapterId,
    Error,
    setDraft(value) { state.drafts.push(value); },
    setChapterDraftStatus(value) { state.draftStatuses.push(value); },
    setChapterDraftError(value) { state.draftErrors.push(value); },
    setMessage(value) { state.messages.push(value); },
    setRenderingChapterId(value) { state.pending.push(value); },
    toast: { error(value) { state.errors.push(value); } },
    Date: { now: () => 123 },
    api(url, options) {
      let resolve;
      let reject;
      const promise = new Promise((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
      state.requests.push({ url, options, promise, resolve, reject });
      return promise;
    },
  });
  return { state, render: exports.render };
}

function createAdoptHarness(chapterId = "chapter-a", projectId = "project-a", options = {}) {
  const state = {
    projectId,
    selected: { id: chapterId, number: 1 },
    draft: { id: "draft-a", status: "VALIDATED" },
    adoptRequest: { current: 0 },
    adoptInFlight: { current: new Set() },
    currentProjectId: { current: projectId },
    selectedChapterId: { current: chapterId },
    messages: [],
    refreshErrors: [],
    pending: [],
    errors: [],
    requests: [],
    refetchCount: 0,
  };
  const exports = {};
  vm.runInNewContext(compiledAdopt, {
    exports,
    selected: state.selected,
    draft: state.draft,
    projectId: state.projectId,
    adoptRequest: state.adoptRequest,
    adoptInFlight: state.adoptInFlight,
    currentProjectId: state.currentProjectId,
    selectedChapterId: state.selectedChapterId,
    chapters: { refetch() {
      state.refetchCount += 1;
      if (options.refetchError) return Promise.reject(options.refetchError);
      return Promise.resolve({ isError: Boolean(options.refetchIsError) });
    } },
    setMessage(value) { if (value) state.messages.push(value); },
    setAdoptionRefreshError(value) { if (value) state.refreshErrors.push(value); },
    setAdoptingChapterId(value) { state.pending.push(value); },
    toast: { error(value) { state.errors.push(value); } },
    Error,
    api(url, options) {
      let resolve;
      let reject;
      const promise = new Promise((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
      state.requests.push({ url, options, promise, resolve, reject });
      return promise;
    },
  });
  return { state, adopt: exports.adopt };
}

const draftListPath = (chapterId) => `/projects/project-a/chapters/${chapterId}/writer/drafts`;
const draftDetailPath = (chapterId, draftId) => `${draftListPath(chapterId)}/${draftId}`;
const chapter = (id, number) => ({ id, number, title: `合成第${number}章` });
const resourceTerm = (value) => ({ CITY: "城市", LOCATION: "地点" })[value] || value;
const worldEntitySpec = {
  itemTitle: (item) => item.name,
  itemMeta: (item) => [resourceTerm(item.entity_type || "CUSTOM"), item.active === false ? "已停用" : "可用"],
};
const syntheticWorldEntities = [
  { id: "entity-cn", name: "晨湾", entity_type: "CITY", active: true, profile: { description: "靠近旧海沟的风暴观测城" } },
  { id: "entity-en", name: "白港", entity_type: "LOCATION", active: false, profile: { description: "The Storm Archive is beneath the eastern breakwater." } },
];
const storyThreadSpec = {
  itemTitle: (item) => item.title,
  itemMeta: (item) => [item.type, `进度 ${Math.round((item.progress || 0) * 100)}%`],
};
const syntheticStoryThreads = [
  { id: "thread-mystery-a", title: "潮汐警报", type: "MYSTERY", status: "OPEN", goal: "调查档案异常", progress: 0.25 },
  { id: "thread-relationship", title: "潮汐守望者", type: "RELATIONSHIP", status: "RESOLVED", goal: "确认守望者的选择", progress: 0.5 },
  { id: "thread-mystery-b", title: "档案线索", type: "MYSTERY", status: "RESOLVED", goal: "复核旧城区记录", progress: 0.75 },
];
function filterResources(data, resource, search = "", filter = "全部", spec = worldEntitySpec, statusFilter = "全部") {
  return Array.from(resourceSearchExports.filterResources({ data }, resource, spec, search, filter, resourceTerm, statusFilter));
}
async function flushPromiseContinuations() { await new Promise((resolve) => setImmediate(resolve)); }
function resolveRequest(harness, requestPath, value) {
  const request = harness.pending.get(requestPath);
  assert.ok(request, `expected pending request: ${requestPath}`);
  request.resolve(value);
}

test("the chapter selection guard rejects stale request, project, and chapter ownership", () => {
  assert.equal(harnessGuard(1, 1, "project-a", "project-a", "chapter-a", "chapter-a"), true);
  assert.equal(harnessGuard(1, 2, "project-a", "project-a", "chapter-a", "chapter-a"), false);
  assert.equal(harnessGuard(1, 1, "project-a", "project-b", "chapter-a", "chapter-a"), false);
  assert.equal(harnessGuard(1, 1, "project-a", "project-a", "chapter-a", "chapter-b"), false);
});

function harnessGuard(...args) { return guardExports.guard(...args); }

test("a late chapter A draft detail cannot replace chapter B after B finishes first", async () => {
  const harness = createHarness();
  const requestA = harness.selectChapter(chapter("chapter-a", 1));
  resolveRequest(harness, draftListPath("chapter-a"), [{ id: "draft-a" }]);
  await flushPromiseContinuations();
  assert.ok(harness.pending.has(draftDetailPath("chapter-a", "draft-a")), "chapter A detail should be in flight before selecting B");

  const requestB = harness.selectChapter(chapter("chapter-b", 2));
  resolveRequest(harness, draftListPath("chapter-b"), [{ id: "draft-b" }]);
  await flushPromiseContinuations();
  resolveRequest(harness, draftDetailPath("chapter-b", "draft-b"), { id: "draft-b", status: "PENDING", prose: "B 的合成草稿" });
  await requestB;
  const stateCountAfterB = harness.calls.draftStatuses.length;

  resolveRequest(harness, draftDetailPath("chapter-a", "draft-a"), { id: "draft-a", status: "VALIDATED", prose: "A 的迟到合成草稿" });
  await requestA;

  assert.equal(harness.calls.selected.at(-1).id, "chapter-b");
  assert.deepEqual(harness.calls.drafts.map((draft) => draft?.id ?? null), [null, null, "draft-b"]);
  assert.equal(harness.calls.draftStatuses.length, stateCountAfterB, "late chapter A completion must not change chapter B status");
  assert.equal(harness.calls.draftStatuses.at(-1), "ready");
  assert.equal(harness.calls.drafts.at(-1).status, "PENDING", "the validated A draft cannot enable adoption while B is selected");
});

test("a late chapter A draft list does not request detail or change chapter B state", async () => {
  const harness = createHarness();
  const requestA = harness.selectChapter(chapter("chapter-a", 1));
  const requestB = harness.selectChapter(chapter("chapter-b", 2));
  resolveRequest(harness, draftListPath("chapter-b"), [{ id: "draft-b" }]);
  await flushPromiseContinuations();
  resolveRequest(harness, draftDetailPath("chapter-b", "draft-b"), { id: "draft-b", status: "VALIDATED", prose: "B 的合成草稿" });
  await requestB;

  resolveRequest(harness, draftListPath("chapter-a"), [{ id: "draft-a" }]);
  await requestA;

  assert.equal(harness.calls.requests.includes(draftDetailPath("chapter-a", "draft-a")), false, "stale chapter A must not trigger its detail request");
  assert.equal(harness.calls.selected.at(-1).id, "chapter-b");
  assert.deepEqual(harness.calls.drafts.map((draft) => draft?.id ?? null), [null, null, "draft-b"]);
});

test("chapter draft loading distinguishes loading, empty, ready, and failed states in the UI", () => {
  assert.match(page, /const \[chapterDraftStatus, setChapterDraftStatus\] = useState/);
  assert.match(page, /chapterDraftStatus === "loading"/);
  assert.match(page, /"error"/);
  assert.match(page, /chapterDraftStatus === "empty"/);
  assert.match(page, /正在读取章节草稿/);
  assert.match(page, /无法读取章节草稿/);
  assert.match(page, /chapterDraftError \? <div[^>]*role="alert"[\s\S]*?\{chapterDraftError\}[\s\S]*?重试读取/);
  assert.match(page, /onClick=\{\(\) => void selectChapter\(selected\)\}/, "a failed read should offer a local retry for the selected chapter");
});

test("chapter draft list failure is visible and a local retry can load the current draft", async () => {
  const harness = createHarness();
  const failedRead = harness.selectChapter(chapter("chapter-a", 1));
  assert.equal(harness.calls.draftStatuses.at(-1), "loading");
  assert.equal(harness.calls.requests.at(-1), draftListPath("chapter-a"));

  harness.pending.get(draftListPath("chapter-a")).reject(new Error("synthetic list failure"));
  await failedRead;
  assert.equal(harness.calls.draftStatuses.at(-1), "error", "a list request error must not be mistaken for no draft");
  assert.ok(harness.calls.draftErrors.at(-1), "the current selection should expose a generic read error");
  assert.deepEqual(harness.calls.drafts.map((value) => value ?? null), [null, null]);

  const retry = harness.selectChapter(chapter("chapter-a", 1));
  assert.equal(harness.calls.requests.filter((requestPath) => requestPath === draftListPath("chapter-a")).length, 2);
  harness.pending.get(draftListPath("chapter-a")).resolve([{ id: "draft-a" }]);
  await flushPromiseContinuations();
  assert.equal(harness.calls.requests.at(-1), draftDetailPath("chapter-a", "draft-a"));
  harness.pending.get(draftDetailPath("chapter-a", "draft-a")).resolve({ id: "draft-a", status: "PENDING", prose: "合成稿" });
  await retry;

  assert.equal(harness.calls.draftStatuses.at(-1), "ready");
  assert.equal(harness.calls.draftErrors.at(-1), "");
  assert.equal(harness.calls.drafts.at(-1).id, "draft-a");
});

test("chapter draft detail failure clears loading state without reporting a false empty result", async () => {
  const harness = createHarness();
  const request = harness.selectChapter(chapter("chapter-a", 1));
  harness.pending.get(draftListPath("chapter-a")).resolve([{ id: "draft-a" }]);
  await flushPromiseContinuations();
  harness.pending.get(draftDetailPath("chapter-a", "draft-a")).reject(new Error("synthetic detail failure"));
  await request;

  assert.equal(harness.calls.draftStatuses.at(-1), "error", "a detail request error must remain distinct from an empty list");
  assert.ok(harness.calls.draftErrors.at(-1));
  assert.equal(harness.calls.drafts.at(-1), undefined, "failed detail reads must not publish an incomplete draft");
});

test("a successful empty draft list is distinct from a failed read", async () => {
  const harness = createHarness();
  const request = harness.selectChapter(chapter("chapter-a", 1));
  harness.pending.get(draftListPath("chapter-a")).resolve([]);
  await request;

  assert.equal(harness.calls.draftStatuses.at(-1), "empty");
  assert.equal(harness.calls.draftErrors.at(-1), "");
  assert.equal(harness.calls.requests.length, 1, "an empty list must not request a draft detail");
});

test("late draft failures and completions from chapter A cannot change chapter B read state", async () => {
  const harness = createHarness();
  const requestA = harness.selectChapter(chapter("chapter-a", 1));
  const requestB = harness.selectChapter(chapter("chapter-b", 2));
  harness.pending.get(draftListPath("chapter-b")).resolve([{ id: "draft-b" }]);
  await flushPromiseContinuations();
  harness.pending.get(draftDetailPath("chapter-b", "draft-b")).resolve({ id: "draft-b", status: "VALIDATED" });
  await requestB;
  const stateCountAfterB = harness.calls.draftStatuses.length;
  const draftCountAfterB = harness.calls.drafts.length;

  harness.pending.get(draftListPath("chapter-a")).reject(new Error("late chapter A failure"));
  await requestA;

  assert.equal(harness.calls.draftStatuses.length, stateCountAfterB, "a stale A failure/finally must not mark B failed or clear its state");
  assert.equal(harness.calls.draftStatuses.at(-1), "ready");
  assert.equal(harness.calls.drafts.length, draftCountAfterB);
  assert.equal(harness.calls.drafts.at(-1).id, "draft-b");
});

test("resource search misses are distinct from empty collections and can be cleared", () => {
  assert.match(page, /items\.length === 0 \? \(query\.data\?\.length \? <EmptyState title="没有匹配结果"/);
  assert.match(page, /description="更换关键词，或清除搜索与筛选条件。" action=\{<button className="secondary" type="button" onClick=\{\(\) => \{ setSearch\(""\); setFilter\("全部"\);/);
  assert.match(page, /if \(resource === "story-threads"\) setStoryThreadStatusFilter\("全部"\);/);
  assert.match(page, /<EmptyState title=\{`还没有\$\{spec\.title\}`\}/, "a truly empty collection should keep its create-first guidance");
});

test("world entity search matches Chinese description fragments", () => {
  const matches = filterResources(syntheticWorldEntities, "world-entities", "旧海沟");
  assert.deepEqual(matches.map((item) => item.id), ["entity-cn"]);
});

test("world entity search matches string profile descriptions", () => {
  const entities = [
    { id: "entity-string-profile", name: "沉船档案", entity_type: "LOCATION", active: true, profile: "潮汐观测记录保存在旧信号塔" },
    ...syntheticWorldEntities,
  ];

  assert.deepEqual(filterResources(entities, "world-entities", "旧信号塔").map((item) => item.id), ["entity-string-profile"]);
});

test("world entity search matches English description text without case sensitivity", () => {
  const matches = filterResources(syntheticWorldEntities, "world-entities", "sToRm aRcHiVe");
  assert.deepEqual(matches.map((item) => item.id), ["entity-en"]);
});

test("world entity name, type, and status remain searchable while other resource descriptions stay out of scope", () => {
  assert.deepEqual(filterResources(syntheticWorldEntities, "world-entities", "晨湾").map((item) => item.id), ["entity-cn"]);
  assert.deepEqual(filterResources(syntheticWorldEntities, "world-entities", "城市").map((item) => item.id), ["entity-cn"]);
  assert.deepEqual(filterResources(syntheticWorldEntities, "world-entities", "已停用").map((item) => item.id), ["entity-en"]);

  const characterSpec = {
    itemTitle: (item) => item.name,
    itemMeta: (item) => [item.current_state?.location_id ? `位置：${item.current_state.location_id}` : "位置尚未设定", item.goals?.current ? `目标：${item.goals.current}` : "当前目标尚未设定"],
  };
  const characters = [
    { id: "character-a", name: "林澄", profile: { description: "曾在旧海沟工作" } },
    { id: "character-string-profile", name: "周岚", profile: "曾在旧海沟工作" },
  ];
  assert.deepEqual(filterResources(characters, "characters", "旧海沟", "全部", characterSpec), [],
    "profile.description should be searchable only for world entities");
  assert.deepEqual(filterResources(characters, "characters", "林澄", "全部", characterSpec).map((item) => item.id), ["character-a"],
    "other resources should retain existing name search");
});

test("an empty world entity query still returns the complete collection", () => {
  assert.deepEqual(filterResources(syntheticWorldEntities, "world-entities", "").map((item) => item.id), ["entity-cn", "entity-en"]);
});

test("story thread type options come from the current data and include each type once", () => {
  assert.deepEqual(
    Array.from(resourceTypesExports.resourceTypes({ data: syntheticStoryThreads }, "story-threads", resourceTerm)),
    ["全部", "MYSTERY", "RELATIONSHIP"],
  );
  assert.match(page, /resource === "story-threads" \? \["全部", \.\.\.Array\.from\(new Set\(\(query\.data \|\| \[\]\)\.map\(\(item:any\) => item\.type\)\)\)\]/,
    "thread type options should use the loaded thread type values");
});

test("story thread type filtering keeps matching threads and all restores the full collection", () => {
  assert.deepEqual(
    filterResources(syntheticStoryThreads, "story-threads", "", "MYSTERY", storyThreadSpec).map((item) => item.id),
    ["thread-mystery-a", "thread-mystery-b"],
  );
  assert.deepEqual(
    filterResources(syntheticStoryThreads, "story-threads", "", "全部", storyThreadSpec).map((item) => item.id),
    syntheticStoryThreads.map((item) => item.id),
  );
});

test("resource type filters expose the selected option to assistive technology", () => {
  const attribute = (element, name) => element.openingElement.attributes.properties.find((item) =>
    ts.isJsxAttribute(item) && item.name.getText(sourceFile) === name,
  );
  const filterGroup = nodesFrom(sourceFile).find((node) => ts.isJsxElement(node)
    && node.openingElement.tagName.getText(sourceFile) === "div"
    && attribute(node, "className")?.initializer?.getText(sourceFile) === '"filter-chips"'
    && node.getText(sourceFile).includes("types.map(type => <button"));

  assert.ok(filterGroup, "resource type controls should remain grouped as one filter");
  assert.equal(attribute(filterGroup, "role")?.initializer?.getText(sourceFile), '"group"');
  assert.equal(attribute(filterGroup, "aria-label")?.initializer?.getText(sourceFile), '"筛选资源类型"');

  const typeButton = nodesFrom(filterGroup).find((node) => ts.isJsxElement(node)
    && node.openingElement.tagName.getText(sourceFile) === "button"
    && node.getText(sourceFile).includes("setFilter(type)"));
  assert.ok(typeButton, "each loaded type should have a selectable button");
  assert.equal(attribute(typeButton, "type")?.initializer?.getText(sourceFile), '"button"');
  assert.equal(attribute(typeButton, "onClick")?.initializer?.getText(sourceFile), "{() => setFilter(type)}");

  const pressedAttribute = attribute(typeButton, "aria-pressed")?.initializer;
  assert.ok(pressedAttribute && ts.isJsxExpression(pressedAttribute) && pressedAttribute.expression,
    "each type button should expose its selected state");
  const pressedExpression = pressedAttribute.expression.getText(sourceFile);
  assert.equal(pressedExpression, "filter === type");

  const types = ["全部", "CITY", "LOCATION"];
  const isPressed = (filter, type) => vm.runInNewContext(pressedExpression, { filter, type });
  for (const selected of types) {
    for (const type of types) {
      assert.equal(isPressed(selected, type), selected === type,
        `filter ${selected} should press only the ${type} option`);
    }
  }
  assert.match(attribute(typeButton, "className")?.initializer?.getText(sourceFile) || "", /filter === type/,
    "the visual active class should continue to follow the same filter state");
});

test("story thread search and type filters are combined and unmatched results can be cleared", () => {
  assert.deepEqual(
    filterResources(syntheticStoryThreads, "story-threads", "潮汐", "MYSTERY", storyThreadSpec).map((item) => item.id),
    ["thread-mystery-a"],
    "a thread must match both the search query and selected type",
  );
  assert.deepEqual(
    filterResources(syntheticStoryThreads, "story-threads", "档案", "RELATIONSHIP", storyThreadSpec),
    [],
    "a query and type with no overlap should return no threads even though source data exists",
  );
  assert.match(page, /items\.length === 0 \? \(query\.data\?\.length \? <EmptyState title="没有匹配结果"/);
  assert.match(page, /onClick=\{\(\) => \{ setSearch\(""\); setFilter\("全部"\); if \(resource === "story-threads"\) setStoryThreadStatusFilter\("全部"\); \}\}>清除搜索与筛选/);
});

test("story thread status options come from loaded data once and omit missing values", () => {
  const values = [
    ...syntheticStoryThreads,
    { id: "thread-missing-status", title: "状态待补充", type: "MYSTERY", status: "", progress: 0 },
    { id: "thread-no-status", title: "没有状态", type: "MYSTERY", progress: 0 },
  ];

  assert.deepEqual(
    Array.from(resourceThreadStatusExports.threadStatuses({ data: values }, "story-threads")),
    ["OPEN", "RESOLVED"],
  );
  assert.deepEqual(Array.from(resourceThreadStatusExports.threadStatuses({ data: values }, "characters")), []);
  assert.match(page, /role="group" aria-label="筛选剧情线程状态"/);
  assert.match(page, /aria-pressed=\{storyThreadStatusFilter === status\}/);
});

test("story thread status filters compose with existing search and type filters", () => {
  assert.deepEqual(
    filterResources(syntheticStoryThreads, "story-threads", "潮汐", "MYSTERY", storyThreadSpec, "OPEN").map((item) => item.id),
    ["thread-mystery-a"],
  );
  assert.deepEqual(
    filterResources(syntheticStoryThreads, "story-threads", "潮汐", "MYSTERY", storyThreadSpec, "RESOLVED"),
    [],
    "status, type, and query filters should all be required to match",
  );
});

test("clearing an unmatched story thread status filter resets search, type, and status", () => {
  assert.deepEqual(
    filterResources(syntheticStoryThreads, "story-threads", "档案", "RELATIONSHIP", storyThreadSpec, "OPEN"),
    [],
  );
  assert.match(page, /setSearch\(""\); setFilter\("全部"\); if \(resource === "story-threads"\) setStoryThreadStatusFilter\("全部"\);/,
    "clear-all should reset every active list filter");
  assert.deepEqual(
    filterResources(syntheticStoryThreads, "story-threads").map((item) => item.id),
    syntheticStoryThreads.map((item) => item.id),
    "the reset filter values should restore every thread",
  );
});

test("story thread filtering leaves source objects and status values unchanged", () => {
  const source = Object.freeze(syntheticStoryThreads.map((item) => Object.freeze({ ...item })));
  const original = JSON.stringify(source);

  const matches = filterResources(source, "story-threads", "潮汐", "MYSTERY", storyThreadSpec, "OPEN");

  assert.equal(JSON.stringify(source), original);
  assert.equal(source[0].status, "OPEN");
  assert.deepEqual(matches.map((item) => item.id), ["thread-mystery-a"]);
});

test("resource creation lock allows one request and can be reused after settlement", () => {
  const lock = { current: false };
  assert.equal(createLockExports.acquireResourceCreateLock(lock), true, "the first submit should acquire the lock");
  assert.equal(createLockExports.acquireResourceCreateLock(lock), false, "a duplicate submit while pending should be rejected");
  lock.current = false;
  assert.equal(createLockExports.acquireResourceCreateLock(lock), true, "a settled request should allow a later retry");
});

test("resource creation locks before mutation, disables the in-flight form, then releases without clearing failed drafts", () => {
  const createStart = page.indexOf("const create = useMutation({");
  const createEnd = page.indexOf("\n  });", createStart);
  assert.ok(createStart >= 0 && createEnd > createStart, "resource creation mutation should stay inspectable");
  const mutation = page.slice(createStart, createEnd);
  assert.match(mutation, /onSettled:[\s\S]*?createLockRef\.current\s*=\s*false/);
  const onError = mutation.slice(mutation.indexOf("onError:"));
  assert.match(onError, /toast\.error/);
  assert.doesNotMatch(onError, /setOpen\(false\)|form\.reset\(\)/, "failure should keep the dialog and draft available");
  assert.match(mutation, /onSuccess:[\s\S]*?closeCreateDialog\(\)[\s\S]*?form\.reset\(\)/, "only success should close and reset the form");

  const form = page.slice(createEnd, page.indexOf("</form>", createEnd));
  const lockIndex = form.indexOf("acquireResourceCreateLock(createLockRef)");
  const mutationIndex = form.indexOf("create.mutate");
  assert.ok(lockIndex >= 0 && mutationIndex > lockIndex, "submit must acquire the single-flight lock before mutation");
  assert.match(form, /<textarea\b(?=[^>]*\{\.\.\.form\.register\(field\.key\)\})(?=[^>]*disabled=\{dialogIsPending\})[^>]*\/>/);
  assert.match(form, /<select\b(?=[^>]*\{\.\.\.form\.register\(field\.key\)\})(?=[^>]*disabled=\{dialogIsPending\})[^>]*>/);
  assert.match(form, /<input\b(?=[^>]*type=\{field\.type\s*\|\|\s*"text"\})(?=[^>]*\{\.\.\.form\.register\(field\.key\)\})(?=[^>]*disabled=\{dialogIsPending\})[^>]*\/>/);
  assert.match(form, /aria-label="关闭" onClick=\{closeCreateDialog\} disabled=\{dialogIsPending\}/);
  assert.match(form, /<button className="secondary" type="button" onClick=\{closeCreateDialog\} disabled=\{dialogIsPending\}>取消<\/button>/);
});

test("the resource creation dialog is accessible and its shared close control restores trigger focus", () => {
  const nodes = [];
  const visitNodes = (node) => { nodes.push(node); ts.forEachChild(node, visitNodes); };
  visitNodes(sourceFile);
  const dialog = nodes.find((node) => ts.isJsxElement(node)
    && node.openingElement.tagName.getText(sourceFile) === "form"
    && node.openingElement.attributes.getText(sourceFile).includes('className="dialog"'));
  assert.ok(dialog, "the creation form should remain inside the accessible dialog");
  const attribute = (element, name) => element.openingElement.attributes.properties.find((item) =>
    ts.isJsxAttribute(item) && item.name.getText(sourceFile) === name,
  );
  assert.equal(attribute(dialog, "role")?.initializer?.getText(sourceFile), '"dialog"');
  assert.equal(attribute(dialog, "aria-modal")?.initializer?.getText(sourceFile), '"true"');
  const labelledBy = attribute(dialog, "aria-labelledby")?.initializer;
  assert.ok(labelledBy && ts.isStringLiteral(labelledBy), "the dialog must identify its visible title");
  const titleId = labelledBy.text;
  const heading = nodes.find((node) => ts.isJsxElement(node)
    && node.openingElement.tagName.getText(sourceFile) === "h2"
    && node.getText(sourceFile).includes("新建"));
  assert.ok(heading, "the new-resource dialog should retain its heading");
  assert.equal(attribute(heading, "id")?.initializer?.getText(sourceFile), JSON.stringify(titleId));

  const trigger = nodes.find((node) => ts.isJsxElement(node)
    && node.openingElement.tagName.getText(sourceFile) === "button"
    && node.getText(sourceFile).includes("新建")
    && !node.getText(sourceFile).includes("新建{spec.title}"));
  assert.ok(trigger, "the dialog trigger should remain available for focus restoration");
  const triggerRef = attribute(trigger, "ref")?.initializer;
  assert.ok(triggerRef && ts.isJsxExpression(triggerRef) && triggerRef.expression, "the trigger should have a focusable ref");
  const refName = triggerRef.expression.getText(sourceFile);
  assert.match(page, new RegExp(`${refName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.current`), "the new button should be retained as the create dialog trigger");
  assert.match(page, /dialogTriggerRef\.current\??\.focus\(\)/, "closing should restore focus to the control that opened the dialog");
  assert.match(page, /const openCreateDialog = \(\) => \{ dialogTriggerRef\.current = createTriggerRef\.current;/,
    "the create action should save its trigger before opening the dialog");

  const dialogButtons = [];
  const visitDialogButtons = (node) => {
    if (ts.isJsxElement(node) && node.openingElement.tagName.getText(sourceFile) === "button") dialogButtons.push(node);
    ts.forEachChild(node, visitDialogButtons);
  };
  visitDialogButtons(dialog);
  const closeButton = dialogButtons.find((button) => attribute(button, "aria-label")?.initializer?.getText(sourceFile) === '"关闭"');
  const cancelButton = dialogButtons.find((button) => button.getText(sourceFile).includes("取消"));
  assert.ok(closeButton && cancelButton, "both close and cancel controls should remain available");
  const closeAction = attribute(closeButton, "onClick")?.initializer?.getText(sourceFile);
  const cancelAction = attribute(cancelButton, "onClick")?.initializer?.getText(sourceFile);
  assert.ok(closeAction, "the close button should use a shared close action");
  assert.match(closeAction, /closeCreateDialog/, "the dialog controls should call the common close handler");
  assert.equal(cancelAction, closeAction, "close and cancel must share one close handler");
});

test("Escape closes the resource dialog except while its create mutation is pending", () => {
  const effect = nodesFrom(sourceFile).find((node) => ts.isCallExpression(node)
    && ts.isIdentifier(node.expression) && node.expression.text === "useEffect"
    && node.arguments[0]?.getText(sourceFile).includes("Escape")
    && node.arguments[0]?.getText(sourceFile).includes("create.isPending"));
  assert.ok(effect, "an effect should handle Escape while the dialog is open");
  const callback = effect.arguments[0];
  const runtimeFor = (isPending, updatePending = false) => {
    const listeners = new Map();
    const calls = { closed: 0, removed: 0 };
    const target = {
      addEventListener(name, handler) { listeners.set(name, handler); },
      removeEventListener(name, handler) { if (listeners.get(name) === handler) calls.removed += 1; listeners.delete(name); },
    };
    const runtime = { open: true, create: { isPending }, updateThread: { isPending: updatePending }, closeCreateDialog() { calls.closed += 1; }, window: target, document: target };
    const compiledEffect = ts.transpileModule(`(${callback.getText(sourceFile)})`, {
      compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2020 },
    }).outputText;
    const runEffect = vm.runInNewContext(compiledEffect, runtime);
    return { calls, listeners, cleanup: runEffect() };
  };

  const idle = runtimeFor(false);
  const keydown = idle.listeners.get("keydown");
  assert.equal(typeof keydown, "function", "the open dialog should listen for keydown");
  keydown({ key: "Enter", preventDefault() {} });
  assert.equal(idle.calls.closed, 0, "other keys must not close the dialog");
  let prevented = false;
  keydown({ key: "Escape", preventDefault() { prevented = true; } });
  assert.equal(idle.calls.closed, 1, "Escape should close an idle dialog");
  assert.equal(prevented, true, "Escape should not trigger the browser's default action");
  idle.cleanup?.();
  assert.equal(idle.listeners.size, 0, "the keydown listener should be removed on cleanup");

  const pending = runtimeFor(true);
  let pendingPrevented = false;
  pending.listeners.get("keydown")({ key: "Escape", preventDefault() { pendingPrevented = true; } });
  assert.equal(pending.calls.closed, 0, "Escape must not close while creation is pending");
  assert.equal(pendingPrevented, false, "pending creation should leave Escape unhandled");

  const updatePending = runtimeFor(false, true);
  let updatePrevented = false;
  updatePending.listeners.get("keydown")({ key: "Escape", preventDefault() { updatePrevented = true; } });
  assert.equal(updatePending.calls.closed, 0, "Escape must not close while a thread update is pending");
  assert.equal(updatePrevented, false, "pending update should leave Escape unhandled");
});

test("trigger focus restoration waits for the dialog to close and creation to settle", () => {
  const focusEffect = nodesFrom(sourceFile).find((node) => ts.isCallExpression(node)
    && ts.isIdentifier(node.expression) && node.expression.text === "useEffect"
    && node.arguments[0]?.getText(sourceFile).includes("restoreCreateTriggerFocusRef.current")
    && node.arguments[0]?.getText(sourceFile).includes("create.isPending")
    && node.arguments[0]?.getText(sourceFile).includes("dialogTriggerRef.current?.focus()"));
  assert.ok(focusEffect, "focus should be restored by an effect after render state settles");
  const callback = focusEffect.arguments[0];
  const focusEffectSource = callback.getText(sourceFile);
  assert.match(focusEffectSource, /if\s*\(\s*open\s*\|\|\s*create\.isPending\s*\|\|\s*updateThread\.isPending\s*\|\|\s*!restoreCreateTriggerFocusRef\.current\s*\)\s*return/);
  assert.ok(focusEffectSource.indexOf("restoreCreateTriggerFocusRef.current = false") < focusEffectSource.indexOf("dialogTriggerRef.current?.focus()"), "clear the pending marker when restoring focus");
  const compiledEffect = ts.transpileModule(`(${callback.getText(sourceFile)})`, {
    compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const restoreRef = { current: true };
  const focusCalls = [];
  const runtime = {
    open: false,
    create: { isPending: true },
    restoreCreateTriggerFocusRef: restoreRef,
    updateThread: { isPending: false },
    dialogTriggerRef: { current: { focus() { focusCalls.push("focused"); } } },
  };
  const runEffect = vm.runInNewContext(compiledEffect, runtime);

  runEffect();
  assert.deepEqual(focusCalls, [], "pending creation must defer focus restoration");
  assert.equal(restoreRef.current, true, "the pending restoration marker must remain set");

  runtime.create.isPending = false;
  runtime.updateThread.isPending = true;
  runtime.open = false;
  runEffect();
  assert.deepEqual(focusCalls, [], "pending edit updates must also defer focus restoration");
  assert.equal(restoreRef.current, true, "pending edit must preserve the restoration marker");

  runtime.updateThread.isPending = false;
  runtime.open = true;
  runEffect();
  assert.deepEqual(focusCalls, [], "focus must wait until the dialog is actually closed");
  assert.equal(restoreRef.current, true, "the marker must remain until both conditions are satisfied");

  runtime.open = false;
  runEffect();
  assert.deepEqual(focusCalls, ["focused"], "settling after close should restore focus once");
  assert.equal(restoreRef.current, false, "successful focus restoration should clear its marker");

  runEffect();
  assert.deepEqual(focusCalls, ["focused"], "a cleared marker must prevent repeated focus changes");
});

function nodesFrom(root) {
  const nodes = [];
  const visit = (node) => { nodes.push(node); ts.forEachChild(node, visit); };
  visit(root);
  return nodes;
}

test("the selected chapter render is single-flight and exposes pending button feedback", async () => {
  const harness = createRenderHarness();
  const first = harness.render();
  const duplicate = harness.render();
  assert.equal(harness.state.requests.length, 1, "a rapid second click must not send another Writer request");
  assert.deepEqual(Array.from(harness.state.renderInFlight.current), ["chapter-a"]);
  assert.deepEqual(harness.state.pending, ["chapter-a"]);
  assert.match(page, /<button onClick=\{render\} disabled=\{renderingChapterId === String\(selected\.id\) \|\| chapterDraftStatus === "loading" \|\| Boolean\(chapterDraftError\)\}>[\s\S]*?正在生成…/);

  harness.state.requests[0].resolve({ id: "rendered-a", status: "PENDING" });
  await Promise.all([first, duplicate]);
  assert.deepEqual(harness.state.drafts, [{ id: "rendered-a", status: "PENDING" }]);
  assert.equal(harness.state.messages.at(-1), "正文草稿已生成。采用前，它仍只是可追溯的章节投影。");
  assert.equal(harness.state.pending.at(-1), null, "success releases the pending state");
  assert.equal(harness.state.renderInFlight.current.size, 0);
});

test("chapter switches and unmounts ignore late render responses without changing the new pending state", async () => {
  const harness = createRenderHarness();
  const request = harness.render();
  harness.state.renderRequest.current += 1;
  harness.state.selectedChapterId.current = "chapter-b";
  harness.state.selected = { id: "chapter-b" };
  harness.state.pending.push(null);
  harness.state.requests[0].resolve({ id: "stale-a" });
  await request;
  assert.deepEqual(harness.state.drafts, []);
  assert.equal(harness.state.messages.includes("正文草稿已生成。采用前，它仍只是可追溯的章节投影。"), false);
  assert.deepEqual(harness.state.pending, ["chapter-a", null], "late cleanup must not replace the selected chapter's pending state");

  const unmountHarness = createRenderHarness();
  const unmountRequest = unmountHarness.render();
  unmountHarness.state.renderRequest.current += 1;
  unmountHarness.state.selectedChapterId.current = null;
  unmountHarness.state.requests[0].resolve({ id: "unmounted-result" });
  await unmountRequest;
  assert.deepEqual(unmountHarness.state.drafts, []);
  assert.equal(unmountHarness.state.messages.includes("正文草稿已生成。采用前，它仍只是可追溯的章节投影。"), false);
  assert.deepEqual(unmountHarness.state.pending, ["chapter-a"], "unmounted handlers must not publish state updates");
});

test("a failed render releases the chapter lock so the author can retry", async () => {
  const harness = createRenderHarness();
  const failed = harness.render();
  harness.state.requests[0].reject(new Error("synthetic Writer failure"));
  await failed;
  assert.deepEqual(harness.state.errors, ["synthetic Writer failure"]);
  assert.equal(harness.state.pending.at(-1), null);
  assert.equal(harness.state.renderInFlight.current.size, 0);

  const retry = harness.render();
  assert.equal(harness.state.requests.length, 2);
  harness.state.requests[1].resolve({ id: "rendered-after-retry" });
  await retry;
  assert.deepEqual(harness.state.drafts, [{ id: "rendered-after-retry" }]);
  assert.equal(harness.state.pending.at(-1), null);
});

test("chapter adoption is single-flight and exposes pending button feedback", async () => {
  const harness = createAdoptHarness();
  const first = harness.adopt();
  const duplicate = harness.adopt();

  assert.equal(harness.state.requests.length, 1, "a rapid second click must not send another adoption request");
  assert.deepEqual(Array.from(harness.state.adoptInFlight.current), ["chapter-a"]);
  assert.deepEqual(harness.state.pending, ["chapter-a"]);
  assert.equal(harness.state.requests[0].url, "/projects/project-a/chapters/chapter-a/writer/drafts/draft-a/adopt");
  assert.equal(harness.state.requests[0].options.method, "POST");
  assert.deepEqual(JSON.parse(harness.state.requests[0].options.body), { replace_title: false });
  assert.match(page, /<button className="secondary" disabled=\{!draft \|\| draft\.status !== "VALIDATED" \|\| adoptingChapterId === String\(selected\.id\)\} onClick=\{adopt\}>[\s\S]*?正在采用…/);

  harness.state.requests[0].resolve({ id: "chapter-a" });
  await Promise.all([first, duplicate]);
  assert.deepEqual(harness.state.messages, ["第 1 章草稿已采用为当前章节正文。"]);
  assert.equal(harness.state.refetchCount, 1);
  assert.equal(harness.state.pending.at(-1), null, "success releases the pending state");
  assert.equal(harness.state.adoptInFlight.current.size, 0);
});

test("chapter adoption remains successful when refreshing the chapter list fails", async () => {
  const harness = createAdoptHarness("chapter-a", "project-a", { refetchError: new Error("synthetic list refresh failure") });
  const request = harness.adopt();

  harness.state.requests[0].resolve({ id: "chapter-a" });
  await request;

  assert.deepEqual(harness.state.messages, ["第 1 章草稿已采用为当前章节正文。"], "a successful adoption stays confirmed after a later refresh failure");
  assert.deepEqual(harness.state.refreshErrors, ["草稿已采用，但章节列表刷新失败。请重试刷新以查看最新状态。"], "refresh failure is reported separately from adoption failure");
  assert.deepEqual(harness.state.errors, [], "a refresh failure must not be reported as an adoption failure");
  assert.equal(harness.state.refetchCount, 1);
  assert.equal(harness.state.pending.at(-1), null);
  assert.equal(harness.state.adoptInFlight.current.size, 0);
  assert.match(page, /chapterListRefreshError && <div className="preview-warning" role="alert">[\s\S]*?重试刷新/,
    "the distinct refresh failure should be visible with a refresh retry, not another adoption retry");
});

test("chapter adoption ignores late results after selection change, project change, or unmount", async () => {
  const staleCases = [
    {
      name: "selection change",
      invalidate(state) {
        state.adoptRequest.current += 1;
        state.selectedChapterId.current = "chapter-b";
      },
    },
    {
      name: "project change",
      invalidate(state) {
        state.adoptRequest.current += 1;
        state.currentProjectId.current = "project-b";
      },
    },
    {
      name: "unmount",
      invalidate(state) {
        state.adoptRequest.current += 1;
        state.selectedChapterId.current = null;
      },
    },
  ];

  for (const staleCase of staleCases) {
    const harness = createAdoptHarness();
    const request = harness.adopt();
    staleCase.invalidate(harness.state);
    harness.state.requests[0].resolve({ id: "chapter-a" });
    await request;

    assert.deepEqual(harness.state.messages, [], `${staleCase.name} must not receive adoption success feedback`);
    assert.deepEqual(harness.state.errors, [], `${staleCase.name} must not receive stale errors`);
    assert.equal(harness.state.refetchCount, 0, `${staleCase.name} must not refetch as the old selection`);
    assert.deepEqual(harness.state.pending, ["chapter-a"], `${staleCase.name} must not publish stale cleanup state`);
    assert.equal(harness.state.adoptInFlight.current.size, 0, `${staleCase.name} must release the in-flight lock`);
  }
});

test("a failed chapter adoption releases its lock so the author can retry", async () => {
  const harness = createAdoptHarness();
  const failed = harness.adopt();
  harness.state.requests[0].reject(new Error("synthetic adoption failure"));
  await failed;

  assert.deepEqual(harness.state.errors, ["synthetic adoption failure"]);
  assert.deepEqual(harness.state.messages, []);
  assert.equal(harness.state.pending.at(-1), null);
  assert.equal(harness.state.adoptInFlight.current.size, 0);

  const retry = harness.adopt();
  assert.equal(harness.state.requests.length, 2);
  harness.state.requests[1].resolve({ id: "chapter-a" });
  await retry;

  assert.deepEqual(harness.state.messages, ["第 1 章草稿已采用为当前章节正文。"]);
  assert.equal(harness.state.pending.at(-1), null);
  assert.equal(harness.state.adoptInFlight.current.size, 0);
});

test("required resource text rejects whitespace-only values and trims valid input", () => {
  let requiredSchemaExpression;
  const findRequiredSchema = (node) => {
    if (ts.isConditionalExpression(node) && node.condition.getText(sourceFile) === "field.required") {
      requiredSchemaExpression = node.whenTrue;
      return;
    }
    ts.forEachChild(node, findRequiredSchema);
  };
  findRequiredSchema(sourceFile);
  assert.ok(requiredSchemaExpression, "the resource schema should keep a testable required-field branch");

  const requiredSchema = vm.runInNewContext(`(${requiredSchemaExpression.getText(sourceFile)})`, { z: require("zod").z });
  assert.equal(requiredSchema.safeParse(" \t \n ").success, false, "whitespace-only values must fail required validation");
  assert.equal(requiredSchema.parse(" tidal \n "), "tidal", "valid required text should be trimmed before submission");
});

function resourceWorkspaceVariable(name) {
  const declaration = nodesFrom(sourceFile).find((node) => ts.isVariableDeclaration(node)
    && ts.isIdentifier(node.name)
    && node.name.text === name);
  assert.ok(declaration?.initializer, `expected ${name} to remain inspectable`);
  return declaration.initializer;
}

function evaluateWorkspaceExpression(expression, globals = {}) {
  const compiledExpression = ts.transpileModule(`exports.value = ${expression.getText(sourceFile)};`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(compiledExpression, { exports, ...globals });
  return exports.value;
}

function mutationCallback(name) {
  const initializer = resourceWorkspaceVariable("updateThread");
  assert.ok(ts.isCallExpression(initializer) && initializer.arguments[0] && ts.isObjectLiteralExpression(initializer.arguments[0]),
    "thread updates should use an inspectable mutation options object");
  const property = initializer.arguments[0].properties.find((item) => ts.isPropertyAssignment(item)
    && item.name.getText(sourceFile) === name);
  assert.ok(property?.initializer, `updateThread should define ${name}`);
  return property.initializer;
}

test("story thread edit action opens a prefilled form for editable metadata", () => {
  const openEdit = evaluateWorkspaceExpression(resourceWorkspaceVariable("openThreadEditDialog"), {
    dialogTriggerRef: { current: null },
    setEditingThread(value) { calls.editingThread = value; },
    setEditError(value) { calls.editError = value; },
    form: { reset(value) { calls.resetValues = value; } },
    setOpen(value) { calls.open = value; },
  });
  const calls = {};
  const thread = { id: "thread-a", title: "待核调查", type: "MYSTERY", goal: "确认线索边界", weight: 2, status: "OPEN", progress: 0.4 };
  const trigger = { id: "edit-trigger" };
  openEdit(thread, trigger);

  assert.equal(calls.editingThread, thread);
  assert.equal(calls.editError, "");
  assert.deepEqual(JSON.parse(JSON.stringify(calls.resetValues)), { title: "待核调查", type: "MYSTERY", goal: "确认线索边界", weight: "2" });
  assert.equal(calls.open, true);
  assert.match(page, /aria-label=\{`编辑剧情线程 \$\{item\.title\}`\} onClick=\{event => openThreadEditDialog\(item, event\.currentTarget\)\}/,
    "each story thread should expose an edit action tied to the selected row");
});

test("story thread status and progress stay read-only and never enter the PATCH payload", async () => {
  const readonlyFields = nodesFrom(sourceFile).filter((node) => ts.isJsxSelfClosingElement(node)
    && node.tagName.getText(sourceFile) === "input"
    && node.attributes.getText(sourceFile).includes("readOnly")
    && (node.getText(sourceFile).includes("editingThread.status") || node.getText(sourceFile).includes("editingThread.progress")));
  assert.equal(readonlyFields.length, 2, "status and progress should each have one read-only field");

  const requests = [];
  const mutationFn = evaluateWorkspaceExpression(mutationCallback("mutationFn"), {
    projectId: "project-a",
    api(path, options) { requests.push({ path, options }); return Promise.resolve({ id: "thread-a" }); },
  });
  await mutationFn({
    id: "thread-a",
    values: { title: " 更新标题 ", type: " MYSTERY ", goal: "更新目标", weight: "3", status: "RESOLVED", progress: 0.99, id: "forged-id" },
  });

  assert.equal(requests.length, 1);
  assert.equal(requests[0].path, "/story-threads/thread-a");
  assert.equal(requests[0].options.method, "PATCH");
  assert.deepEqual(JSON.parse(requests[0].options.body), { title: "更新标题", type: "MYSTERY", goal: "更新目标", weight: 3 });
});

test("successful story thread update refreshes its list, closes the dialog, and resets the form", async () => {
  const calls = { invalidations: [], messages: [], closes: 0, resets: 0 };
  const onSuccess = evaluateWorkspaceExpression(mutationCallback("onSuccess"), {
    toast: { success(value) { calls.messages.push(value); } },
    queryClient: { invalidateQueries(value) { calls.invalidations.push(value); } },
    projectId: "project-a",
    spec: { endpoint: "story-threads" },
    closeCreateDialog() { calls.closes += 1; },
    form: { reset() { calls.resets += 1; } },
  });
  await onSuccess();

  assert.deepEqual(calls.messages, ["剧情线程更新成功"]);
  assert.deepEqual(JSON.parse(JSON.stringify(calls.invalidations)), [{ queryKey: ["resource", "project-a", "story-threads"] }]);
  assert.equal(calls.closes, 1);
  assert.equal(calls.resets, 1);
});

test("failed story thread update keeps the edit form open and exposes an accessible error", () => {
  const errors = [];
  const onError = evaluateWorkspaceExpression(mutationCallback("onError"), {
    setEditError(value) { errors.push(value); },
  });
  onError(new Error("synthetic update failure"));

  assert.deepEqual(errors, ["保存失败：synthetic update failure"]);
  assert.match(page, /\{editError && <p className="field-error" role="alert">\{editError\}<\/p>\}/);
  const updateMutation = resourceWorkspaceVariable("updateThread").getText(sourceFile);
  assert.doesNotMatch(updateMutation, /onError:[\s\S]*?(?:closeCreateDialog|form\.reset|setEditingThread\(null\))/,
    "a failed patch should not close the form or discard its current values");
});

test("story thread update is single-flight and blocks all dialog close controls while pending", () => {
  const submitDialog = evaluateWorkspaceExpression(resourceWorkspaceVariable("submitDialog"), {
    editingThread: { id: "thread-a" },
    createLockRef: { current: false },
    acquireResourceCreateLock: createLockExports.acquireResourceCreateLock,
    setEditError() {},
    updateThread: { mutate(value) { calls.push(value); } },
  });
  const calls = [];
  const values = { title: "标题", type: "MYSTERY", goal: "目标", weight: "1" };
  submitDialog(values);
  submitDialog(values);

  assert.equal(calls.length, 1, "only one PATCH mutation should start while the lock is held");
  assert.equal(calls[0].id, "thread-a");
  assert.equal(calls[0].values, values);
  assert.match(page, /const dialogIsPending = create\.isPending \|\| updateThread\.isPending/);
  assert.match(page, /event\.key !== "Escape" \|\| create\.isPending \|\| updateThread\.isPending/,
    "Escape must leave the edit form open while its PATCH is pending");
  const dialog = nodesFrom(sourceFile).find((node) => ts.isJsxElement(node)
    && node.openingElement.tagName.getText(sourceFile) === "form"
    && node.openingElement.attributes.getText(sourceFile).includes("form.handleSubmit(submitDialog)"));
  assert.ok(dialog, "the edit action should use the resource dialog");
  const buttons = nodesFrom(dialog).filter((node) => ts.isJsxElement(node)
    && node.openingElement.tagName.getText(sourceFile) === "button");
  const attribute = (button, name) => button.openingElement.attributes.properties.find((item) =>
    ts.isJsxAttribute(item) && item.name.getText(sourceFile) === name,
  );
  for (const button of buttons.filter((item) => item.getText(sourceFile).includes("关闭") || item.getText(sourceFile).includes("取消"))) {
    assert.equal(attribute(button, "disabled")?.initializer?.getText(sourceFile), "{dialogIsPending}",
      "close and cancel controls must be disabled until the PATCH settles");
  }
  const submitButton = buttons.find((button) => button.getText(sourceFile).includes("保存更改"));
  assert.ok(submitButton, "the edit dialog should expose a save action");
  assert.equal(attribute(submitButton, "disabled")?.initializer?.getText(sourceFile), "{dialogIsPending}",
    "the submit control must be disabled until the PATCH settles");
});
