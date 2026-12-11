const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "auto-cross-volume-setting.tsx"), "utf8");
const sourceFile = ts.createSourceFile("auto-cross-volume-setting.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const helperDeclaration = sourceFile.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "isCurrentBookAutomationRequest");
assert.ok(helperDeclaration, "book automation requests should expose a small ownership guard");
const readSettingDeclaration = sourceFile.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "readAutoCrossVolume");
assert.ok(readSettingDeclaration, "book automation settings should reject non-boolean server values");
const compiled = ts.transpileModule(`exports.isCurrentBookAutomationRequest = ${helperDeclaration.getText(sourceFile)}\nexports.readAutoCrossVolume = ${readSettingDeclaration.getText(sourceFile)}`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(compiled, { exports: helper });

test("late automation settings reads cannot overwrite another project or newer retry", () => {
  assert.equal(helper.isCurrentBookAutomationRequest("project-a", "project-b", 1, 2), false);
  assert.equal(helper.isCurrentBookAutomationRequest("project-a", "project-a", 1, 2), false);
  assert.equal(helper.isCurrentBookAutomationRequest("project-b", "project-b", 2, 2), true);
});

test("automation settings accept only explicit boolean values", () => {
  assert.equal(helper.readAutoCrossVolume({ auto_cross_volume: true }), true);
  assert.equal(helper.readAutoCrossVolume({ auto_cross_volume: false }), false);
  for (const malformed of [
    { auto_cross_volume: "false" },
    { auto_cross_volume: 1 },
    {},
    null,
    [],
  ]) {
    assert.equal(helper.readAutoCrossVolume(malformed), null,
      `malformed setting ${JSON.stringify(malformed)} must remain unknown instead of being coerced`);
  }
});

test("project switches mask the old checkbox and retry reads in place", () => {
  assert.match(source, /const loaded = loadedProjectId === projectId/);
  assert.match(source, /setEnabled\(false\);\s*setLoadedProjectId\(null\)/);
  assert.match(source, /checked=\{loaded && enabled\} disabled=\{!loaded \|\| busy \|\| Boolean\(error\)\}/);
  assert.match(source, /!loaded \? "正在读取作品自动化设置…"/);
  assert.doesNotMatch(source, /setError\(reason instanceof ApiError[^\n]+\);\s*setLoadedProjectId\(projectId\)/);
  assert.match(source, /\[projectId, retry\]/);
  assert.match(source, /retry=\{\(\) => setRetry\(\(value\) => value \+ 1\)\}/);
});

test("saving is announced as a status while loading and saved-state labels remain intact", () => {
  assert.match(source, /<span role=\{busy \? "status" : undefined\}>\{busy \? <><LoaderCircle size=\{14\} \/>正在保存<\/> : !loaded \? "正在读取作品自动化设置…" : enabled \? "当前作品已启用自动跨卷" : "当前作品关闭自动跨卷"\}<\/span>/);
});

test("initial automation state reads the saved book contract setting without requiring a run", () => {
  const effectStart = source.indexOf("useEffect(() =>");
  const updateStart = source.indexOf("async function update");
  assert.notEqual(effectStart, -1);
  assert.notEqual(updateStart, -1);
  const readEffect = source.slice(effectStart, updateStart);

  assert.match(readEffect, /api\(`\/projects\/\$\{projectId\}\/book-contract\/automation`/);
  assert.doesNotMatch(readEffect, /author-guided-volume\/runs/);
  assert.match(readEffect, /readAutoCrossVolume\(value\)/);
  const invalidResponse = readEffect.indexOf("=== null");
  const setLoaded = readEffect.indexOf("setLoadedProjectId(projectId)");
  assert.ok(invalidResponse >= 0 && setLoaded > invalidResponse,
    "a malformed read must enter the error path before the setting is marked loaded");
  assert.match(readEffect.slice(invalidResponse, setLoaded), /setError\("[^"]+"\);\s*return/,
    "a malformed read should show a stable error and remain unloaded until retry");
  assert.match(source, /retry=\{\(\) => setRetry\(\(value\) => value \+ 1\)\}/,
    "the fail-closed read error should preserve the existing retry action");
});

test("late setting saves do not publish old-project status in the new project", () => {
  assert.match(source, /const requestedProjectId = projectId/);
  assert.match(source, /const projectRequestId = requestSequence\.current/);
  assert.match(source, /const saveRequestId = \+\+saveRequestSequence\.current/);
  assert.match(source, /if \(isCurrentSave\(\)\) \{\s*setEnabled/);
  assert.match(source, /if \(isCurrentSave\(\)\) setBusy\(false\)/);
});

let updateDeclaration;
const findUpdate = (node) => {
  if (ts.isFunctionDeclaration(node) && node.name?.text === "update") {
    updateDeclaration = node;
    return;
  }
  ts.forEachChild(node, findUpdate);
};
findUpdate(sourceFile);
assert.ok(updateDeclaration, "automation setting saves should stay testable through their shared handler");

const saveOwnershipDeclaration = sourceFile.statements.find((statement) =>
  ts.isFunctionDeclaration(statement) && statement.name?.text === "isCurrentBookAutomationSave");
assert.ok(saveOwnershipDeclaration, "automation save freshness should stay independently testable");
const saveOwnershipCompiled = ts.transpileModule(
  `${helperDeclaration.getText(sourceFile)}\n${saveOwnershipDeclaration.getText(sourceFile)}\nexports.isCurrentBookAutomationSave = isCurrentBookAutomationSave;`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;
const saveOwnershipHelper = {};
vm.runInNewContext(saveOwnershipCompiled, { exports: saveOwnershipHelper });

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

class TestApiError extends Error {}

function createUpdateHarness(projectId, shared = null) {
  const state = shared?.state || { enabled: false, busy: false, error: "", message: "" };
  const requests = shared?.requests || [];
  const refs = shared?.refs || new Map();
  if (!shared) {
    const collectRefs = (node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)
        && node.initializer && ts.isCallExpression(node.initializer)
        && node.initializer.expression.getText(sourceFile) === "useRef") {
        const name = node.name.text;
        refs.set(name, { current: name === "projectIdRef" ? projectId : 0 });
      }
      ts.forEachChild(node, collectRefs);
    };
    collectRefs(sourceFile);
  }
  const compiledUpdate = ts.transpileModule(`exports.update = ${updateDeclaration.getText(sourceFile)};`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const runtime = {
    exports: {},
    projectId,
    loaded: true,
    isCurrentBookAutomationSave: saveOwnershipHelper.isCurrentBookAutomationSave,
    readAutoCrossVolume: helper.readAutoCrossVolume,
    ApiError: TestApiError,
    ...Object.fromEntries(refs),
    setBusy(value) { state.busy = value; },
    setError(value) { state.error = value; },
    setMessage(value) { state.message = value; },
    setEnabled(value) { state.enabled = value; },
    api(path, options) {
      const request = deferred();
      requests.push({ path, options, ...request });
      return request.promise;
    },
  };
  vm.runInNewContext(compiledUpdate, runtime);
  return { state, refs, requests, update: runtime.exports.update };
}

function beginProjectVisit(harness, projectId) {
  harness.refs.get("projectIdRef").current = projectId;
  for (const [name, ref] of harness.refs) {
    if (name !== "projectIdRef" && /Sequence|Generation/.test(name) && typeof ref.current === "number") {
      ref.current += 1;
    }
  }
  harness.state.enabled = false;
  harness.state.busy = false;
  harness.state.error = "";
  harness.state.message = "";
}

const flushPromises = async () => {
  await new Promise((resolve) => setImmediate(resolve));
};

test("automation safe errors hide read diagnostics and preserve retry", async () => {
  let readEffect;
  const findReadEffect = (node) => {
    if (ts.isCallExpression(node) && node.expression.getText(sourceFile) === "useEffect") readEffect = node.arguments[0];
    ts.forEachChild(node, findReadEffect);
  };
  findReadEffect(sourceFile);
  assert.ok(readEffect, "automation reads should use the existing retryable effect");
  const readCode = ts.transpileModule(`exports.read = ${readEffect.getText(sourceFile)};`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;

  for (const failure of [new TestApiError("PRIVATE_PROVIDER_DIAG"), new Error("PRIVATE_PROVIDER_DIAG")]) {
    const state = { enabled: true, loadedProjectId: "old-project", error: "", busy: true };
    const requests = [];
    const exports = {};
    vm.runInNewContext(readCode, {
      exports, projectId: "project-a", projectIdRef: { current: "project-a" }, requestSequence: { current: 0 },
      AbortController, ApiError: TestApiError,
      isCurrentBookAutomationRequest: helper.isCurrentBookAutomationRequest,
      readAutoCrossVolume: helper.readAutoCrossVolume,
      setEnabled(value) { state.enabled = value; },
      setLoadedProjectId(value) { state.loadedProjectId = value; },
      setBusy(value) { state.busy = value; },
      setError(value) { state.error = value; },
      setMessage() {},
      api() { const request = deferred(); requests.push(request); return request.promise; },
    });

    const cleanup = exports.read();
    requests[0].reject(failure);
    await flushPromises();
    assert.equal(state.error, "无法读取作品自动化设置，请刷新重试。");
    assert.doesNotMatch(state.error, /PRIVATE_PROVIDER_DIAG/);
    assert.equal(state.loadedProjectId, null, "failed reads must keep the checkbox unavailable");
    assert.equal(state.enabled, false);
    cleanup();

    const retryCleanup = exports.read();
    requests[1].resolve({ auto_cross_volume: true });
    await flushPromises();
    assert.equal(state.error, "");
    assert.equal(state.loadedProjectId, "project-a");
    assert.equal(state.enabled, true);
    retryCleanup();
  }
  assert.match(source, /retry=\{\(\) => setRetry\(\(value\) => value \+ 1\)\}/);
});

test("A to B to A saves ignore the response from the earlier A visit", async () => {
  const harness = createUpdateHarness("project-a");
  const oldProjectASave = harness.update(true);
  assert.equal(harness.requests.length, 1);

  beginProjectVisit(harness, "project-b");
  beginProjectVisit(harness, "project-a");
  const currentProjectASave = createUpdateHarness("project-a", harness);
  const currentRequestIndex = currentProjectASave.requests.length;
  const currentProjectASaveRequest = currentProjectASave.update(false);
  assert.equal(currentProjectASave.requests.length, currentRequestIndex + 1);

  currentProjectASave.requests[currentRequestIndex].resolve({ auto_cross_volume: false });
  await currentProjectASaveRequest;
  const currentState = { ...currentProjectASave.state };
  harness.requests[0].resolve({ auto_cross_volume: true });
  await oldProjectASave;
  await flushPromises();

  assert.deepEqual(currentProjectASave.state, currentState,
    "an earlier A visit must not change the current A checkbox, status, error, or busy state");
});

test("a late earlier save for the same project cannot overwrite the latest save", async () => {
  const harness = createUpdateHarness("project-a");
  const earlierSave = harness.update(true);
  const laterSave = harness.update(false);
  assert.equal(harness.requests.length, 2);

  harness.requests[1].resolve({ auto_cross_volume: false });
  await laterSave;
  const latestState = { ...harness.state };
  harness.requests[0].resolve({ auto_cross_volume: true });
  await earlierSave;

  assert.deepEqual(harness.state, latestState,
    "the earlier same-project response must not replace the newer save result or status");
  assert.equal(harness.state.enabled, false);
  assert.match(harness.state.message, /已关闭/);
  assert.equal(harness.state.busy, false);
});

test("the latest successful save updates the setting and releases the busy state", async () => {
  const harness = createUpdateHarness("project-a");
  const save = harness.update(true);
  assert.equal(harness.state.busy, true);
  harness.requests[0].resolve({ auto_cross_volume: true });
  await save;

  assert.equal(harness.state.enabled, true);
  assert.match(harness.state.message, /已开启/);
  assert.equal(harness.state.error, "");
  assert.equal(harness.state.busy, false);
});

test("malformed or contradictory save responses cannot claim success or replace the saved toggle", async () => {
  const cases = [
    { initiallyEnabled: false, requested: true, response: {}, label: "missing field" },
    { initiallyEnabled: false, requested: true, response: { auto_cross_volume: "false" }, label: "string value" },
    { initiallyEnabled: false, requested: true, response: { auto_cross_volume: false }, label: "contradictory false" },
    { initiallyEnabled: true, requested: false, response: { auto_cross_volume: true }, label: "contradictory true" },
  ];

  for (const scenario of cases) {
    const harness = createUpdateHarness("project-a");
    harness.state.enabled = scenario.initiallyEnabled;
    const save = harness.update(scenario.requested);
    harness.requests[0].resolve(scenario.response);
    await save;

    assert.equal(harness.state.enabled, scenario.initiallyEnabled, `${scenario.label} must not overwrite the known setting`);
    assert.equal(harness.state.message, "", `${scenario.label} must not claim the requested change succeeded`);
    assert.match(harness.state.error, /无法确认.*(?:设置|保存)/, `${scenario.label} must ask for status reconciliation`);
    assert.equal(harness.state.busy, false, `${scenario.label} must release the pending state`);
  }
});

test("automation safe errors hide save diagnostics, release busy, and permit retry", async () => {
  for (const failure of [new TestApiError("PRIVATE_PROVIDER_DIAG"), new Error("PRIVATE_PROVIDER_DIAG")]) {
    const harness = createUpdateHarness("project-a");
    harness.state.enabled = true;
    const failedSave = harness.update(false);
    harness.requests[0].reject(failure);
    await failedSave;

    assert.equal(harness.state.error, "保存作品设置失败");
    assert.doesNotMatch(harness.state.error, /PRIVATE_PROVIDER_DIAG/);
    assert.equal(harness.state.enabled, true, "failed saves must preserve the known setting");
    assert.equal(harness.state.message, "", "failed saves must not claim success");
    assert.equal(harness.state.busy, false);

    const retry = harness.update(false);
    assert.equal(harness.requests.length, 2, "a failed request must not hold the in-flight guard");
    harness.requests[1].resolve({ auto_cross_volume: false });
    await retry;
    assert.equal(harness.state.error, "");
    assert.equal(harness.state.enabled, false);
    assert.equal(harness.state.busy, false);
  }
});
