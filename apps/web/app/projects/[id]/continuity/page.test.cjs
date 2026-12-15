const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "page.tsx"), "utf8");
const reviewWorklistSource = fs.readFileSync(path.join(__dirname, "../../../continuity-review-worklist.ts"), "utf8");
const sceneLinkSource = fs.readFileSync(path.join(__dirname, "../../../continuity-scene-links.ts"), "utf8");
const sourceFile = ts.createSourceFile("page.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const compiledSceneLinks = ts.transpileModule(sceneLinkSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const sceneLinks = {};
vm.runInNewContext(compiledSceneLinks, { exports: sceneLinks });
const declaration = sourceFile.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "isCurrentSnapshotRequest");
const filterDeclaration = sourceFile.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "filterUnresolvedForeshadowings");
const timelineChapterDeclaration = sourceFile.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "timelineEventChapterNumber");
const timelineFilterDeclaration = sourceFile.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "filterTimelineEvents");
const characterFilterDeclaration = sourceFile.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "filterContinuityCharacterStates");
const safeProjectIdDeclaration = sourceFile.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "safeContinuityProjectId");
assert.ok(declaration, "snapshot request currentness should stay testable");
assert.ok(filterDeclaration, "unresolved foreshadowing filtering should stay testable");
assert.ok(timelineChapterDeclaration, "timeline event source chapters should stay testable");
assert.ok(timelineFilterDeclaration, "timeline event filtering should stay testable");
assert.ok(characterFilterDeclaration, "snapshot character-state filtering should stay testable");
assert.ok(safeProjectIdDeclaration, "continuity export filenames should share a testable project-id sanitizer");
const compiled = ts.transpileModule(`${declaration.getText(sourceFile)}\n${filterDeclaration.getText(sourceFile)}\n${timelineChapterDeclaration.getText(sourceFile)}\n${timelineFilterDeclaration.getText(sourceFile)}\n${characterFilterDeclaration.getText(sourceFile)}\n${safeProjectIdDeclaration.getText(sourceFile)}\nexports.isCurrentSnapshotRequest = isCurrentSnapshotRequest;\nexports.filterUnresolvedForeshadowings = filterUnresolvedForeshadowings;\nexports.timelineEventChapterNumber = timelineEventChapterNumber;\nexports.filterTimelineEvents = filterTimelineEvents;\nexports.filterContinuityCharacterStates = filterContinuityCharacterStates;\nexports.safeContinuityProjectId = safeContinuityProjectId;`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(compiled, { exports: helper, list: (value) => Array.isArray(value) ? value : [] });

test("only the latest volume snapshot request may update result or error state", () => {
  const firstRequest = 1;
  const latestRequest = 2;
  assert.equal(helper.isCurrentSnapshotRequest(firstRequest, latestRequest), false);
  assert.equal(helper.isCurrentSnapshotRequest(latestRequest, latestRequest), true);
  assert.match(source, /const requestId = \+\+snapshotRequestSequence\.current/);
  assert.match(source, /if \(isCurrentSnapshotRequest\(requestId, snapshotRequestSequence\.current\) && currentProjectId\.current === projectId\) \{\s*reviewDirty\.current = \{ projectId, dirty: false \};\s*reviewSnapshotGeneration\.current \+= 1;\s*setSnapshotState\(\{ projectId, value: nextSnapshot \}\);\s*setSnapshotReadError\(null\);\s*\}/);
  assert.match(source, /catch \{\s*if \(isCurrentSnapshotRequest\(requestId, snapshotRequestSequence\.current\) && currentProjectId\.current === projectId\) \{\s*setSnapshotReadError\(\{ projectId, volume, message: "无法读取该卷的封存快照，请重试。" \}\);\s*\}/);
  assert.match(source, /useEffect\(\(\) => \(\) => \{ snapshotRequestSequence\.current \+= 1; \}, \[params\.id\]\)/);
});

function volumeListEffectSource() {
  let effect;
  const visit = (node) => {
    if (ts.isCallExpression(node) && node.expression.getText(sourceFile) === "useEffect"
      && ts.isArrowFunction(node.arguments[0])
      && node.arguments[1]?.getText(sourceFile).startsWith("[params.id")
      && node.arguments[0].getText(sourceFile).includes("/volumes`")) {
      effect = node.arguments[0];
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  assert.ok(effect, "the project-scoped volume list effect should remain testable");
  return effect.getText(sourceFile);
}

function createVolumeListEffectRuntime(projectId = "project-a") {
  const requests = [];
  const state = {
    volumeList: { projectId: "old-project", values: [{ id: "stale" }] },
    volumeListState: { projectId: "old-project", status: "ready" },
    volumeListStates: [],
    snapshot: { projectId: "old-project", value: { snapshot: { stale: true } } },
    snapshotReadError: { projectId: "old-project", volume: { id: "old-volume" }, message: "old snapshot error" },
    error: "old error",
    message: "old message",
    unresolvedQuery: "old foreshadowing query",
    timelineQuery: "old timeline query",
    characterQuery: "old character query",
    loadingVolumeId: "old-volume",
  };
  const runtime = {
    exports: {},
    params: { id: projectId },
    currentProjectId: { current: projectId },
    volumeListRetry: 0,
    volumeListRequestSequence: { current: 0 },
    reviewDirty: { current: { projectId, dirty: false } },
    setVolumeList(value) { state.volumeList = value; },
    setStoredVolumeListState(value) { state.volumeListState = value; state.volumeListStates.push(value); },
    setSnapshotState(value) { state.snapshot = value; },
    setSnapshotReadError(value) { state.snapshotReadError = value; },
    setError(value) { state.error = value; },
    setMessage(value) { state.message = value; },
    setUnresolvedForeshadowingQuery(value) { state.unresolvedQuery = value; },
    setTimelineEventQuery(value) { state.timelineQuery = value; },
    setCharacterStateQuery(value) { state.characterQuery = value; },
    setLoadingVolumeId(value) { state.loadingVolumeId = value; },
    api(path) {
      let resolve;
      let reject;
      const promise = new Promise((complete, fail) => { resolve = complete; reject = fail; });
      requests.push({ path, resolve, reject });
      return promise;
    },
    ApiError: class ApiError extends Error {},
  };
  const compiled = ts.transpileModule(`exports.effect = ${volumeListEffectSource()};`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  vm.runInNewContext(compiled, runtime);
  return { runtime, requests, state };
}

test("changing projects clears old continuity data before the new volume list loads", () => {
  const { runtime, requests, state } = createVolumeListEffectRuntime();
  runtime.exports.effect();

  assert.deepEqual(requests.map((request) => request.path), ["/projects/project-a/volumes"]);
  assert.equal(state.volumeList, null);
  assert.equal(state.volumeListState.status, "loading");
  assert.equal(state.volumeListState.projectId, "project-a");
  assert.equal(state.snapshot, null);
  assert.equal(state.snapshotReadError, null);
  assert.equal(state.error, "");
  assert.equal(state.message, "");
  assert.equal(state.unresolvedQuery, "");
  assert.equal(state.timelineQuery, "");
  assert.equal(state.characterQuery, "");
  assert.equal(state.loadingVolumeId, null);
});

test("late volume-list success from a prior project cannot replace the current project list", async () => {
  const { runtime, requests, state } = createVolumeListEffectRuntime();
  const cleanupFirst = runtime.exports.effect();
  runtime.currentProjectId.current = "project-b";
  runtime.params = { id: "project-b" };
  cleanupFirst();
  const cleanupSecond = runtime.exports.effect();

  requests[0].resolve([{ id: "stale-project-volume" }]);
  await Promise.resolve();
  assert.equal(state.volumeList, null, "the stale response must not repopulate project A data");
  requests[1].resolve([{ id: "current-project-volume" }]);
  await Promise.resolve();
  assert.deepEqual(JSON.parse(JSON.stringify(state.volumeList)), {
    projectId: "project-b", values: [{ id: "current-project-volume" }],
  });
  assert.equal(state.volumeListState.projectId, "project-b");
  assert.equal(state.volumeListState.status, "ready");
  cleanupSecond();
});

test("late volume-list failure from a prior project cannot overwrite current error state", async () => {
  const { runtime, requests, state } = createVolumeListEffectRuntime();
  const cleanupFirst = runtime.exports.effect();
  runtime.currentProjectId.current = "project-b";
  runtime.params = { id: "project-b" };
  cleanupFirst();
  const cleanupSecond = runtime.exports.effect();

  requests[0].reject(new Error("stale project failed"));
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(state.error, "", "the stale failure must not show on project B");
  assert.equal(state.volumeListState.projectId, "project-b", "the stale failure must not replace project B's volume-list state");
  assert.equal(state.volumeListState.status, "loading", "project B should remain loading until its own request settles");
  requests[1].resolve([{ id: "current-project-volume" }]);
  await Promise.resolve();
  assert.equal(state.error, "");
  cleanupSecond();
});

test("a failed current-project volume list is distinct from a successful empty list", async () => {
  const { runtime, requests, state } = createVolumeListEffectRuntime();
  runtime.exports.effect();
  requests[0].reject(new Error("synthetic volume-list failure"));
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(state.volumeList, null, "failed reads must not produce a successful empty volume list");
  assert.equal(state.volumeListState.projectId, "project-a");
  assert.equal(state.volumeListState.status, "failed");

  runtime.volumeListRetry += 1;
  runtime.exports.effect();
  assert.equal(requests.length, 2, "retry should issue a fresh volume-list GET");
  assert.equal(requests[1].path, "/projects/project-a/volumes");
  assert.equal(state.volumeListState.status, "loading", "retry should leave the failed state immediately");
  requests[1].resolve([{ id: "recovered-volume", volume_number: 1 }]);
  await Promise.resolve();

  assert.deepEqual(JSON.parse(JSON.stringify(state.volumeList)), {
    projectId: "project-a", values: [{ id: "recovered-volume", volume_number: 1 }],
  });
  assert.equal(state.volumeListState.status, "ready");
});

test("a successfully loaded empty volume list is marked ready", async () => {
  const { runtime, requests, state } = createVolumeListEffectRuntime();
  runtime.exports.effect();
  requests[0].resolve([]);
  await Promise.resolve();

  assert.deepEqual(JSON.parse(JSON.stringify(state.volumeList)), { projectId: "project-a", values: [] });
  assert.equal(state.volumeListState.projectId, "project-a");
  assert.equal(state.volumeListState.status, "ready");
});

test("volume-list loading, failed retry, ready cards, and successful empty UI states stay distinct", () => {
  const start = source.indexOf("{volumeListState.status ===");
  const gridIndex = source.indexOf('<div className="library-grid">', start);
  assert.ok(start >= 0 && gridIndex > start, "the volume list should be rendered through an explicit state gate");
  const stateGate = source.slice(start, gridIndex);
  assert.match(stateGate, /volumeListState\.status === "loading" \? <LoadingState \/>/,
    "loading must be distinct from both failure and a successfully empty response");
  assert.match(stateGate, /: volumeListState\.status === "failed" \? <ErrorState/,
    "failure must render an accessible error component before any volume list or empty state");
  assert.match(stateGate, /retry=\{\(\) => setVolumeListRetry\(\(value\) => value \+ 1\)\}/,
    "a failed volume-list read should expose a retry action");
  assert.match(stateGate, /: volumes\.length === 0 \? <EmptyState title="暂无可进行连续性审查的卷"/,
    "only a successfully loaded empty response should show the empty state");
  assert.match(source, /setVolumeListRetry\(\(value\) => value \+ 1\)/,
    "retry should advance the effect generation and request the current project again");
  assert.match(source.slice(gridIndex), /<div className="library-grid">\{volumes\.map\(/,
    "volume cards should render only after the loading and failed branches");
});

test("adopted chapter entries link valid chapters and preserve fingerprints with a text fallback", () => {
  const start = source.indexOf("采用章节</small>");
  const end = source.indexOf("正式世界指纹</small>", start);
  assert.ok(start >= 0 && end > start, "the adopted-chapters summary should remain a bounded snapshot field");
  const section = source.slice(start, end);
  assert.match(source, /const adoptedChapters = list\(snapshot\?\.snapshot\?\.timeline_end\?\.adopted_chapters\)/, "read adopted chapters from the continuity snapshot");
  assert.match(section, /adoptedChapters\.map\(\(item, index\)/, "render each adopted chapter entry");
  assert.match(section, /continuityEvidenceChapterHref\(params\.id, item\.chapter_number\)/, "validate the chapter number through the shared link helper");
  assert.match(section, /chapterHref \? <Link href=\{chapterHref\}>第 \{item\.chapter_number\} 章<\/Link>/, "valid chapter numbers should link to the chapter workbench");
  assert.match(section, /: `第 \$\{item\.chapter_number\} 章`/, "invalid chapter numbers should retain the text label");
  assert.match(section, /item\.content_fingerprint/, "each adopted chapter fingerprint should remain visible");
});

test("incomplete world-time entries link valid chapters and preserve scene numbers with a text fallback", () => {
  const start = source.indexOf('worldTimeCompleteness?.status === "INCOMPLETE"');
  const end = source.indexOf("<details><summary>发布场景与检查点", start);
  assert.ok(start >= 0 && end > start, "the incomplete world-time warning should remain a bounded snapshot section");
  const section = source.slice(start, end);
  assert.match(section, /worldTimeCompleteness\.missing\.map\(\(item, index\)/, "render every missing scene entry");
  assert.match(section, /const chapterHref = continuityEvidenceChapterHref\(params\.id, item\.chapter_number\)/, "resolve the missing entry chapter through the shared link helper");
  assert.match(section, /chapterHref \? <Link href=\{chapterHref\}>第 \{item\.chapter_number\} 章<\/Link>/, "valid chapter numbers should link to the chapter workbench");
  assert.match(section, /: `第 \$\{item\.chapter_number \?\? "\?"\} 章`/, "invalid chapter numbers should fall back to plain text");
  assert.match(section, /场景 \{item\.sequence \?\? "\?"\}/, "each missing entry should retain its scene sequence");
});

function createSnapshotReadHarness(initialSnapshotReadError = null, options = {}) {
  let readDeclaration;
  const visit = (node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "read") readDeclaration = node;
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  assert.ok(readDeclaration, "volume snapshot read should remain testable");
  const readCompiled = ts.transpileModule(`exports.read = ${readDeclaration.getText(sourceFile)};`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const requests = [];
  const state = {
    loadingVolumeId: null,
    snapshotReadError: initialSnapshotReadError,
    snapshot: options.snapshot ?? null,
    confirmAnswer: options.confirmAnswer ?? true,
    confirmations: [],
    errors: [],
    snapshotReadErrors: [],
    characterQuery: "old character query",
  };
  const runtime = {
    exports: {},
    params: { id: "test-project" },
    currentProjectId: { current: "test-project" },
    window: {
      confirm(message) { state.confirmations.push(message); return state.confirmAnswer; },
    },
    snapshotRequestSequence: { current: 0 },
    reviewDirty: options.reviewDirty || { current: { projectId: "test-project", dirty: options.dirty ?? false } },
    reviewSnapshotGeneration: { current: 0 },
    setLoadingVolumeId(value) { state.loadingVolumeId = value; },
    setError(value) { state.errors.push(value); },
    setSnapshotReadError(value) { state.snapshotReadError = value; state.snapshotReadErrors.push(value); },
    setSnapshotState(value) { state.snapshot = value; },
    setUnresolvedForeshadowingQuery() {}, setTimelineEventQuery() {},
    setCharacterStateQuery(value) { state.characterQuery = value; },
    api(path) {
      let resolve;
      let reject;
      const promise = new Promise((complete, fail) => { resolve = complete; reject = fail; });
      requests.push({ path, resolve, reject });
      return promise;
    },
    isCurrentSnapshotRequest: helper.isCurrentSnapshotRequest,
    ApiError: class ApiError extends Error {},
  };
  vm.runInNewContext(readCompiled, runtime);

  return { runtime, requests, state };
}

test("starting another snapshot request keeps its loading state when an older request finishes", async () => {
  const { runtime, requests, state } = createSnapshotReadHarness();
  const first = runtime.exports.read({ id: "volume-a" });
  assert.equal(state.loadingVolumeId, "volume-a", "the selected volume should enter loading state immediately");
  const second = runtime.exports.read({ id: "volume-b" });
  assert.equal(state.loadingVolumeId, "volume-b", "the latest selection should own the loading state");
  requests[0].resolve({ snapshot: {} });
  await first;
  assert.equal(state.loadingVolumeId, "volume-b", "an obsolete request must not clear a newer selection's loading state");
  requests[1].resolve({ snapshot: {} });
  await second;
  assert.equal(state.loadingVolumeId, null, "the current request should clear its loading state when it settles");
});

test("failed sealed-volume snapshot reads expose an accessible retry scoped to the current project", () => {
  const start = source.indexOf('{visibleSnapshotReadError &&');
  const end = source.indexOf('}', start);
  assert.ok(start >= 0 && end > start, "snapshot read failures should have a dedicated visible error region");
  const section = source.slice(start, source.indexOf('</div>}', start) + '</div>'.length);

  assert.match(source, /const visibleSnapshotReadError = snapshotReadError\?\.projectId === params\.id \? snapshotReadError : null/);
  assert.match(section, /role="alert"/);
  assert.match(section, /visibleSnapshotReadError\.message/);
  assert.match(section, /onClick=\{\(\) => void read\(visibleSnapshotReadError\.volume\)\}/, "retry must read the volume that failed");
  assert.match(section, /重试读取封存快照/);
});

test("retrying the same volume clears its failure and stores the returned snapshot", async () => {
  const previousFailure = { projectId: "test-project", volume: { id: "volume-a", volume_number: 1 }, message: "无法读取该卷的封存快照，请重试。" };
  const { runtime, requests, state } = createSnapshotReadHarness(previousFailure);
  const volume = previousFailure.volume;

  const first = runtime.exports.read(volume);
  assert.equal(state.snapshotReadError, null, "a new read should immediately clear the previous error");
  assert.equal(requests[0].path, "/projects/test-project/volumes/volume-a/continuity");
  requests[0].reject(new Error("synthetic unavailable"));
  await first;
  assert.equal(state.snapshotReadError.volume.id, "volume-a");

  const retry = runtime.exports.read(state.snapshotReadError.volume);
  assert.equal(state.loadingVolumeId, "volume-a");
  assert.equal(state.snapshotReadError, null, "retry should remove the failure while the same volume is loading");
  assert.equal(requests[1].path, requests[0].path, "retry should request the same sealed volume");
  requests[1].resolve({ volume: { id: "volume-a" }, snapshot: { summary: "recovered" } });
  await retry;

  assert.equal(state.loadingVolumeId, null);
  assert.equal(state.snapshotReadError, null);
  assert.equal(state.snapshot.value.snapshot.summary, "recovered");
  assert.equal(state.snapshotReadErrors.filter((value) => value === null).length, 3, "the initial read, retry start, and successful completion all clear the read error");
});

test("canceling a dirty review read preserves the snapshot and sends no request", async () => {
  const key = "review:test-project:snapshot-a:scene:scene-1";
  const draft = { status: "NEEDS_REVISION", note: "保留这条未保存备注" };
  const dirtyReviewKeys = { current: new Set() };
  const reviewDirty = { current: { projectId: "test-project", dirty: false } };
  const drafts = {};
  runReviewFunction("changeReview", { key, saved: { status: "STILL_UNKNOWN", note: "" }, patch: draft }, null, {
    dirtyReviewKeys,
    onDirtyChange(dirty) { reviewDirty.current = { projectId: "test-project", dirty }; },
    setDraftReviews(update) { Object.assign(drafts, update(drafts)); },
  });
  const currentSnapshot = { projectId: "test-project", value: { volume: { id: "volume-a" }, snapshot: { id: "snapshot-a" } } };
  const { runtime, requests, state } = createSnapshotReadHarness(null, {
    snapshot: currentSnapshot,
    confirmAnswer: false,
    reviewDirty,
  });

  await runtime.exports.read({ id: "volume-b" });

  assert.equal(state.confirmations.length, 1);
  assert.deepEqual(state.confirmations, ["审读清单有未保存的编辑。切换或重新读取快照后将放弃这些编辑，是否继续？"]);
  assert.equal(requests.length, 0);
  assert.equal(state.snapshot, currentSnapshot);
  assert.equal(runtime.snapshotRequestSequence.current, 0);
  assert.equal(runtime.reviewSnapshotGeneration.current, 0);
  assert.equal(reviewDirty.current.dirty, true);
  assert.deepEqual(JSON.parse(JSON.stringify(drafts[key])), draft);
});

test("confirming a dirty review read follows the normal snapshot request and replacement", async () => {
  const currentSnapshot = { projectId: "test-project", value: { volume: { id: "volume-a" }, snapshot: { id: "snapshot-a" } } };
  const { runtime, requests, state } = createSnapshotReadHarness(null, {
    snapshot: currentSnapshot,
    dirty: true,
    confirmAnswer: true,
  });

  const read = runtime.exports.read({ id: "volume-b" });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].path, "/projects/test-project/volumes/volume-b/continuity");
  assert.equal(state.snapshot, currentSnapshot, "the current snapshot stays visible while the next one loads");
  requests[0].resolve({ volume: { id: "volume-b" }, snapshot: { id: "snapshot-b" } });
  await read;

  assert.equal(state.snapshot.value.snapshot.id, "snapshot-b");
  assert.equal(runtime.reviewSnapshotGeneration.current, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(runtime.reviewDirty.current)), { projectId: "test-project", dirty: false });
});

test("a failed confirmed dirty read retains the snapshot and requires confirmation again", async () => {
  const currentSnapshot = { projectId: "test-project", value: { volume: { id: "volume-a" }, snapshot: { id: "snapshot-a" } } };
  const { runtime, requests, state } = createSnapshotReadHarness(null, {
    snapshot: currentSnapshot,
    dirty: true,
    confirmAnswer: true,
  });

  const read = runtime.exports.read({ id: "volume-b" });
  assert.equal(requests.length, 1);
  requests[0].reject(new Error("synthetic read failure"));
  await read;

  assert.equal(state.snapshot, currentSnapshot);
  assert.equal(runtime.reviewDirty.current.dirty, true);
  assert.equal(runtime.reviewSnapshotGeneration.current, 0);
  assert.equal(runtime.snapshotRequestSequence.current, 1);
  assert.equal(state.loadingVolumeId, null);
  assert.equal(state.snapshotReadError.message, "无法读取该卷的封存快照，请重试。");

  state.confirmAnswer = false;
  await runtime.exports.read({ id: "volume-b" });

  assert.equal(state.confirmations.length, 2);
  assert.equal(requests.length, 1, "canceling the retry confirmation must not issue another read");
  assert.equal(state.snapshot, currentSnapshot);
  assert.equal(runtime.reviewDirty.current.dirty, true);
  assert.equal(runtime.reviewSnapshotGeneration.current, 0);
});

test("review edits are frozen while another snapshot is loading", () => {
  const key = "review:project-a:snapshot-1:scene:scene-1";
  const dirtyReviewKeys = { current: new Set() };
  const changes = [];
  const drafts = { [key]: { status: "NEEDS_REVISION", note: "keep this draft" } };

  runReviewFunction("changeReview", { key, saved: { status: "STILL_UNKNOWN", note: "" }, patch: { note: "overwrite" } }, null, {
    readingSnapshot: true,
    dirtyReviewKeys,
    onDirtyChange(value) { changes.push(value); },
    setDraftReviews(update) { Object.assign(drafts, update(drafts)); },
  });

  assert.equal(dirtyReviewKeys.current.size, 0);
  assert.deepEqual(changes, []);
  assert.deepEqual(drafts[key], { status: "NEEDS_REVISION", note: "keep this draft" });
});

test("a stale snapshot failure cannot replace the newer selected volume state", async () => {
  const { runtime, requests, state } = createSnapshotReadHarness();
  const first = runtime.exports.read({ id: "volume-a", volume_number: 1 });
  const second = runtime.exports.read({ id: "volume-b", volume_number: 2 });

  requests[0].reject(new Error("stale volume failure"));
  await first;
  assert.equal(state.snapshotReadError, null, "an older failure must not show after selecting another volume");
  assert.equal(state.loadingVolumeId, "volume-b", "the stale finally handler must not clear the current volume's loading state");

  requests[1].reject(new Error("current volume failure"));
  await second;
  assert.equal(state.snapshotReadError.volume.id, "volume-b", "the current request should own the visible retry target");
  assert.equal(state.loadingVolumeId, null);
});

test("only the selected snapshot card is disabled and marked busy while it loads", () => {
  assert.match(source, /const \[loadingVolumeId, setLoadingVolumeId\] = useState<string \| null>\(null\)/);
  assert.match(source, /const loading = loadingVolumeId === volume\.id; return <button type="button" className="world-card" key=\{volume\.id\} onClick=\{\(\) => void read\(volume\)\} disabled=\{loading\} aria-busy=\{loading\}/);
  assert.match(source, /loading \? "正在读取封存快照…" : volume\.status === "SEALED"/);
  assert.doesNotMatch(source, /disabled=\{Boolean\(loadingVolumeId\)\}/, "loading one snapshot should not lock every other volume card");
});

test("an empty unresolved-foreshadowing query keeps every record", () => {
  const records = [
    { title: "旧警报", foreshadow_ref: "alarm-origin", evidence_status: "OPEN", chapter_number: 2 },
    { title: "潮汐回声", foreshadow_ref: "tide-echo", evidence_status: "MISSING", chapter_number: 7 },
  ];
  assert.deepEqual(helper.filterUnresolvedForeshadowings(records, ""), records);
  assert.deepEqual(helper.filterUnresolvedForeshadowings(records, "   "), records);
});

test("unresolved-foreshadowing filtering matches case-insensitive Latin and Chinese keywords", () => {
  const records = [
    { title: "旧警报", foreshadow_ref: "Alarm-Origin", evidence_status: "OPEN", chapter_number: 2 },
    { title: "潮汐回声", foreshadow_ref: "tide-echo", evidence_status: "MISSING", chapter_number: 7 },
  ];
  assert.deepEqual(helper.filterUnresolvedForeshadowings(records, "alarm"), [records[0]]);
  assert.deepEqual(helper.filterUnresolvedForeshadowings(records, "潮汐"), [records[1]]);
});

test("unresolved-foreshadowing filtering searches evidence excerpts in Chinese and case-insensitive English", () => {
  const records = [
    { title: "第一条记录", foreshadow_ref: "record-one", evidence_status: "OPEN", chapter_number: 2, evidence: { excerpt: "门后传来潮汐回声。" } },
    { title: "第二条记录", foreshadow_ref: "record-two", evidence_status: "OPEN", chapter_number: 3, evidence: { excerpt: "The archive sealed itself before dawn." } },
  ];

  assert.deepEqual(helper.filterUnresolvedForeshadowings(records, "潮汐回声"), [records[0]]);
  assert.deepEqual(helper.filterUnresolvedForeshadowings(records, "ARCHIVE"), [records[1]]);
});

test("unresolved-foreshadowing filtering searches reference, evidence status, and chapter number", () => {
  const records = [
    { title: "旧警报", foreshadow_ref: "alarm-origin", evidence_status: "OPEN", chapter_number: 2 },
    { title: "潮汐回声", foreshadow_ref: "tide-echo", evidence_status: "MISSING", chapter_number: 7 },
  ];
  assert.deepEqual(helper.filterUnresolvedForeshadowings(records, "tide-echo"), [records[1]]);
  assert.deepEqual(helper.filterUnresolvedForeshadowings(records, "missing"), [records[1]]);
  assert.deepEqual(helper.filterUnresolvedForeshadowings(records, "7"), [records[1]]);
});

test("the unresolved-foreshadowing filter resets when another volume snapshot is selected", () => {
  const readStart = source.indexOf("async function read(volume: Volume) {");
  const readEnd = source.indexOf("\n  async function downloadNarrativeLedger", readStart);
  assert.ok(readStart >= 0 && readEnd > readStart, "volume snapshot selection should stay a bounded operation");
  const read = source.slice(readStart, readEnd);
  assert.match(read, /setUnresolvedForeshadowingQuery\(\"\"\)/, "selecting a volume must clear the previous local filter");
});

test("a non-matching unresolved-foreshadowing query can be cleared without changing timeline search", () => {
  assert.match(source, /没有匹配的未解决伏笔|未找到匹配的未解决伏笔/);
  assert.match(source, /unresolvedForeshadowingQuery\.trim\(\) && unresolvedForeshadowings\.length > 0 \? <div className="stack">[\s\S]*?setUnresolvedForeshadowingQuery\(""\)/);
  assert.match(source, /<p className="muted" role="status">暂无未解决伏笔。<\/p>/);
});

test("timeline events link to their direct chapter or fall back through the published scene map", () => {
  const chaptersByScene = new Map([["scene-1", 4], ["scene-2", 9]]);
  assert.equal(helper.timelineEventChapterNumber({ chapter_number: 2, scene_id: "scene-1" }, chaptersByScene), 2);
  assert.equal(helper.timelineEventChapterNumber({ scene_id: "scene-1" }, chaptersByScene), 4);
  assert.equal(helper.timelineEventChapterNumber({ chapter_number: 0, scene_id: "scene-2" }, chaptersByScene), 9);
  assert.equal(helper.timelineEventChapterNumber({ scene_id: "missing" }, chaptersByScene), null);
  assert.match(source, /const chapterNumber = timelineEventChapterNumber\(item, [A-Za-z]+\)/);
  assert.match(source, /continuityEvidenceChapterHref\(params\.id, chapterNumber\)/);
});

test("relationship-change evidence links valid chapter numbers and keeps a plain-text fallback", () => {
  const start = source.indexOf("<details><summary>关系变化（");
  const end = source.indexOf("</details>", start);
  assert.ok(start >= 0 && end > start, "relationship-change evidence should remain a bounded snapshot section");
  const section = source.slice(start, end);
  assert.match(section, /const chapterHref = continuityEvidenceChapterHref\(params\.id, item\.chapter_number\)/);
  assert.match(section, /chapterHref \? <Link href=\{chapterHref\}>第 \{item\.chapter_number\} 章<\/Link> : `第 \$\{item\.chapter_number\} 章`/);
});

test("character known-fact evidence links to its source chapter and retains proposition text without a link", () => {
  const start = source.indexOf("已知事实 {knownFacts.length ? knownFacts.map");
  const end = source.indexOf("</article>", start);
  assert.ok(start >= 0 && end > start, "sealed character knowledge should remain in the character-state evidence row");
  const factRows = source.slice(start, end);
  assert.match(factRows, /timelineEventChapterNumber\(fact, chapterBySceneId\)/, "fact chapter should resolve directly or through its scene");
  assert.match(factRows, /continuityEvidenceChapterHref\(params\.id, chapterNumber\)/, "only a valid source chapter should produce a deep link");
  assert.match(factRows, /chapterHref \? <> · <Link href=\{chapterHref\}>第 \{chapterNumber\} 章<\/Link><\/>/, "a resolvable fact should link to its chapter");
  assert.match(factRows, /\{fact\.proposition\}/, "the known-fact proposition should remain visible when no chapter link is available");
});

test("an empty character-state query preserves all snapshot entries and their original objects", () => {
  const entries = [["character-a", { name: "林澄" }], ["character-b", { name: "周远" }]];
  assert.equal(helper.filterContinuityCharacterStates(entries, ""), entries);
  assert.equal(helper.filterContinuityCharacterStates(entries, "  \t"), entries);
  assert.deepEqual(Array.from(helper.filterContinuityCharacterStates([], "林")), []);
});

test("character-state filtering finds Chinese names and trimmed case-insensitive name or ID fragments", () => {
  const entries = [["character-lin", { name: "林澄" }], ["Character-Aster", { name: "Aster Chen" }]];
  assert.deepEqual(helper.filterContinuityCharacterStates(entries, "林"), [entries[0]]);
  assert.deepEqual(helper.filterContinuityCharacterStates(entries, "  ASTER CH  "), [entries[1]]);
  assert.deepEqual(helper.filterContinuityCharacterStates(entries, " character-AST "), [entries[1]]);
});

test("matching a sealed known-fact proposition keeps the character's complete original state", () => {
  const entries = [
    ["character-lin", {
      name: "林澄", current_state: { location: "档案室" }, physical_state: { status: "疲惫" },
      emotional_state: { mood: "警觉" }, relationships: { colleague: "周远" },
      known_facts_at_seal: [{ proposition: "警报记录出现时间矛盾。", chapter_number: 3 }, { proposition: "The archive door is locked." }],
    }],
    ["character-zhou", { name: "周远", known_facts_at_seal: [{ proposition: "风暴将至。" }] }],
  ];
  for (const query of ["时间矛盾", "  ARCHIVE DOOR  "]) {
    const result = helper.filterContinuityCharacterStates(entries, query);
    assert.equal(result.length, 1);
    assert.equal(result[0], entries[0], "a fact match must return the original complete character entry");
    assert.equal(result[0][1].known_facts_at_seal.length, 2, "search must preserve other known facts in the matched state");
  }
});

test("character-state filtering tolerates missing or malformed known-fact lists", () => {
  const entries = [
    ["missing-facts", { name: "林澄" }],
    ["null-facts", { name: "周远", known_facts_at_seal: null }],
    ["malformed-facts", { name: "乔安", known_facts_at_seal: "archive" }],
  ];
  assert.deepEqual(Array.from(helper.filterContinuityCharacterStates(entries, "archive")), []);
  assert.deepEqual(helper.filterContinuityCharacterStates(entries, "周远"), [entries[1]]);
});

test("character-state searching leaves snapshot values intact when no entry matches", () => {
  const entries = [["character-lin", { name: "林澄", known_facts_at_seal: [{ proposition: "风暴将至。" }] }]];
  const before = JSON.stringify(entries);
  assert.deepEqual(Array.from(helper.filterContinuityCharacterStates(entries, "未匹配信息")), []);
  assert.equal(JSON.stringify(entries), before);
  assert.equal(helper.filterContinuityCharacterStates(entries, "")[0], entries[0]);
});

test("character-state results expose a labeled search, match count, and a clear action for empty matches", () => {
  const start = source.indexOf("<details><summary>人物状态（");
  const end = source.indexOf("<details><summary>关系变化（", start);
  assert.ok(start >= 0 && end > start, "character-state search should remain scoped to its snapshot section");
  const section = source.slice(start, end);
  assert.match(section, /<input type="search" value=\{characterStateQuery\}/);
  assert.match(section, /onChange=\{\(event\) => setCharacterStateQuery\(event\.target\.value\)\}/);
  assert.match(section, /aria-label="筛选人物状态"/);
  assert.match(section, /role="status" aria-live="polite">匹配 \{visibleCharacterStates\.length\} \/ \{characterStates\.length\}/);
  assert.match(section, /visibleCharacterStates\.map\(\(\[id, item\]\)/);
  assert.match(section, /没有匹配的人物状态。/);
  assert.match(section, /onClick=\{\(\) => setCharacterStateQuery\(""\)\}>清除筛选/);
  assert.match(section, /暂无人物状态。/);
});

test("reading another snapshot clears the character-state search before its request completes", async () => {
  const { runtime, requests, state } = createSnapshotReadHarness();
  const pending = runtime.exports.read({ id: "volume-b", volume_number: 2 });
  assert.equal(state.characterQuery, "");
  assert.equal(requests.length, 1);
  assert.equal(state.snapshot, null);
  requests[0].resolve({ snapshot: { id: "snapshot-b", character_states: {} } });
  await pending;
});

test("an empty timeline-event query keeps every event", () => {
  const events = [
    { event_type: "SCENE_COMMITTED", scene_id: "scene-1" },
    { event_type: "RETCON_APPLIED", scene_id: "scene-2" },
  ];
  const sceneChapters = new Map([["scene-1", 3], ["scene-2", 8]]);
  assert.deepEqual(helper.filterTimelineEvents(events, "", sceneChapters), events);
  assert.deepEqual(helper.filterTimelineEvents(events, "  \t", sceneChapters), events);
});

test("timeline-event filtering searches event type, time, target, path, and Chinese state values", () => {
  const events = [
    {
      event_type: "SCENE_COMMITTED", source_type: "PERFORMANCE", source_id: "performance-1",
      scene_id: "scene-1", world_time: "2042-08-17T09:30:00Z", target_type: "CHARACTER", target_id: "lin-yi",
      path: "physical_state.status", before_value: { status: "在岗" }, after_value: { status: "已撤离" },
    },
    {
      event_type: "RETCON_APPLIED", source_type: "RETCON", source_id: "retcon-2",
      chapter_number: 8, scene_id: "scene-2", world_time: "2042-08-19T12:00:00Z", target_type: "LOCATION", target_id: "floodgate",
      path: "profile.integrity", before_value: { integrity: "完整" }, after_value: { integrity: "破损" },
    },
  ];
  const sceneChapters = new Map([["scene-1", 3], ["scene-2", 8]]);
  for (const query of ["scene_committed", "2042-08-17", "CHARACTER", "lin-yi", "physical_state.status", "已撤离"]) {
    assert.deepEqual(helper.filterTimelineEvents(events, query, sceneChapters), [events[0]], `query ${query} should find the first event`);
  }
});

test("timeline-event filtering finds a chapter supplied by the published scene map", () => {
  const events = [{ event_type: "STATE_CHANGED", scene_id: "scene-1" }, { event_type: "STATE_CHANGED", scene_id: "scene-2" }];
  const sceneChapters = new Map([["scene-1", 3], ["scene-2", 8]]);
  assert.deepEqual(helper.filterTimelineEvents(events, "3", sceneChapters), [events[0]]);
});

test("a non-matching timeline-event query can be cleared without changing foreshadowing search", () => {
  assert.match(source, /没有匹配的时间线事件。/);
  assert.match(source, /timelineEventQuery\.trim\(\) && timelineEvents\.length > 0 \? <div className="stack">[\s\S]*?setTimelineEventQuery\(""\)/);
  assert.match(source, /<p className="muted" role="status">暂无时间线事件。<\/p>/);
});

test("selecting another volume clears the timeline-event filter", () => {
  const readStart = source.indexOf("async function read(volume: Volume) {");
  const readEnd = source.indexOf("\n  async function downloadNarrativeLedger", readStart);
  assert.ok(readStart >= 0 && readEnd > readStart, "volume snapshot selection should stay a bounded operation");
  assert.match(source.slice(readStart, readEnd), /setTimelineEventQuery\(""\)/);
});

test("timeline-event results expose the filtered-to-total match count", () => {
  assert.match(source, /时间线事件（\{timelineEvents\.length\}）/);
  assert.match(source, /匹配 \{visibleTimelineEvents\.length\} \/ \{timelineEvents\.length\} 条/);
  assert.match(source, /filterTimelineEvents\(timelineEvents, timelineEventQuery, chapterBySceneId\)/);
});

test("scene focus loads active timeline events with bounded states, retry, and a return link", () => {
  assert.match(source, /api\(`\/projects\/\$\{params\.id\}\/timeline\?active_only=true`, \{ signal: controller\.signal \}\)/);
  assert.match(source, /continuityTimelineEventsForScene\(value, requestedSceneId\)/);
  for (const status of ["loading", "failed", "empty", "ready"]) {
    assert.match(source, new RegExp(`visibleSceneFocus\\.status === "${status}"`));
  }
  assert.match(source, /setSceneFocusRetry\(\(value\) => value \+ 1\)/);
  assert.match(source, /href=\{`\/projects\/\$\{params\.id\}\/continuity`\}>返回连续性总览/);
});

test("scene focus aborts obsolete reads and never renders another project or scene's result", () => {
  assert.match(source, /const currentSceneFocusKey = continuitySceneFocusKey\(params\.id, requestedSceneId, sceneFocusRetry\)/);
  assert.match(source, /const visibleSceneFocus = sceneFocus\.key === currentSceneFocusKey/);
  assert.match(source, /const requestId = \+\+sceneFocusRequestSequence\.current/);
  assert.match(source, /controller\.signal\.aborted \|\| requestId !== sceneFocusRequestSequence\.current/);
  assert.match(source, /controller\.abort\(\)/);
  assert.match(source, /sceneFocusRequestSequence\.current === requestId\) sceneFocusRequestSequence\.current \+= 1/);
  assert.match(source, /\}, \[params\.id, requestedSceneId, sceneFocusRetry\]\)/);

  const sceneHelpers = {};
  const compiled = ts.transpileModule(`${sceneLinkSource}\nexports.continuitySceneFocusKey = continuitySceneFocusKey;`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  vm.runInNewContext(compiled, { exports: sceneHelpers });
  const prior = sceneHelpers.continuitySceneFocusKey("project-a", "scene-1", 0);
  assert.notEqual(prior, sceneHelpers.continuitySceneFocusKey("project-b", "scene-1", 0));
  assert.notEqual(prior, sceneHelpers.continuitySceneFocusKey("project-a", "scene-2", 0));
  assert.notEqual(prior, sceneHelpers.continuitySceneFocusKey("project-a", "scene-1", 1));
});

test("optional scene focus reads only matching active timeline events with cancellation and generic recovery", () => {
  assert.match(source, /searchParams\?: \{ scene_id\?: string \| string\[\] \}/, "the scene query should remain optional");
  assert.match(source, /const requestedSceneId = continuitySceneIdFromSearchParam\(searchParams\?\.scene_id\)/);
  assert.match(source, /if \(!requestedSceneId\) \{\s*setSceneFocus\(\{ key, events: \[\], status: "idle" \}\);\s*return;/, "no valid query should skip the timeline request");
  assert.match(source, /const controller = new AbortController\(\)/);
  assert.match(source, /api\(`\/projects\/\$\{params\.id\}\/timeline\?active_only=true`, \{ signal: controller\.signal \}\)/, "a valid scene query should read the active timeline with an abort signal");
  assert.match(source, /continuityTimelineEventsForScene\(value, requestedSceneId\)/, "the page should filter by exact scene id through the safe projection helper");
  assert.match(source, /\.catch\(\(\) => \{\s*if \(!controller\.signal\.aborted && requestId === sceneFocusRequestSequence\.current\) setSceneFocus\(\{ key, events: \[\], status: "failed" \}\);\s*\}\)/, "failed reads should show generic failure state and ignore aborted or stale requests");

  const start = source.indexOf("{sceneQueryProvided && <SectionCard title=\"场景事件定位\"");
  const end = source.indexOf("</SectionCard>}", start);
  assert.ok(start >= 0 && end > start, "scene focus should remain a bounded page section");
  const section = source.slice(start, end);
  assert.match(section, /读取该场景的时间线事件失败/);
  assert.match(section, /onClick=\{\(\) => setSceneFocusRetry\(\(value\) => value \+ 1\)\}/, "failure should offer a retry");
  assert.match(section, /item\.eventType/);
  assert.match(section, /item\.sequence/);
  assert.match(section, /item\.ordinal/);
  assert.match(section, /item\.worldTime/);
  assert.doesNotMatch(section, /item\.(scene_id|source_id|target_id|path|before_value|after_value|event_fingerprint|structured_payload)/, "the focused view should render only projected fields");
});

function activeWorldTimeEffectSource() {
  let effect;
  const visit = (node) => {
    if (ts.isCallExpression(node) && node.expression.getText(sourceFile) === "useEffect"
      && ts.isArrowFunction(node.arguments[0])
      && node.arguments[1]?.getText(sourceFile) === "[params.id, activeWorldTimeRetry]") {
      effect = node.arguments[0];
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  assert.ok(effect, "the project-scoped world-time summary effect should remain testable");
  return effect.getText(sourceFile);
}

function createActiveWorldTimeRuntime(projectId = "project-a") {
  const requests = [];
  const states = [];
  const compiledEffect = ts.transpileModule(`exports.effect = ${activeWorldTimeEffectSource()};`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const runtime = {
    exports: {},
    params: { id: projectId },
    currentProjectId: { current: projectId },
    activeWorldTimeRetry: 0,
    activeWorldTimeRequestSequence: { current: 0 },
    setActiveWorldTimeState(value) { states.push(value); },
    summarizeActiveTimelineWorldTime(events) {
      return { status: events.length ? "COMPLETE" : "UNVERIFIABLE", event_count: events.length };
    },
    AbortController,
    api(path, options) {
      const request = deferred();
      requests.push({ path, signal: options.signal, ...request });
      return request.promise;
    },
  };
  vm.runInNewContext(compiledEffect, runtime);
  return { runtime, requests, states, effect: runtime.exports.effect };
}

async function flushActiveWorldTimeEffect() {
  await new Promise((resolve) => setImmediate(resolve));
}

test("project timeline coverage loads with a project-scoped request and shows loading state", () => {
  const { requests, states, effect } = createActiveWorldTimeRuntime();
  const cleanup = effect();

  assert.deepEqual(requests.map(({ path }) => path), ["/projects/project-a/timeline?active_only=true"]);
  assert.equal(states.at(-1).status, "loading");
  assert.equal(states.at(-1).projectId, "project-a");
  assert.equal(requests[0].signal.aborted, false);
  cleanup();
  assert.equal(requests[0].signal.aborted, true);
});

test("a failed project timeline request exposes failed state and retry starts a fresh request", async () => {
  const { runtime, requests, states, effect } = createActiveWorldTimeRuntime();
  let cleanup = effect();
  requests[0].reject(new Error("timeline unavailable"));
  await flushActiveWorldTimeEffect();
  assert.equal(states.at(-1).status, "failed");

  cleanup();
  runtime.activeWorldTimeRetry = 1;
  cleanup = effect();
  assert.equal(states.at(-1).status, "loading");
  assert.equal(requests.length, 2);
  requests[1].resolve([]);
  await flushActiveWorldTimeEffect();
  assert.equal(states.at(-1).status, "ready");
  assert.equal(states.at(-1).summary.status, "UNVERIFIABLE");
  cleanup();
});

test("changing projects aborts and discards the previous project timeline response", async () => {
  const { runtime, requests, states, effect } = createActiveWorldTimeRuntime();
  const cleanupFirst = effect();
  runtime.params.id = "project-b";
  runtime.currentProjectId.current = "project-b";
  cleanupFirst();
  const cleanupSecond = effect();

  assert.equal(requests[0].signal.aborted, true);
  requests[0].resolve([{ active: true, event_type: "SCENE_OCCURRED" }]);
  await flushActiveWorldTimeEffect();
  assert.equal(states.at(-1).projectId, "project-b");
  assert.equal(states.at(-1).status, "loading", "the stale result must not replace the current loading state");

  requests[1].resolve([{ active: true, event_type: "SCENE_OCCURRED" }]);
  await flushActiveWorldTimeEffect();
  assert.equal(states.at(-1).projectId, "project-b");
  assert.equal(states.at(-1).status, "ready");
  cleanupSecond();
});

test("project coverage UI displays non-verifiable, complete, incomplete, and retry states safely", () => {
  assert.match(source, /<SectionCard title="项目时间线世界时间覆盖"/);
  for (const status of ["loading", "failed", "ready"]) {
    assert.ok(source.includes(`activeWorldTime.status === "${status}"`));
  }
  for (const summaryStatus of ["UNVERIFIABLE", "COMPLETE", "INCOMPLETE"]) {
    assert.ok(source.includes(`activeWorldTime.summary?.status === "${summaryStatus}"`));
  }
  assert.match(source, /setActiveWorldTimeRetry\(\(value\) => value \+ 1\)/, "failed reads should expose a retry action");
  assert.match(source, /activeWorldTime\.summary\.missing_events\.map\(\(event, index\)/);
  assert.match(source, /场景 \{event\.scene_id \|\| "未知"\} · 序号 \{event\.sequence \?\? "未知"\}\.\{event\.ordinal \?\? "未知"\}/);
  assert.match(source, /未设有效世界时间/);
  assert.doesNotMatch(source.slice(source.indexOf('title="项目时间线世界时间覆盖"'), source.indexOf("</SectionCard>", source.indexOf('title="项目时间线世界时间覆盖"'))), /event\.(world_time|before_value|after_value|structured_payload)/, "missing-time rows must not infer time or display state/prose payloads");
});

function missingWorldTimeRowsSource() {
  const start = source.indexOf('activeWorldTime.summary?.status === "INCOMPLETE"');
  const end = source.indexOf("\n    </SectionCard>", start);
  assert.ok(start >= 0 && end > start, "missing world-time rows should remain in the coverage summary");
  return source.slice(start, end);
}

test("missing world-time events link valid scene ids to the in-page scene focus", () => {
  const section = missingWorldTimeRowsSource();
  const href = sceneLinks.continuitySceneHref("tidal-echo", " scene:1 ");

  assert.equal(href, "/projects/tidal-echo/continuity?scene_id=scene%3A1");
  assert.match(section, /const sceneHref = continuitySceneHref\(params\.id, event\.scene_id\)/);
  assert.match(section, /sceneHref \? <> · <Link href=\{sceneHref\}>定位场景事件<\/Link><\/> : null/);
});

test("invalid scene ids preserve the missing-time details without an unusable link", () => {
  const section = missingWorldTimeRowsSource();

  assert.equal(sceneLinks.continuitySceneHref("tidal-echo", "bad scene id"), null);
  assert.equal(sceneLinks.continuitySceneHref("tidal-echo", undefined), null);
  assert.match(section, /场景 \{event\.scene_id \|\| "未知"\} · 序号 \{event\.sequence \?\? "未知"\}\.\{event\.ordinal \?\? "未知"\}/);
  assert.match(section, /sceneHref \? <> · <Link href=\{sceneHref\}>定位场景事件<\/Link><\/> : null/);
});

function namedFunctionSource(name) {
  let declaration;
  const findDeclaration = (node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) declaration = node;
    ts.forEachChild(node, findDeclaration);
  };
  findDeclaration(sourceFile);
  if (declaration) return declaration.getText(sourceFile);
  let initializer;
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) initializer = node.initializer;
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  assert.ok(initializer, `${name} should remain available for race regression tests`);
  return initializer.getText(sourceFile);
}

function exportEffectSource() {
  let effect;
  const visit = (node) => {
    if (ts.isCallExpression(node) && node.expression.getText(sourceFile) === "useEffect"
      && ts.isArrowFunction(node.arguments[0])
      && node.arguments[1]?.getText(sourceFile) === "[params.id]"
      && node.arguments[0].getText(sourceFile).includes("exportRequestSequence.current += 1")) {
      effect = node.arguments[0];
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  assert.ok(effect, "project changes should invalidate in-flight exports");
  return effect.getText(sourceFile);
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
  return { promise, resolve, reject };
}

function createExportRuntime(name) {
  const functionCode = ts.transpileModule(`exports.run = ${namedFunctionSource(name)};`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const effectSource = exportEffectSource();
  const effectCode = ts.transpileModule(`exports.run = ${effectSource};`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const requests = [];
  const state = { exporting: [], errors: [], messages: [], downloads: [] };
  const runtime = {
    exports: {},
    params: { id: "project-a" },
    currentProjectId: { current: "project-a" },
    volumeListRequestSequence: { current: 0 },
    exportRequestSequence: { current: 0 },
    safeContinuityProjectId: helper.safeContinuityProjectId,
    Date: class { toISOString() { return "2026-12-11T12:00:00.000Z"; } },
    setExporting(value) { state.exporting.push(value); },
    setError(value) { state.errors.push({ projectId: runtime.currentProjectId.current, value }); },
    setMessage(value) { state.messages.push({ projectId: runtime.currentProjectId.current, value }); },
    setVolumeList() {}, setSnapshotState() {}, setUnresolvedForeshadowingQuery() {},
    setTimelineEventQuery() {}, setLoadingVolumeId() {},
    api(path) {
      const request = deferred();
      requests.push({ path, ...request });
      return request.promise;
    },
    ApiError: class ApiError extends Error {},
    buildContinuityLedgerExport(projectId, events, entries) { return { projectId, events, entries }; },
    narrativeLedgerExportMarkdown(data) { state.markdownData = data; return `ledger-markdown:${data.projectId}:${data.events.length}:${data.entries.length}`; },
    buildStoryBibleExport(projectId, characters, worldEntities, canonFacts, storyThreads) {
      return { projectId, characters, worldEntities, canonFacts, storyThreads };
    },
    Blob: class FakeBlob {
      constructor(parts, options) { this.parts = parts; this.type = options.type; state.lastBlob = this; }
    },
    URL: {
      createObjectURL(blob) { const url = `blob:export-${state.downloads.length + 1}`; state.createdUrls = [...(state.createdUrls || []), { blob, url }]; return url; },
      revokeObjectURL(url) { state.revokedUrls = [...(state.revokedUrls || []), url]; },
    },
    document: {
      createElement(name) {
        assert.equal(name, "a");
        return {
          set href(value) { this._href = value; },
          set download(value) { this._download = value; },
          click() { state.downloads.push({ href: this._href, filename: this._download }); },
          remove() {},
        };
      },
      body: { appendChild() {} },
    },
    window: { setTimeout(callback) { callback(); } },
  };
  const exportFunction = {};
  vm.runInNewContext(functionCode, { ...runtime, exports: exportFunction });
  const effectFunction = {};
  vm.runInNewContext(effectCode, { ...runtime, exports: effectFunction });
  return { runtime, export: exportFunction.run, switchProjectEffect: effectFunction.run, requests, state };
}

function createReviewDocumentExportRuntime({ storageValue, clickError = null } = {}) {
  const functionCode = ts.transpileModule(`exports.run = ${namedFunctionSource("downloadContinuityReviewDocument")};`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const state = { exporting: [], errors: [], messages: [], downloads: [], removedAnchors: 0, revokedUrls: [] };
  const runtime = {
    exports: {},
    params: { id: "project-a" },
    currentProjectId: { current: "project-a" },
    exportRequestSequence: { current: 0 },
    draftReviews: {
      "review:project-a:snapshot-1:scene:scene-1": {
        status: "NEEDS_REVISION",
        note: "尚未保存的草稿，不应进入导出文件",
      },
    },
    safeContinuityProjectId: helper.safeContinuityProjectId,
    readContinuityReviewDocument,
    serializeContinuityReviewDocument: (...args) => reviewWorklist.serializeContinuityReviewDocument(...args),
    Date: class { toISOString() { return "2026-12-11T12:00:00.000Z"; } },
    setExporting(value) { state.exporting.push(value); },
    setError(value) { state.errors.push(value); },
    setMessage(value) { state.messages.push(value); },
    Blob: class FakeBlob {
      constructor(parts, options) { this.parts = parts; this.type = options.type; state.blobs = [...(state.blobs || []), this]; }
    },
    URL: {
      createObjectURL(blob) { state.createdBlob = blob; return "blob:review-export"; },
      revokeObjectURL(url) { state.revokedUrls.push(url); },
    },
    window: {
      localStorage: { getItem() { return storageValue ?? null; } },
      document: {
        createElement(name) {
          assert.equal(name, "a");
          return {
            set href(value) { this._href = value; },
            set download(value) { this._download = value; },
            click() {
              if (clickError) throw clickError;
              state.downloads.push({ href: this._href, filename: this._download });
            },
            remove() { state.removedAnchors += 1; },
          };
        },
        body: { appendChild() {} },
      },
      setTimeout(callback) { callback(); },
    },
  };
  const exports = {};
  vm.runInNewContext(functionCode, runtime);
  return { runtime, run: runtime.exports.run || exports.run, state };
}

function requestsFor(requests, projectId, exportName) {
  const exportPaths = exportName === "downloadNarrativeLedger"
    ? ["/timeline?active_only=false", "/foreshadowings"]
    : ["/characters", "/world-entities", "/canon", "/story-threads"];
  return requests.filter((request) => request.path.startsWith(`/projects/${projectId}/`)
    && exportPaths.some((suffix) => request.path.endsWith(suffix)));
}

function resolveExportRequests(requests, projectId, exportName) {
  const matches = requestsFor(requests, projectId, exportName);
  assert.ok(matches.length > 0, `${exportName} should issue requests for ${projectId}`);
  for (const request of matches) request.resolve([]);
}

test("narrative ledger Markdown download reuses the two current project reads and the same safe export data", async () => {
  const harness = createExportRuntime("downloadNarrativeLedger");
  const exportPromise = harness.export("md");
  const matches = requestsFor(harness.requests, "project-a", "downloadNarrativeLedger");

  assert.deepEqual(matches.map((request) => request.path), [
    "/projects/project-a/timeline?active_only=false",
    "/projects/project-a/foreshadowings",
  ]);
  for (const request of matches) request.resolve([]);
  await exportPromise;

  assert.equal(harness.state.downloads.length, 1);
  assert.equal(harness.state.downloads[0].filename, "narrative-ledger-project-a-2026-12-11.md");
  assert.equal(harness.state.createdUrls[0].blob.type, "text/markdown;charset=utf-8");
  assert.equal(harness.state.createdUrls[0].blob.parts[0], "ledger-markdown:project-a:0:0");
  assert.deepEqual(harness.state.markdownData, {
    projectId: "project-a",
    events: [],
    entries: [],
  });
  assert.deepEqual(harness.state.exporting, [true, false]);
  assert.match(harness.state.messages.at(-1).value, /Markdown/);
});

async function flushExportHandlers() {
  await new Promise((resolve) => setImmediate(resolve));
}

for (const exportName of ["downloadNarrativeLedger", "downloadStoryBible"]) {
  test(`${exportName} includes a sanitized project id in same-day export filenames without changing the JSON payload`, async () => {
    const harness = createExportRuntime(exportName);
    const firstExport = harness.export();
    resolveExportRequests(harness.requests, "project-a", exportName);
    await firstExport;

    harness.runtime.params.id = "book/a";
    harness.runtime.currentProjectId.current = "book/a";
    harness.switchProjectEffect();
    const secondExport = harness.export();
    resolveExportRequests(harness.requests, "book/a", exportName);
    await secondExport;

    const prefix = exportName === "downloadNarrativeLedger" ? "narrative-ledger" : "story-bible";
    assert.deepEqual(harness.state.downloads.map(({ filename }) => filename), [
      `${prefix}-project-a-2026-12-11.json`,
      `${prefix}-book-a-2026-12-11.json`,
    ]);
    assert.notEqual(harness.state.downloads[0].filename, harness.state.downloads[1].filename,
      "same-day exports for different projects should remain distinguishable");
    assert.ok(harness.state.createdUrls.every(({ blob }) => blob.type === "application/json;charset=utf-8"),
      "the default format should remain the existing JSON export");

    const firstPayload = JSON.parse(harness.state.createdUrls[0].blob.parts[0]);
    const secondPayload = JSON.parse(harness.state.createdUrls[1].blob.parts[0]);
    assert.equal(firstPayload.projectId, "project-a");
    assert.equal(secondPayload.projectId, "book/a", "filename sanitization must not alter the exported project id");
    if (exportName === "downloadNarrativeLedger") {
      assert.deepEqual(firstPayload.events, []);
      assert.deepEqual(firstPayload.entries, []);
      assert.deepEqual(secondPayload.events, []);
      assert.deepEqual(secondPayload.entries, []);
    } else {
      for (const payload of [firstPayload, secondPayload]) {
        assert.deepEqual(payload.characters, []);
        assert.deepEqual(payload.worldEntities, []);
        assert.deepEqual(payload.canonFacts, []);
        assert.deepEqual(payload.storyThreads, []);
      }
    }
  });

  test(`${exportName} drops late success from the previous project while the current export can finish`, async () => {
    const harness = createExportRuntime(exportName);
    const oldExport = harness.export();
    harness.runtime.params.id = "project-b";
    harness.runtime.currentProjectId.current = "project-b";
    harness.switchProjectEffect();
    const currentExport = harness.export();

    resolveExportRequests(harness.requests, "project-a", exportName);
    await oldExport;
    assert.deepEqual(harness.state.downloads, [], "stale success must not create a download");
    assert.deepEqual(harness.state.messages.filter((item) => item.value), [], "stale success must not show A's success message");
    assert.deepEqual(harness.state.errors.filter((item) => item.value), [], "stale success must not show A's error");
    assert.deepEqual(harness.state.exporting, [true, false, true], "stale finally must leave B's export busy");

    resolveExportRequests(harness.requests, "project-b", exportName);
    await currentExport;
    assert.equal(harness.state.downloads.length, 1, "only B's current export should download");
    assert.deepEqual(harness.state.exporting, [true, false, true, false]);
    assert.deepEqual(harness.state.messages.filter((item) => item.value).map((item) => item.projectId), ["project-b"]);
    assert.deepEqual(harness.state.errors.filter((item) => item.value), []);
  });

  test(`${exportName} drops late failure from the previous project without clearing the current export`, async () => {
    const harness = createExportRuntime(exportName);
    const oldExport = harness.export();
    harness.runtime.params.id = "project-b";
    harness.runtime.currentProjectId.current = "project-b";
    harness.switchProjectEffect();
    const currentExport = harness.export();

    const staleRequest = requestsFor(harness.requests, "project-a", exportName)[0];
    staleRequest.reject(new Error("stale project A export failure"));
    await oldExport;
    assert.deepEqual(harness.state.downloads, [], "stale failure must not create a download");
    assert.deepEqual(harness.state.messages.filter((item) => item.value), [], "stale failure must not show A's message");
    assert.deepEqual(harness.state.errors.filter((item) => item.value), [], "stale failure must not show A's error on B");
    assert.deepEqual(harness.state.exporting, [true, false, true], "stale finally must leave B's export busy");

    resolveExportRequests(harness.requests, "project-b", exportName);
    await currentExport;
    assert.equal(harness.state.downloads.length, 1, "B's current export should still complete");
    assert.deepEqual(harness.state.exporting, [true, false, true, false]);
    assert.deepEqual(harness.state.messages.filter((item) => item.value).map((item) => item.projectId), ["project-b"]);
    assert.deepEqual(harness.state.errors.filter((item) => item.value), []);
  });
}

function createSnapshotDownloadHarness(snapshotValue) {
  const functionCode = ts.transpileModule(`exports.run = (snapshot) => { ${namedFunctionSource("downloadSnapshot")} return downloadSnapshot(); };`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const state = { downloads: [], blobs: [], revokedUrls: [], errors: [] };
  const runtime = {
    exports: {},
    setError(value) { state.errors.push(value); },
    JSON,
    Date,
    Number,
    Blob: class FakeBlob {
      constructor(parts, options) {
        this.parts = parts;
        this.type = options.type;
        state.blobs.push(this);
      }
    },
    URL: {
      createObjectURL() { return "blob:continuity-snapshot"; },
      revokeObjectURL(url) { state.revokedUrls.push(url); },
    },
    document: {
      createElement(tagName) {
        assert.equal(tagName, "a");
        return {
          set href(value) { this._href = value; },
          set download(value) { this._filename = value; },
          click() { state.downloads.push({ href: this._href, filename: this._filename }); },
          remove() {},
        };
      },
      body: { appendChild() {} },
    },
    window: { setTimeout(callback) { callback(); } },
  };
  vm.runInNewContext(functionCode, runtime);
  return { run: () => runtime.exports.run(snapshotValue), state };
}

function continuitySnapshotTitleExpression() {
  let titleExpression;
  const visit = (node) => {
    if (ts.isJsxElement(node) && node.openingElement.tagName.getText(sourceFile) === "SectionCard"
      && node.getText(sourceFile).includes("下载当前连续性快照 JSON")) {
      const title = node.openingElement.attributes.properties.find((item) =>
        ts.isJsxAttribute(item) && item.name.getText(sourceFile) === "title");
      if (title?.initializer && ts.isJsxExpression(title.initializer)) titleExpression = title.initializer.expression;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  assert.ok(titleExpression, "the selected snapshot card should expose a testable title expression");
  return titleExpression.getText(sourceFile);
}

function evaluateContinuitySnapshotTitle(snapshotValue) {
  const compiledTitle = ts.transpileModule(`exports.title = (snapshot) => ${continuitySnapshotTitleExpression()};`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const runtime = { exports: {}, Number };
  vm.runInNewContext(compiledTitle, runtime);
  return runtime.exports.title(snapshotValue);
}

test("sealed snapshot title and download filename identify a valid snapshot version", () => {
  const snapshot = {
    volume: { volume_number: 3, title: "第三卷" },
    snapshot: { id: "snapshot-3-v7", snapshot_version: 7, summary: "封存摘要" },
  };
  const harness = createSnapshotDownloadHarness(snapshot);
  harness.run();

  assert.match(evaluateContinuitySnapshotTitle(snapshot), /第三卷.*7|7.*第三卷/,
    "the snapshot card title should expose the valid snapshot version");
  assert.equal(harness.state.downloads.length, 1);
  assert.equal(harness.state.downloads[0].filename, "volume-3-continuity-snapshot-v7.json",
    "the filename should keep the established volume prefix and append its sealed snapshot version");
});

test("missing or invalid snapshot versions retain the legacy volume filename", () => {
  const invalidVersions = [undefined, null, "7", 1.5, 0, -1, Number.MAX_SAFE_INTEGER + 1];
  for (const snapshotVersion of invalidVersions) {
    const snapshot = {
      volume: { volume_number: 3, title: "第三卷" },
      snapshot: { id: "snapshot-3", summary: "封存摘要", ...(snapshotVersion === undefined ? {} : { snapshot_version: snapshotVersion }) },
    };
    const harness = createSnapshotDownloadHarness(snapshot);
    harness.run();

    assert.equal(harness.state.downloads.length, 1, `invalid version ${String(snapshotVersion)} should still allow downloading the valid snapshot`);
    assert.equal(harness.state.downloads[0].filename, "volume-3-continuity-snapshot.json",
      `invalid version ${String(snapshotVersion)} should keep the legacy filename`);
    assert.equal(evaluateContinuitySnapshotTitle(snapshot), "第三卷",
      `invalid version ${String(snapshotVersion)} should keep the legacy title`);
  }
});

test("snapshot version boundaries accept one and the maximum safe integer", () => {
  for (const snapshotVersion of [1, Number.MAX_SAFE_INTEGER]) {
    const snapshot = {
      volume: { volume_number: 3, title: "第三卷" },
      snapshot: { id: "snapshot-boundary", snapshot_version: snapshotVersion },
    };
    const harness = createSnapshotDownloadHarness(snapshot);
    harness.run();

    assert.match(harness.state.downloads[0].filename, new RegExp(`v${snapshotVersion}\\.json$`));
    assert.ok(String(evaluateContinuitySnapshotTitle(snapshot)).includes(String(snapshotVersion)),
      `valid boundary version ${snapshotVersion} should appear in the title`);
  }
});

test("snapshot download preserves the existing JSON object and serialization", () => {
  const snapshot = {
    volume: { volume_number: 8, title: "第八卷" },
    snapshot: {
      id: "snapshot-8-v12",
      snapshot_version: 12,
      summary: "封存摘要",
      timeline_end: { world_time: "风暴前夜", adopted_chapters: [{ chapter_number: 42 }] },
    },
  };
  const harness = createSnapshotDownloadHarness(snapshot);
  harness.run();

  assert.equal(harness.state.blobs.length, 1);
  assert.equal(harness.state.blobs[0].type, "application/json;charset=utf-8");
  assert.equal(harness.state.blobs[0].parts[0], JSON.stringify(snapshot, null, 2),
    "adding a filename version marker must not alter exported snapshot JSON");
  assert.deepEqual(harness.state.revokedUrls, ["blob:continuity-snapshot"]);
});

test("a missing or invalid snapshot object does not trigger a download", () => {
  for (const snapshot of [null, undefined, {}, { volume: { volume_number: 3 }, snapshot: null }]) {
    const harness = createSnapshotDownloadHarness(snapshot);
    harness.run();
    assert.equal(harness.state.downloads.length, 0, "an absent snapshot must not create an empty download");
    assert.equal(harness.state.blobs.length, 0, "an absent snapshot must not allocate a blob");
  }
});

test("snapshot version metadata without a snapshot id cannot trigger a download", () => {
  const harness = createSnapshotDownloadHarness({
    volume: { volume_number: 3, title: "第三卷" },
    snapshot: { snapshot_version: 7 },
  });
  harness.run();

  assert.equal(harness.state.downloads.length, 0, "a version marker without a snapshot id is not a valid snapshot");
  assert.equal(harness.state.blobs.length, 0, "invalid snapshot metadata must not allocate a blob");
  assert.deepEqual(harness.state.errors, [], "invalid snapshot metadata should not produce misleading download feedback");
});

test("the saved review worklist is rendered only for incomplete snapshot coverage", () => {
  const worklistSection = namedFunctionSource("ContinuityReviewWorklist");
  assert.match(source, /buildContinuityReviewWorklist\(params\.id, continuitySnapshot\?\.id, publishedScenes, worldTimeCompleteness\)/);
  assert.match(source, /worldTimeCompleteness\?\.status === "INCOMPLETE" && <ContinuityReviewWorklist(?=[^>]*key=\{`\$\{params\.id\}:\$\{reviewSnapshotGeneration\.current\}`\})(?=[^>]*projectId=\{params\.id\})(?=[^>]*items=\{reviewWorklist\})(?=[^>]*readingSnapshot=\{loadingVolumeId !== null\})(?=[^>]*onDirtyChange=)[^>]*>/);
  assert.match(worklistSection, /continuityEvidenceChapterHref\(projectId, item\.chapterNumber\)/,
    "worklist rows should reuse the existing safe chapter-link helper");
  assert.match(worklistSection, /chapterHref \? <> · <Link href=\{chapterHref\}>打开对应章节<\/Link><\/> : " · 缺少章节定位"/);
  assert.match(worklistSection, /aria-label="世界时间审读清单"/);
  assert.match(worklistSection, /<option value="STILL_UNKNOWN">[\s\S]*?<option value="VERIFIED">[\s\S]*?<option value="NEEDS_REVISION">/);
  assert.match(worklistSection, /审读备注/);
  assert.match(worklistSection, /disabled=\{readingSnapshot \|\| !review\.document \|\| review\.failed\}/);
  assert.match(worklistSection, /if \(readingSnapshot\) return;/);
  assert.match(worklistSection, /data-no-page-draft/,
    "local review notes should not be captured by the generic page draft mechanism");
});

test("review document export downloads only saved records and cleans up its download resources", () => {
  const storageValue = JSON.stringify({
    schema_version: 1,
    project_id: "project-a",
    items: {
      "review:project-a:snapshot-1:scene:scene-1": {
        status: "VERIFIED",
        note: "已保存审读备注",
      },
    },
  });
  const harness = createReviewDocumentExportRuntime({ storageValue });
  harness.run();

  assert.equal(harness.state.downloads.length, 1);
  assert.equal(harness.state.downloads[0].filename, "continuity-review-project-a-2026-12-11.json");
  assert.equal(harness.state.createdBlob.type, "application/json;charset=utf-8");
  const exported = JSON.parse(harness.state.createdBlob.parts[0]);
  assert.deepEqual(JSON.parse(JSON.stringify(exported)), {
    schema_version: 1,
    project_id: "project-a",
    items: {
      "review:project-a:snapshot-1:scene:scene-1": {
        status: "VERIFIED",
        note: "已保存审读备注",
      },
    },
  });
  assert.doesNotMatch(harness.state.createdBlob.parts[0], /尚未保存的草稿/);
  assert.deepEqual(harness.state.messages, ["", "本机连续性审读记录 JSON 已下载。仅包含当前项目已保存的状态与备注，不包含未保存编辑。"]);
  assert.deepEqual(harness.state.exporting, [true, false]);
  assert.equal(harness.state.removedAnchors, 1);
  assert.deepEqual(harness.state.revokedUrls, ["blob:review-export"]);
});

test("review document export reports a fixed error and still cleans up after a failed download", () => {
  const harness = createReviewDocumentExportRuntime({
    storageValue: JSON.stringify({ schema_version: 1, project_id: "project-a", items: {} }),
    clickError: new Error("private path and note must not be exposed"),
  });
  harness.run();

  assert.deepEqual(harness.state.errors, ["", "无法导出本机连续性审读记录；未生成下载文件。"]);
  assert.deepEqual(harness.state.messages, [""]);
  assert.equal(harness.state.downloads.length, 0);
  assert.equal(harness.state.removedAnchors, 1);
  assert.deepEqual(harness.state.revokedUrls, ["blob:review-export"]);
  assert.deepEqual(harness.state.exporting, [true, false]);
});

test("review rows use the existing chapter workbench route for valid chapter numbers", () => {
  const linkSource = fs.readFileSync(path.join(__dirname, "../../../continuity-evidence-links.ts"), "utf8");
  const compiledLinks = ts.transpileModule(linkSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const links = {};
  vm.runInNewContext(compiledLinks, { exports: links });

  assert.equal(links.continuityEvidenceChapterHref("project-a", 4), "/projects/project-a/chapters?chapter_number=4");
  assert.equal(links.continuityEvidenceChapterHref("project-a", 0), null);
});

function isolatedReviewFunctionSource(name) {
  const declaration = namedFunctionSource(name);
  if (name === "loadReviews") {
    return `exports.run = () => { ${declaration} return loadReviews(); };`;
  }
  if (name === "changeReview") {
    return `exports.run = (context) => {
      const { key, saved, patch } = context;
      ${declaration}
      return changeReview(key, saved, patch);
    };`;
  }
  return `exports.run = (context) => {
    const { projectId, review, item, key, entry } = context;
    ${declaration}
    return saveReview(item, key, entry);
  };`;
}

function runReviewFunction(name, context = {}, storage, overrides = {}) {
  const functionCode = ts.transpileModule(isolatedReviewFunctionSource(name), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const runtime = {
    exports: {},
    projectId: context.projectId || "project-a",
    window: { localStorage: storage },
    readContinuityReviewDocument,
    saveContinuityReviewItem,
    readingSnapshot: false,
    dirtyReviewKeys: { current: new Set() },
    onDirtyChange() {},
    setStoredReview: overrides.setStoredReview || (() => {}),
    setDraftReviews: overrides.setDraftReviews || (() => {}),
    setSaveFeedback: overrides.setSaveFeedback || (() => {}),
    ...overrides,
  };
  vm.runInNewContext(functionCode, runtime);
  return runtime.exports.run(context);
}

const compiledReviewWorklist = ts.transpileModule(reviewWorklistSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const reviewWorklist = {};
vm.runInNewContext(compiledReviewWorklist, { exports: reviewWorklist });
const readContinuityReviewDocument = (...args) => reviewWorklist.readContinuityReviewDocument(...args);
const saveContinuityReviewItem = (...args) => reviewWorklist.saveContinuityReviewItem(...args);

test("failed review saves preserve the draft and retry the same project-local entry", () => {
  const state = {
    drafts: { "review:project-a:snapshot-1:scene:scene-1": { status: "NEEDS_REVISION", note: "检查后修订" } },
    stored: null,
    feedback: null,
  };
  let failWrites = true;
  const values = new Map();
  const storage = {
    getItem(key) { return values.has(key) ? values.get(key) : null; },
    setItem(key, value) {
      if (failWrites) throw new Error("synthetic storage denial");
      values.set(key, value);
    },
  };
  const key = "review:project-a:snapshot-1:scene:scene-1";
  const context = {
    projectId: "project-a",
    review: { document: { schema_version: 1, project_id: "project-a", items: {} }, failed: false },
    item: { id: key, chapterNumber: 4, sceneId: "scene-1", sequence: 9, timeStatus: "MISSING_OR_INVALID" },
    key,
    entry: state.drafts[key],
  };
  const setters = {
    setStoredReview(value) { state.stored = value; },
    setDraftReviews(update) { state.drafts = update(state.drafts); },
    setSaveFeedback(value) { state.feedback = value; },
  };

  runReviewFunction("saveReview", context, storage, setters);
  assert.deepEqual(state.drafts[key], { status: "NEEDS_REVISION", note: "检查后修订" });
  assert.deepEqual(JSON.parse(JSON.stringify(state.feedback)), { key, failed: true });

  failWrites = false;
  runReviewFunction("saveReview", context, storage, setters);
  assert.equal(state.drafts[key], undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(state.feedback)), { key, failed: false });
  assert.deepEqual(JSON.parse(values.get("nwe-continuity-review:v1:project-a")).items[key], context.entry);
});

test("editing marks reviews dirty and only a successful save clears the discard guard", async () => {
  const key = "review:project-a:snapshot-1:scene:scene-1";
  const dirtyReviewKeys = { current: new Set() };
  const reviewDirty = { current: { projectId: "test-project", dirty: false } };
  const dirtyChanges = [];
  const drafts = {};
  const entry = { status: "NEEDS_REVISION", note: "补充核对" };
  const item = { id: key, chapterNumber: 4, sceneId: "scene-1", sequence: 9, timeStatus: "MISSING_OR_INVALID" };

  runReviewFunction("changeReview", { key, saved: { status: "STILL_UNKNOWN", note: "" }, patch: entry }, null, {
    dirtyReviewKeys,
    onDirtyChange(dirty) {
      dirtyChanges.push(dirty);
      reviewDirty.current = { projectId: "test-project", dirty };
    },
    setDraftReviews(update) { Object.assign(drafts, update(drafts)); },
  });
  assert.equal(dirtyReviewKeys.current.has(key), true);
  assert.equal(reviewDirty.current.dirty, true);

  let failWrites = true;
  const values = new Map();
  const storage = {
    getItem(storageKey) { return values.get(storageKey) ?? null; },
    setItem(storageKey, value) {
      if (failWrites) throw new Error("synthetic storage denial");
      values.set(storageKey, value);
    },
  };
  const context = {
    projectId: "project-a",
    review: { document: { schema_version: 1, project_id: "project-a", items: {} }, failed: false },
    item,
    key,
    entry,
  };
  const saveOverrides = {
    dirtyReviewKeys,
    onDirtyChange(dirty) {
      dirtyChanges.push(dirty);
      reviewDirty.current = { projectId: "test-project", dirty };
    },
    setDraftReviews(update) { Object.assign(drafts, update(drafts)); },
  };

  runReviewFunction("saveReview", context, storage, saveOverrides);
  assert.equal(dirtyReviewKeys.current.has(key), true, "a failed write must remain protected from discard");
  assert.equal(reviewDirty.current.dirty, true);
  failWrites = false;
  runReviewFunction("saveReview", context, storage, saveOverrides);
  assert.equal(dirtyReviewKeys.current.has(key), false);
  assert.deepEqual(dirtyChanges, [true, false]);

  const readHarness = createSnapshotReadHarness(null, { reviewDirty, snapshot: { volume: { id: "volume-a" } } });
  const read = readHarness.runtime.exports.read({ id: "volume-b" });
  assert.equal(readHarness.state.confirmations.length, 0, "saved review edits must not prompt before reading another volume");
  assert.equal(readHarness.requests.length, 1);
  readHarness.requests[0].resolve({ volume: { id: "volume-b" }, snapshot: { id: "snapshot-b" } });
  await read;
});

test("failed review reads expose retry without discarding draft edits", () => {
  const state = { stored: null, drafts: { draft: { status: "VERIFIED", note: "仍保留" } } };
  let failReads = true;
  const storage = {
    getItem() {
      if (failReads) throw new Error("synthetic storage denial");
      return null;
    },
  };
  runReviewFunction("loadReviews", {}, storage, { setStoredReview(value) { state.stored = value; } });

  assert.deepEqual(JSON.parse(JSON.stringify(state.stored)), { projectId: "project-a", document: null, failed: true });
  assert.deepEqual(state.drafts.draft, { status: "VERIFIED", note: "仍保留" });

  failReads = false;
  runReviewFunction("loadReviews", {}, storage, { setStoredReview(value) { state.stored = value; } });
  assert.equal(state.stored.failed, false);
  assert.equal(state.stored.document.project_id, "project-a");
  assert.deepEqual(state.drafts.draft, { status: "VERIFIED", note: "仍保留" });
  assert.match(source, /重试读取本机记录/);
});
