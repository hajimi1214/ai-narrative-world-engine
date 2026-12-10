const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "page.tsx"), "utf8");
const sourceFile = ts.createSourceFile("page.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const helperDeclaration = sourceFile.statements.find((statement) =>
  ts.isFunctionDeclaration(statement) && statement.name?.text === "findLatestActiveRunAcrossProjects",
);
assert.ok(helperDeclaration, "the library should expose its active-run selector for isolated tests");
const compiled = ts.transpileModule(
  `${helperDeclaration.getText(sourceFile)}\nexports.findLatestActiveRunAcrossProjects = findLatestActiveRunAcrossProjects;`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;
const helper = {};
vm.runInNewContext(compiled, { exports: helper });

function findFunctionDeclaration(name) {
  let result;
  const visit = (node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) result = node;
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return result;
}

const updateModelDraftDeclaration = findFunctionDeclaration("updateModelDraft");
const testModelDeclaration = findFunctionDeclaration("testModel");
assert.ok(updateModelDraftDeclaration, "model config edits should use the request-invalidating handler");
assert.ok(testModelDeclaration, "model connectivity should remain testable through its real handler");
const modelHandlersCompiled = ts.transpileModule(
  `${updateModelDraftDeclaration.getText(sourceFile)}\n${testModelDeclaration.getText(sourceFile)}\nexports.updateModelDraft = updateModelDraft;\nexports.testModel = testModel;`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
  return { promise, resolve, reject };
}

function createModelTestHarness(config = {
  provider: "openai_compatible",
  base_url: "https://provider-a.invalid/v1",
  model: "model-a",
  api_key: "synthetic-key-a",
}) {
  const state = { modelDraft: { ...config }, modelState: "idle", modelMessage: "", sequence: { current: 0 } };
  const requests = [];
  const runtime = {
    exports: {},
    modelDraft: state.modelDraft,
    modelTestSequence: state.sequence,
    ApiError: class ApiError extends Error {},
    setModelDraft(update) {
      state.modelDraft = typeof update === "function" ? update(state.modelDraft) : update;
      runtime.modelDraft = state.modelDraft;
    },
    setModelState(value) { state.modelState = value; },
    setModelMessage(value) { state.modelMessage = value; },
    api(url, options) {
      const pending = deferred();
      requests.push({ url, options, ...pending });
      return pending.promise;
    },
  };
  vm.runInNewContext(modelHandlersCompiled, runtime);
  return { state, requests, runtime, updateModelDraft: runtime.exports.updateModelDraft, testModel: runtime.exports.testModel };
}

function modelFieldChangeHandler(field) {
  const nodes = [];
  const visit = (node) => { nodes.push(node); ts.forEachChild(node, visit); };
  visit(sourceFile);
  return nodes.find((node) => {
    if (!ts.isJsxSelfClosingElement(node) || node.tagName.getText(sourceFile) !== "input") return false;
    const value = node.attributes.properties.find((attribute) => ts.isJsxAttribute(attribute) && attribute.name.getText(sourceFile) === "value");
    if (!value?.initializer || !ts.isJsxExpression(value.initializer)) return false;
    return value.initializer.expression?.getText(sourceFile) === `modelDraft.${field}`;
  })?.attributes.properties.find((attribute) => ts.isJsxAttribute(attribute) && attribute.name.getText(sourceFile) === "onChange");
}

test("editing any model setting is wired through the request-invalidating handler", () => {
  for (const field of ["base_url", "model", "api_key"]) {
    const handler = modelFieldChangeHandler(field);
    assert.ok(handler, `${field} input should have an onChange handler`);
    const expression = handler.initializer;
    assert.ok(expression && ts.isJsxExpression(expression) && expression.expression, `${field} input should expose its edit callback`);
    assert.match(expression.expression.getText(sourceFile), new RegExp(`updateModelDraft\\(\\s*["']${field}["']\\s*,`), `${field} edits must invalidate previous tests`);
  }
});

for (const staleOutcome of ["success", "failure"]) {
  test(`a stale ${staleOutcome} for the previous model cannot replace the edited configuration state`, async () => {
    const harness = createModelTestHarness();
    const pendingTest = harness.testModel();
    assert.equal(harness.requests.length, 1);
    assert.equal(harness.requests[0].url, "/model-config/test-generation");
    assert.equal(harness.state.modelState, "testing");
    assert.deepEqual(JSON.parse(harness.requests[0].options.body), {
      ...harness.state.modelDraft,
      test_prompt: '{"phase":"author_setup","ok":true}',
    });

    harness.updateModelDraft("model", "model-b");
    assert.equal(harness.state.modelDraft.model, "model-b");
    assert.equal(harness.state.modelState, "idle");
    assert.equal(harness.state.modelMessage, "");

    if (staleOutcome === "success") harness.requests[0].resolve({ model: "model-a", latency_ms: 4, credential_storage_ready: true });
    else harness.requests[0].reject(new harness.runtime.ApiError("old configuration failed"));
    await pendingTest;

    assert.equal(harness.state.modelState, "idle", "a result for configuration A must not certify configuration B");
    assert.equal(harness.state.modelMessage, "", "a stale success or failure must not leave a message on configuration B");
  });
}

test("the current model test still posts its captured configuration and reports success", async () => {
  const harness = createModelTestHarness();
  harness.updateModelDraft("base_url", "https://provider-b.invalid/v2");
  harness.updateModelDraft("model", "model-b");
  harness.updateModelDraft("api_key", "synthetic-key-b");

  const pendingTest = harness.testModel();
  assert.equal(harness.state.modelState, "testing");
  assert.deepEqual(JSON.parse(harness.requests[0].options.body), {
    ...harness.state.modelDraft,
    test_prompt: '{"phase":"author_setup","ok":true}',
  });
  harness.requests[0].resolve({ model: "model-b", latency_ms: 8, credential_storage_ready: true });
  await pendingTest;

  assert.equal(harness.state.modelState, "ready");
  assert.equal(harness.state.modelMessage, "连接成功 · model-b · 8ms");
});

test("the current model test still reports a connection failure", async () => {
  const harness = createModelTestHarness();
  const pendingTest = harness.testModel();
  harness.requests[0].reject(new harness.runtime.ApiError("synthetic connection failure"));
  await pendingTest;

  assert.equal(harness.state.modelState, "error");
  assert.equal(harness.state.modelMessage, "synthetic connection failure");
});

test("resume selection includes projects after the twentieth and caps concurrent run reads at four", async () => {
  const projects = Array.from({ length: 21 }, (_, index) => ({ id: `project-${index + 1}` }));
  let active = 0;
  let peakActive = 0;
  const loadedProjectIds = [];
  const latest = await helper.findLatestActiveRunAcrossProjects(projects, async (project) => {
    const projectId = typeof project === "string" ? project : project.id;
    loadedProjectIds.push(projectId);
    active += 1;
    peakActive = Math.max(peakActive, active);
    await new Promise((resolve) => setTimeout(resolve, 1));
    active -= 1;
    return projectId === "project-21"
      ? [{ id: "run-21", run_mode: "AUTHOR_GUIDED_VOLUME", status: "PAUSED", updated_at: "2026-12-11T12:00:00Z" }]
      : [];
  });

  assert.equal(latest?.projectId, "project-21");
  assert.equal(latest?.id, "run-21");
  assert.equal(loadedProjectIds.length, 21);
  assert.deepEqual([...loadedProjectIds].sort(), projects.map((project) => project.id).sort());
  assert.ok(peakActive <= 4, `run lookups peaked at ${peakActive} concurrent requests`);
});

test("a failed project lookup does not hide a resumable run from another project", async () => {
  const latest = await helper.findLatestActiveRunAcrossProjects(
    [{ id: "project-failed" }, { id: "project-ready" }],
    async (project) => {
      const projectId = typeof project === "string" ? project : project.id;
      if (projectId === "project-failed") throw new Error("synthetic lookup failure");
      return [{ id: "run-ready", status: "RUNNING", updated_at: "2026-12-11T12:00:00Z" }];
    },
  );

  assert.equal(latest?.projectId, "project-ready");
  assert.equal(latest?.id, "run-ready");
});

test("the home page searches the complete project list through the bounded selector", () => {
  assert.doesNotMatch(source, /projects\.slice\(0\s*,\s*20\s*\)/);
  assert.match(source, /findLatestActiveRunAcrossProjects\(\s*projects\s*,/);
});
