const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "page.tsx"), "utf8");
const errorStateSource = fs.readFileSync(path.join(__dirname, "../../../../components/ui/primitives.tsx"), "utf8");
const sourceFile = ts.createSourceFile("page.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const declarations = sourceFile.statements.filter((statement) => ts.isFunctionDeclaration(statement) && ["safeSafetyProjectId", "visibleSnapshots", "snapshotTypeLabel", "isCurrentSafetyRequest"].includes(statement.name?.text));
assert.equal(declarations.length, 4, "project filename safety, snapshot visibility, type labels, and request ownership helpers should stay testable");
const compiled = ts.transpileModule(declarations.map((declaration) => `export ${declaration.getText(sourceFile)}`).join("\n"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(compiled, { exports: helper });

function findVariableInitializer(name) {
  let initializer;
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) {
      initializer = node.initializer;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  assert.ok(initializer, `${name} should remain directly testable`);
  return initializer;
}

const filteredSnapshotsInitializer = findVariableInitializer("filteredSnapshots");
const filteredSnapshotsCompiled = ts.transpileModule(
  `exports.filter = (snapshots, snapshotFilter, snapshotTypeFilter = "all") => (${filteredSnapshotsInitializer.getText(sourceFile)});`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;
const filteredSnapshotsHelper = {};
vm.runInNewContext(filteredSnapshotsCompiled, { exports: filteredSnapshotsHelper, Array });

const emptySnapshotMessageInitializer = findVariableInitializer("emptySnapshotMessage");
const emptySnapshotMessageCompiled = ts.transpileModule(
  `exports.message = (snapshotFilter, snapshotTypeFilter) => (${emptySnapshotMessageInitializer.getText(sourceFile)});`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;
const emptySnapshotMessageHelper = {};
vm.runInNewContext(emptySnapshotMessageCompiled, { exports: emptySnapshotMessageHelper, snapshotTypeLabel: helper.snapshotTypeLabel });

const pageComponent = sourceFile.statements.find((statement) =>
  ts.isFunctionDeclaration(statement) && statement.name?.text === "SafetyPage");
assert.ok(pageComponent, "safety actions should stay testable through the real page handlers");

let errorStateNode;
const findErrorState = (node) => {
  if ((ts.isJsxSelfClosingElement(node) || ts.isJsxElement(node))
    && node.tagName?.getText(sourceFile) === "ErrorState") {
    errorStateNode = ts.isJsxSelfClosingElement(node) ? node : node.openingElement;
    return;
  }
  ts.forEachChild(node, findErrorState);
};
findErrorState(pageComponent);
assert.ok(errorStateNode, "the safety page should keep its ErrorState retry control");
const errorStateAttributes = errorStateNode.attributes.properties;
const errorStateAttribute = (name) => errorStateAttributes.find((attribute) =>
  ts.isJsxAttribute(attribute) && attribute.name.getText(sourceFile) === name,
);
const retryExpression = errorStateAttribute("retry")?.initializer?.expression;
const retryLabelExpression = errorStateAttribute("retryLabel")?.initializer?.expression;
assert.ok(retryExpression, "the retry callback should remain directly testable");
assert.ok(retryLabelExpression, "the retry label should match its operation");
const retryHelperSource = ts.transpileModule(`
  exports.createRetry = (errorRetryAction, download, load) => (${retryExpression.getText(sourceFile)});
  exports.retryLabel = (errorRetryAction) => (${retryLabelExpression.getText(sourceFile)});
`, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
const retryHelper = {};
vm.runInNewContext(retryHelperSource, { exports: retryHelper });

function componentInitializer(name) {
  let initializer;
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) {
      initializer = node.initializer;
    }
    ts.forEachChild(node, visit);
  };
  visit(pageComponent);
  assert.ok(initializer, `${name} should remain an inspectable safety action`);
  return initializer.getText(sourceFile);
}

const actionCode = ts.transpileModule([
  `const beginAction = ${componentInitializer("beginAction")};`,
  `const releaseAction = ${componentInitializer("releaseAction")};`,
  `const download = ${componentInitializer("download")};`,
  `const checkpoint = ${componentInitializer("checkpoint")};`,
  `const importBackup = ${componentInitializer("importBackup")};`,
  "exports.actions = { download, checkpoint, importBackup };",
].join("\n"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
const loadCode = ts.transpileModule(`exports.load = ${componentInitializer("load")};`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function createActionHarness(projectId = "project-a", includePageLoad = false) {
  const state = { projectId, actionId: 0, lock: null, errorRetryAction: "load", snapshotFilter: "all", snapshotTypeFilter: "all", snapshotsExpanded: false, requests: [], fetches: [], textReads: 0, confirmations: 0, downloads: 0, anchorDownloads: [], objectUrls: [], revoked: [], busy: [], active: [], errors: [], messages: [], loads: 0, location: { href: "" } };
  const actionLock = { current: null };
  const actionSequence = { current: 0 };
  const currentProjectId = { current: projectId };
  const params = { id: projectId };
  const exports = {};
  const load = async () => { state.loads += 1; };
  const runtime = {
    exports,
    params,
    actionLock,
    actionSequence,
    currentProjectId,
    requestSequence: { current: 0 },
    isCurrentSafetyRequest: helper.isCurrentSafetyRequest,
    safeSafetyProjectId: helper.safeSafetyProjectId,
    setBusy(value) { state.busy.push(value); },
    setActiveAction(value) { state.active.push(value); },
    setError(value) { state.errors.push(value); },
    setMessage(value) { state.messages.push(value); },
    setErrorRetryAction(value) { state.errorRetryAction = value; },
    setStatus() {},
    setSnapshots() {},
    setSnapshotsExpanded(value) { state.snapshotsExpanded = value; },
    setSnapshotFilter(value) { state.snapshotFilter = value; },
    setSnapshotTypeFilter(value) { state.snapshotTypeFilter = value; },
    setLoadedProjectId() {},
    load,
    api(path, options) {
      const request = deferred();
      state.requests.push({ path, options, ...request });
      return request.promise;
    },
    apiUrl: "http://local.test/api",
    ApiError: class ApiError extends Error {},
    fetch(url) {
      const request = deferred();
      state.fetches.push({ url, ...request });
      return request.promise;
    },
    URL: {
      createObjectURL(blob) { state.objectUrls.push(blob); return "blob:backup"; },
      revokeObjectURL(url) { state.revoked.push(url); },
    },
    document: {
      body: { appendChild() {} },
      createElement() {
        const anchor = { href: "", download: "", click() { state.downloads += 1; }, remove() {} };
        state.anchorDownloads.push(anchor);
        return anchor;
      },
    },
    window: {
      confirm() { state.confirmations += 1; return true; },
      setTimeout(callback) { callback(); },
      location: state.location,
    },
    Date,
    JSON,
  };
  if (includePageLoad) {
    vm.runInNewContext(loadCode, runtime);
    runtime.load = exports.load;
  }
  vm.runInNewContext(actionCode, runtime);
  return {
    state,
    params,
    actionLock,
    actionSequence,
    currentProjectId,
    load: runtime.load,
    ...exports.actions,
  };
}

test("safety errors route retry to loading or download with an accurate label", () => {
  const calls = [];
  const download = () => calls.push("download");
  const load = () => calls.push("load");

  retryHelper.createRetry("load", download, load)();
  assert.equal(retryHelper.retryLabel("load"), "重新加载");
  retryHelper.createRetry("download", download, load)();
  assert.equal(retryHelper.retryLabel("download"), "重新下载");
  assert.deepEqual(calls, ["load", "download"]);
  assert.match(errorStateSource, /retryLabel = "重新加载"/);
  assert.match(errorStateSource, /\{retryLabel\}<\/button>/);
});

test("a failed backup download retry starts another export GET", async () => {
  const harness = createActionHarness();
  const failedDownload = harness.download();
  assert.equal(harness.state.fetches.length, 1);
  harness.state.fetches[0].reject(new Error("temporary export failure"));
  await failedDownload;

  assert.equal(harness.state.errorRetryAction, "download");
  const retry = retryHelper.createRetry(harness.state.errorRetryAction, harness.download, harness.load);
  assert.equal(retryHelper.retryLabel(harness.state.errorRetryAction), "重新下载");
  retry();
  assert.equal(harness.state.fetches.length, 2, "the retry control should repeat the backup GET");
  harness.state.fetches[1].resolve({ ok: true, async blob() { return "backup"; } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(harness.state.downloads, 1);
});

test("a later safety read failure replaces the retry route from an earlier download failure", async () => {
  const harness = createActionHarness("project-a", true);
  const pendingLoad = harness.load();
  const pendingDownload = harness.download();
  harness.state.fetches[0].reject(new Error("synthetic export failure"));
  await pendingDownload;
  assert.equal(harness.state.errorRetryAction, "download");

  harness.state.requests[0].reject(new Error("synthetic status read failure"));
  harness.state.requests[1].resolve([]);
  await pendingLoad;

  assert.equal(harness.state.errors.at(-1), "无法读取作品安全状态");
  assert.equal(harness.state.errorRetryAction, "load", "the displayed read error must offer a status reload");
  retryHelper.createRetry(harness.state.errorRetryAction, harness.download, harness.load)();
  assert.equal(harness.state.fetches.length, 1, "retrying the read failure must not start another export");
  assert.equal(harness.state.requests.length, 4, "retrying reads both the safety status and snapshots");
  harness.state.requests[2].resolve({ safe: true, snapshot_count: 0, current_checkpoint: false, message: "synthetic status" });
  harness.state.requests[3].resolve([]);
  await new Promise((resolve) => setImmediate(resolve));
});

test("checkpoint POST failures retry by refreshing status without creating another snapshot", async () => {
  const harness = createActionHarness();
  const failedCheckpoint = harness.checkpoint();
  assert.equal(harness.state.requests.length, 1);
  harness.state.requests[0].reject(new Error("response lost after submit"));
  await failedCheckpoint;

  assert.match(harness.state.errors.at(-1), /刷新快照确认请求是否已完成，避免重复记录恢复点/);
  assert.equal(harness.state.errorRetryAction, "load");
  retryHelper.createRetry(harness.state.errorRetryAction, harness.download, harness.load)();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(harness.state.loads, 1);
  assert.equal(harness.state.requests.length, 1, "retrying must not send a duplicate checkpoint POST");
});

test("import POST failures retry by reloading and advise checking for a created copy", async () => {
  const harness = createActionHarness();
  const file = { text: () => Promise.resolve(JSON.stringify({ project_name: "synthetic backup" })) };
  const failedImport = harness.importBackup({ target: { files: [file], value: "backup.json" } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(harness.state.requests.length, 1);
  harness.state.requests[0].reject(new Error("response lost after import"));
  await failedImport;

  assert.match(harness.state.errors.at(-1), /检查小说库是否已出现恢复副本，确认后再决定是否重新导入/);
  assert.equal(harness.state.errorRetryAction, "load");
  retryHelper.createRetry(harness.state.errorRetryAction, harness.download, harness.load)();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(harness.state.loads, 1);
  assert.equal(harness.state.requests.length, 1, "retrying must not send a duplicate import POST");
});

test("recovery point list shows eight by default and expands without reordering", () => {
  const snapshots = Array.from({ length: 9 }, (_, index) => ({ id: String(index + 1) }));
  assert.deepEqual(Array.from(helper.visibleSnapshots([], false)), []);
  assert.deepEqual(Array.from(helper.visibleSnapshots(snapshots.slice(0, 8), false)), snapshots.slice(0, 8));
  assert.deepEqual(Array.from(helper.visibleSnapshots(snapshots, false)), snapshots.slice(0, 8));
  assert.deepEqual(Array.from(helper.visibleSnapshots(snapshots, true)), snapshots);
});

test("expand control appears only beyond eight and exposes its state to assistive technology", () => {
  assert.match(source, /filteredSnapshots\.length > 8 && <button type="button" className="secondary" aria-expanded=\{snapshotsExpanded\} aria-controls="recovery-snapshot-list"/);
  assert.match(source, /onClick=\{\(\) => setSnapshotsExpanded\(\(expanded\) => !expanded\)\}/);
  assert.match(source, /visibleSnapshots\(filteredSnapshots, snapshotsExpanded\)/);
});

test("snapshot type labels distinguish author and system snapshots and fail safely for new types", () => {
  const expected = {
    BASELINE: "作品恢复点",
    PRE_REVISION: "修订前状态",
    POST_REVISION: "修订后状态",
    ROLLBACK_POINT: "回滚点",
    PRE_REPLAY_COMMIT: "历史重演采用前",
    POST_REPLAY_COMMIT: "历史重演采用后",
    PRE_SCENE_COMMIT: "场景提交前",
    POST_SCENE_COMMIT: "场景提交后",
    PRE_SCENE_STATE: "场景状态变更前",
    POST_SCENE_STATE: "场景状态变更后",
  };

  for (const [type, label] of Object.entries(expected)) {
    assert.equal(helper.snapshotTypeLabel(type), label, `${type} should have a stable author-facing label`);
  }
  assert.equal(helper.snapshotTypeLabel("FUTURE_SNAPSHOT"), "历史状态");
  assert.equal(helper.snapshotTypeLabel(""), "历史状态");
});

test("snapshot section uses an accurate scope and keeps the author baseline action", () => {
  assert.match(source, /<SectionCard title="状态快照" description="快照记录不同操作前后的作品状态；可在这里记录作者恢复点并查看历史快照。">/);
  assert.match(source, /<strong>\{status\?\.snapshot_count \?\? "—"\}<\/strong><span> 个快照<\/span>/);
  assert.match(source, /当前恢复点：\{status\?\.current_checkpoint === true \? "已有" : status\?\.current_checkpoint === false \? "尚无" : "状态未知"\}/);
  assert.match(source, /snapshotTypeLabel\(snapshot\.snapshot_type\)/);
  assert.match(source, /body: JSON\.stringify\(\{ snapshot_type: "BASELINE" \}\)/);
  assert.match(source, /当前作品状态已记为恢复点/);
});

test("current recovery point distinguishes present, absent, and unreadable status", () => {
  let checkpointLabelExpression;
  const visit = (node) => {
    if (ts.isJsxExpression(node) && node.expression && ts.isConditionalExpression(node.expression)
      && node.expression.getText(sourceFile).includes("status?.current_checkpoint === true")
      && node.expression.getText(sourceFile).includes("status?.current_checkpoint === false")) {
      checkpointLabelExpression = node.expression;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  assert.ok(checkpointLabelExpression, "the recovery-point display should remain a directly testable conditional");
  const compiledLabel = ts.transpileModule(
    `exports.label = (status) => (${checkpointLabelExpression.getText(sourceFile)});`,
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
  ).outputText;
  const label = {};
  vm.runInNewContext(compiledLabel, { exports: label });

  assert.equal(label.label({ current_checkpoint: true }), "已有");
  assert.equal(label.label({ current_checkpoint: false }), "尚无");
  for (const status of [null, undefined, {}, { current_checkpoint: null }]) {
    assert.equal(label.label(status), "状态未知", "unreadable or absent checkpoint status must not be reported as missing");
  }
});

test("late safety status requests and actions cannot publish across a project switch or over a newer request", () => {
  assert.equal(helper.isCurrentSafetyRequest(1, 2, "project-a", "project-a"), false, "a superseded refresh must not overwrite a newer one");
  assert.equal(helper.isCurrentSafetyRequest(2, 2, "project-a", "project-b"), false, "an old project response must not update the new project");
  assert.equal(helper.isCurrentSafetyRequest(2, 2, "project-b", "project-b"), true);
  assert.match(source, /return\s*\(\)\s*=>\s*\{\s*requestSequence\.current\s*\+=\s*1;\s*actionSequence\.current \+= 1;[\s\S]*?if \(actionLock\.current\?\.projectId === params\.id\) actionLock\.current = null;\s*\};/);
  assert.match(source, /if\s*\(!isCurrentSafetyRequest\(requestId, requestSequence\.current, projectId, currentProjectId\.current\)\)\s*return;/g);
  assert.match(source, /loadedProjectId\s*!==\s*params\.id/);
  assert.match(source, /setStatus\(null\); setSnapshots\(\[\]\); setSnapshotsExpanded\(false\); setSnapshotFilter\("all"\); setLoadedProjectId\(null\)/);
  assert.match(source, /const requestSequence = useRef\(0\); const actionSequence = useRef\(0\);/);
  assert.match(source, /actionSequence\.current \+= 1;\s*if \(actionLock\.current\?\.projectId !== params\.id\) actionLock\.current = null;\s*setBusy\(false\);/);
  assert.match(source, /setActiveAction\(null\);\s*setStatus\(null\)/, "project changes must clear the previous operation label");
  assert.equal((source.match(/const lock = beginAction\(projectId\);/g) || []).length, 3, "each safety action should acquire the shared lock");
  assert.equal((source.match(/const actionId = lock\.actionId;/g) || []).length, 3, "each safety action should use its lock-owned request id");
  assert.match(source, /if \(isCurrentAction\(\)\) setMessage\("备份已下载到本机/);
  assert.match(source, /if \(!isCurrentAction\(\)\)\s*return;\s*setMessage\("当前作品状态已记为恢复点/);
  assert.match(source, /if \(!isCurrentAction\(\)\)\s*return;\s*setMessage\("恢复副本已创建/);
  assert.match(source, /if \(isCurrentAction\(\)\) \{ setError\(`\$\{reason instanceof ApiError \? reason\.message : "导入失败/);
  assert.match(source, /finally \{\s*const current = isCurrentAction\(\); releaseAction\(lock\);\s*if \(current\) \{ setBusy\(false\); setActiveAction\(null\); \}[^}]*\}/g);
});

test("backup, checkpoint, and import buttons show operation-specific pending labels and stay disabled", () => {
  const controls = [
    { idle: "下载备份", pending: "正在导出…", action: "download" },
    { idle: "记录当前状态", pending: "正在记录…", action: "checkpoint" },
    { idle: "选择备份文件", pending: "正在导入…", action: "import" },
  ];

  for (const control of controls) {
    const button = source.match(new RegExp(`<button[^>]*disabled=\\{busy\\}[^>]*>[\\s\\S]*?activeAction === "${control.action}" \\? "${control.pending}" : "${control.idle}"[\\s\\S]*?<\\/button>`));
    assert.ok(button, `${control.idle} must switch to its pending label and remain disabled while busy`);
  }
});

test("backup download keeps its object URL alive until after the browser handles the click", () => {
  const downloadStart = source.indexOf("const download = async");
  const checkpointStart = source.indexOf("const checkpoint = async", downloadStart);
  assert.ok(downloadStart >= 0 && checkpointStart > downloadStart, "the download handler should remain identifiable");
  const downloadHandler = source.slice(downloadStart, checkpointStart);
  const steps = [
    downloadHandler.indexOf("URL.createObjectURL(blob)"),
    downloadHandler.indexOf("anchor.href = url"),
    downloadHandler.indexOf("anchor.download = `小说备份-"),
    downloadHandler.indexOf("document.body.appendChild(anchor)"),
    downloadHandler.indexOf("anchor.click()"),
    downloadHandler.indexOf("anchor.remove()"),
    downloadHandler.indexOf("window.setTimeout(() => URL.revokeObjectURL(url), 1000)"),
  ];

  assert.ok(steps.every((step) => step >= 0), "download should attach, click, remove, then defer object URL cleanup");
  assert.ok(steps.every((step, index) => index === 0 || steps[index - 1] < step), "download steps should happen in browser-safe order");
  assert.doesNotMatch(downloadHandler, /URL\.revokeObjectURL\(url\)\s*;/, "the object URL must not be revoked synchronously");
});

test("backup filename sanitizes the project id and uses a safe fallback", () => {
  assert.equal(helper.safeSafetyProjectId("--project/章-1__--"), "project--1__");
  assert.equal(helper.safeSafetyProjectId(" !!! "), "project");
});

test("backup downloads distinguish projects without changing the request URL or response bytes", async () => {
  const projectIds = ["project-a", "project-b"];
  const backups = ["synthetic backup A", "synthetic backup B"];
  const filenames = [];

  for (let index = 0; index < projectIds.length; index += 1) {
    const harness = createActionHarness(projectIds[index]);
    const download = harness.download();
    assert.equal(harness.state.fetches.length, 1, "one backup request should be issued");
    assert.equal(harness.state.fetches[0].url, `http://local.test/api/projects/${projectIds[index]}/backup/export`, "the existing project export URL should remain unchanged");
    harness.state.fetches[0].resolve({ ok: true, async blob() { return backups[index]; } });
    await download;

    assert.equal(harness.state.downloads, 1, "the successful backup should still download once");
    assert.deepEqual(harness.state.objectUrls, [backups[index]], "the original response blob should be downloaded without rewriting");
    const filename = harness.state.anchorDownloads[0].download;
    assert.match(filename, new RegExp(`^小说备份-${projectIds[index]}-\\d{4}-\\d{2}-\\d{2}\\.json$`));
    filenames.push(filename);
  }

  assert.notEqual(filenames[0], filenames[1], "same-day backups from different projects should have distinguishable names");
});

test("late backup responses cannot read or download a project after switching away", async () => {
  const harness = createActionHarness("project-a");
  let blobReads = 0;
  const pendingDownload = harness.download();
  assert.equal(harness.state.fetches.length, 1);

  harness.params.id = "project-b";
  harness.currentProjectId.current = "project-b";
  harness.actionSequence.current += 1;
  harness.actionLock.current = { projectId: "project-b", actionId: harness.actionSequence.current };
  harness.state.projectId = "project-b";
  harness.state.busy = [true];
  harness.state.active = ["checkpoint"];
  harness.state.messages = ["project-b action pending"];
  harness.state.errors = [];

  harness.state.fetches[0].resolve({
    ok: true,
    async blob() { blobReads += 1; return "synthetic project-a backup"; },
  });
  await pendingDownload;

  assert.equal(blobReads, 0, "a stale response should stop before reading the old project's backup blob");
  assert.equal(harness.state.objectUrls.length, 0, "a stale response must not create an object URL");
  assert.equal(harness.state.downloads, 0, "a stale response must not trigger a file download");
  assert.deepEqual(harness.state.busy, [true], "the old finally handler must not clear project B pending state");
  assert.deepEqual(harness.state.active, ["checkpoint"]);
  assert.deepEqual(harness.state.messages, ["project-b action pending"]);
  assert.deepEqual(harness.state.errors, []);
  assert.equal(harness.actionLock.current.projectId, "project-b", "the old action must not release project B's lock");
});

test("a project switch while reading the backup blob prevents a late download", async () => {
  const harness = createActionHarness("project-a");
  const blob = deferred();
  let blobReads = 0;
  const pendingDownload = harness.download();
  harness.state.fetches[0].resolve({
    ok: true,
    blob() { blobReads += 1; return blob.promise; },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(blobReads, 1, "the current response should begin reading its blob before the switch");

  harness.params.id = "project-b";
  harness.currentProjectId.current = "project-b";
  harness.actionSequence.current += 1;
  harness.actionLock.current = { projectId: "project-b", actionId: harness.actionSequence.current };
  harness.state.projectId = "project-b";
  harness.state.busy = [true];
  harness.state.active = ["checkpoint"];
  harness.state.messages = ["project-b action pending"];
  harness.state.errors = [];

  blob.resolve("synthetic project-a backup");
  await pendingDownload;

  assert.equal(harness.state.objectUrls.length, 0, "a stale blob must not create an object URL");
  assert.equal(harness.state.downloads, 0, "a stale blob must not trigger a file download");
  assert.deepEqual(harness.state.busy, [true], "the old finally handler must not clear project B pending state");
  assert.deepEqual(harness.state.active, ["checkpoint"]);
  assert.deepEqual(harness.state.messages, ["project-b action pending"]);
  assert.deepEqual(harness.state.errors, []);
  assert.equal(harness.actionLock.current.projectId, "project-b", "the old action must not release project B's lock");
});

test("safety actions expose one accessible status message for the active operation", () => {
  assert.match(source, /const actionStatusMessage = activeAction === "download" \? "正在导出备份…" : activeAction === "checkpoint" \? "正在记录恢复点…" : activeAction === "import" \? "正在导入备份…" : null/);
  assert.match(source, /actionStatusMessage && <p className="muted" role="status">\{actionStatusMessage\}<\/p>/);
});

test("success feedback is announced as status only when a message exists", () => {
  assert.match(source, /\{message && <div role="status" className="success-state"><CheckCircle2 size=\{16\} \/>\{message\}<\/div>\}/);
  assert.match(source, /\{error && <ErrorState message=\{error\} retryLabel=\{errorRetryAction === "download" \? "重新下载" : "重新加载"\} retry=\{errorRetryAction === "download" \? \(\) => void download\(\) : \(\) => void load\(\)\} \/>\}/,
    "errors should keep the shared presentation and route retries to the failed safe action");
});

test("failed safety reads keep recovery point values unknown instead of showing a false empty state", () => {
  assert.match(source, /<StatusBadge value=\{status \? status\.safe \? "安全" : "需要检查" : "状态未知"\} \/>/);
  assert.match(source, /\{status\?\.snapshot_count \?\? "—"\}/);
  assert.match(source, /最近一次：\{status \? dateText\(status\.last_snapshot_at\) : "暂不可用"\}/);
  assert.match(source, /: status \? <p className="muted safety-empty">\{status\.snapshot_count > 0 \?/);
  assert.match(source, /: <p className="muted safety-empty" role="status">无法读取快照列表，请重试刷新状态/);
});

test("empty snapshot list distinguishes existing history from a project with no snapshots", () => {
  const snapshotSectionStart = source.indexOf('<SectionCard title="状态快照"');
  const snapshotSectionEnd = source.indexOf('<section className="safety-note">', snapshotSectionStart);
  const snapshotSection = source.slice(snapshotSectionStart, snapshotSectionEnd);
  const messageExpression = snapshotSection.match(/status\.snapshot_count > 0 \? "([^"]+)" : "([^"]+)"/);
  assert.ok(messageExpression, "the empty list should use the summary count to choose its message");

  const messageModule = {};
  vm.runInNewContext(ts.transpileModule(
    `exports.message = (status) => (${messageExpression[0]});`,
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
  ).outputText, { exports: messageModule });

  assert.equal(messageModule.message({ snapshot_count: 2 }), "已有快照，但暂未读取到具体记录。请刷新核对。");
  assert.equal(messageModule.message({ snapshot_count: 0 }), "还没有状态快照。下载备份时也会保留当前作品内容。");
  assert.match(snapshotSection, /snapshots\.length \? <>[\s\S]*snapshotTypeLabel\(snapshot\.snapshot_type\)/,
    "non-empty snapshot responses should keep rendering the existing snapshot list");
});

test("safety status badge keeps known unsafe status distinct from an unreadable status", () => {
  assert.match(source, /status \? status\.safe \? "安全" : "需要检查" : "状态未知"/);
  assert.match(source, /status\.safe \? "安全" : "需要检查"/);
  assert.match(source, /: "状态未知"/);
});

test("each current safety operation sets and clears its matching pending state", () => {
  const operationLabels = [
    { name: "download", kind: "download" },
    { name: "checkpoint", kind: "checkpoint" },
    { name: "importBackup", kind: "import" },
  ];

  for (const operation of operationLabels) {
    let operationSource;
    const visit = (node) => {
      if (ts.isVariableDeclaration(node) && node.name.getText(sourceFile) === operation.name) {
        operationSource = node.initializer?.getText(sourceFile);
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);

    assert.ok(operationSource, `${operation.name} should remain a testable action handler`);
    assert.match(operationSource, new RegExp(`setActiveAction\\("${operation.kind}"\\)`), `${operation.name} should identify its active operation`);
    assert.match(operationSource, /const current = isCurrentAction\(\); releaseAction\(lock\);/, `${operation.name} should release its action lock after settling`);
    assert.match(operationSource, /if \(current\) \{ setBusy\(false\); setActiveAction\(null\); \}/, `${operation.name} should clear pending feedback only for its current request`);
  }
});

test("synchronous duplicate checkpoint and download actions send one request until the lock releases", async () => {
  const harness = createActionHarness();
  const firstCheckpoint = harness.checkpoint();
  const duplicateCheckpoint = harness.checkpoint();

  assert.equal(harness.state.requests.length, 1, "two checkpoint calls before a rerender should create one snapshot");
  harness.state.requests[0].resolve({ ok: true });
  await Promise.all([firstCheckpoint, duplicateCheckpoint]);
  assert.equal(harness.actionLock.current, null, "the checkpoint lock should release after completion");

  const retryCheckpoint = harness.checkpoint();
  assert.equal(harness.state.requests.length, 2, "a later checkpoint should be allowed after the first settles");
  harness.state.requests[1].resolve({ ok: true });
  await retryCheckpoint;

  const firstDownload = harness.download();
  const duplicateDownload = harness.download();
  assert.equal(harness.state.fetches.length, 1, "duplicate download calls should start one export request");
  harness.state.fetches[0].resolve({ ok: true, async blob() { return "backup"; } });
  await Promise.all([firstDownload, duplicateDownload]);
  assert.equal(harness.state.downloads, 1, "duplicate calls should trigger one browser download");
});

test("synchronous duplicate import calls read and import a backup once", async () => {
  const harness = createActionHarness();
  const fileText = deferred();
  const file = { text() { harness.state.textReads += 1; return fileText.promise; } };
  const makeEvent = () => ({ target: { files: [file], value: "backup.json" } });
  const firstImport = harness.importBackup(makeEvent());
  const duplicateImport = harness.importBackup(makeEvent());

  assert.equal(harness.state.textReads, 1, "the duplicate import should not begin reading the same file");
  assert.equal(harness.actionLock.current.projectId, "project-a");
  const checkpointWhileImporting = harness.checkpoint();
  assert.equal(harness.state.requests.length, 0, "an import must hold the project action lock while the file is being read");
  assert.equal(harness.actionLock.current.actionId, 1);
  await checkpointWhileImporting;
  fileText.resolve(JSON.stringify({ project_name: "合成备份" }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(harness.state.requests.length, 1, "only one import POST should be sent");
  harness.state.requests[0].resolve({ project: { id: "restored-project" } });
  await Promise.all([firstImport, duplicateImport]);
  assert.equal(harness.actionLock.current, null, "the import lock should release after completion");
});

test("an unmounted import cannot navigate when its request resolves late", async () => {
  const harness = createActionHarness();
  const file = { text: () => Promise.resolve(JSON.stringify({ project_name: "合成备份" })) };
  const pendingImport = harness.importBackup({ target: { files: [file], value: "backup.json" } });

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(harness.state.requests.length, 1);
  harness.actionSequence.current += 1;
  harness.state.requests[0].resolve({ project: { id: "late-project" } });
  await pendingImport;

  assert.equal(harness.state.location.href, "", "a late import success must not navigate after cleanup invalidates the action");
});

test("an earlier project's finally handler cannot release the current project's action lock", async () => {
  const harness = createActionHarness("project-a");
  const projectAAction = harness.checkpoint();
  assert.equal(harness.state.requests.length, 1);

  harness.params.id = "project-b";
  harness.currentProjectId.current = "project-b";
  harness.actionSequence.current += 1;
  harness.state.projectId = "project-b";
  const projectBAction = harness.checkpoint();
  assert.equal(harness.state.requests.length, 2);
  assert.equal(harness.actionLock.current.projectId, "project-b");

  harness.state.requests[0].resolve({ ok: true });
  await projectAAction;
  assert.equal(harness.actionLock.current.projectId, "project-b", "project A cleanup must preserve project B's lock");
  const duplicateProjectBAction = harness.checkpoint();
  assert.equal(harness.state.requests.length, 2, "the current project's lock must still block duplicates");

  harness.state.requests[1].resolve({ ok: true });
  await Promise.all([projectBAction, duplicateProjectBAction]);
  assert.equal(harness.actionLock.current, null);
  const laterProjectBAction = harness.checkpoint();
  assert.equal(harness.state.requests.length, 3, "project B may act again after its own request settles");
  harness.state.requests[2].resolve({ ok: true });
  await laterProjectBAction;
});

test("snapshot filter defaults to all and keeps every snapshot in all mode", () => {
  const baseline = { id: "baseline", snapshot_type: "BASELINE" };
  const system = { id: "system", snapshot_type: "POST_SCENE_COMMIT" };
  const snapshots = [baseline, system];

  assert.match(source, /useState<"all" \| "baseline">\("all"\)/);
  assert.match(source, /useState\("all"\)/);
  assert.deepEqual(Array.from(filteredSnapshotsHelper.filter(snapshots, "all", "all")), snapshots);
});

test("snapshot filter keeps only BASELINE entries and handles an empty result", () => {
  const snapshots = [
    { id: "baseline-a", snapshot_type: "BASELINE" },
    { id: "scene", snapshot_type: "POST_SCENE_COMMIT" },
    { id: "baseline-b", snapshot_type: "BASELINE" },
  ];

  assert.deepEqual(
    Array.from(filteredSnapshotsHelper.filter(snapshots, "baseline", "all"), (snapshot) => snapshot.id),
    ["baseline-a", "baseline-b"],
  );
  assert.deepEqual(Array.from(filteredSnapshotsHelper.filter([{ id: "system", snapshot_type: "POST_SCENE_COMMIT" }], "baseline", "all")), []);
  assert.match(source, /当前没有作品恢复点/);
});

test("snapshot type filter selects one type, composes with baseline, and restores all", () => {
  const snapshots = [
    { id: "baseline-a", snapshot_type: "BASELINE" },
    { id: "pre-revision", snapshot_type: "PRE_REVISION" },
    { id: "post-revision", snapshot_type: "POST_REVISION" },
    { id: "baseline-b", snapshot_type: "BASELINE" },
  ];

  assert.deepEqual(
    Array.from(filteredSnapshotsHelper.filter(snapshots, "all", "POST_REVISION"), (snapshot) => snapshot.id),
    ["post-revision"],
    "choosing a snapshot type should retain only snapshots with that exact type",
  );
  assert.deepEqual(
    Array.from(filteredSnapshotsHelper.filter(snapshots, "baseline", "BASELINE"), (snapshot) => snapshot.id),
    ["baseline-a", "baseline-b"],
    "the existing baseline filter should remain compatible with the type filter",
  );
  assert.deepEqual(
    Array.from(filteredSnapshotsHelper.filter(snapshots, "all", "all"), (snapshot) => snapshot.id),
    ["baseline-a", "pre-revision", "post-revision", "baseline-b"],
    "returning both filters to all should restore every snapshot",
  );
  assert.deepEqual(Array.from(filteredSnapshotsHelper.filter(snapshots, "all", "ROLLBACK_POINT")), []);
  assert.equal(emptySnapshotMessageHelper.message("all", "ROLLBACK_POINT"), "当前没有“回滚点”类型的快照。");
  assert.equal(emptySnapshotMessageHelper.message("baseline", "all"), "当前没有作品恢复点。");
  assert.match(source, /<p className="muted safety-empty">\{emptySnapshotMessage\}<\/p>/);
});

test("snapshot type choices use stable labels and resets on project change or reload", () => {
  assert.match(source, /const snapshotTypes = Array\.from\(new Set\(snapshots\.map\(\(snapshot\) => snapshot\.snapshot_type\)\)\)\.sort\(\)/);
  assert.match(source, /aria-label="按快照类型筛选" value=\{snapshotTypeFilter\} onChange=\{\(event\) => selectSnapshotTypeFilter\(event\.target\.value\)\}/);
  assert.match(source, /snapshotTypes\.map\(\(type\) => <option key=\{type\} value=\{type\}>\{snapshotTypeLabel\(type\)\}<\/option>/);
  assert.match(source, /const selectSnapshotTypeFilter = \(type: string\) => \{\s*setSnapshotTypeFilter\(type\);\s*setSnapshotsExpanded\(false\);\s*\}/);
  assert.match(source, /setSnapshotsExpanded\(false\); setSnapshotFilter\("all"\); setSnapshotTypeFilter\("all"\);/,
    "loading another snapshot list should clear type and baseline filters");
  assert.match(source, /setStatus\(null\); setSnapshots\(\[\]\); setSnapshotsExpanded\(false\); setSnapshotFilter\("all"\); setLoadedProjectId\(null\);/,
    "changing projects should clear stale snapshot display while loading");
  assert.match(source, /useEffect\(\(\) => \{[\s\S]*?void load\(\);[\s\S]*?\}, \[params\.id\]\)/,
    "changing projects reloads through the path that resets snapshot filters");
});

test("snapshot expansion uses the filtered list and resets when the filter changes", () => {
  assert.match(source, /visibleSnapshots\(filteredSnapshots, snapshotsExpanded\)/);
  assert.match(source, /filteredSnapshots\.length > 8/);
  assert.match(source, /const selectSnapshotFilter = \(filter: "all" \| "baseline"\) => \{\s*setSnapshotFilter\(filter\);\s*if \(filter === "all"\) setSnapshotTypeFilter\("all"\);\s*setSnapshotsExpanded\(false\);\s*\}/);
  assert.match(source, /aria-label="筛选状态快照"/);
  assert.match(source, /作品恢复点/);
});
