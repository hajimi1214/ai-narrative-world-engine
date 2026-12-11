const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "page.tsx"), "utf8");
const sourceFile = ts.createSourceFile("page.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

let directionTabsNode;
const findDirectionTabs = (node) => {
  if (ts.isJsxElement(node)
    && node.openingElement.tagName.getText(sourceFile) === "div"
    && node.openingElement.attributes.properties.some((attribute) =>
      ts.isJsxAttribute(attribute)
      && attribute.name.getText(sourceFile) === "className"
      && attribute.initializer?.getText(sourceFile) === '"direction-tabs"',
    )
    && node.getText(sourceFile).includes("directions.map((item, index) => <button")) {
    directionTabsNode = node;
    return;
  }
  ts.forEachChild(node, findDirectionTabs);
};
findDirectionTabs(sourceFile);
assert.ok(directionTabsNode, "the direction chooser should remain testable through its real JSX");

const directionTabsAttributes = directionTabsNode.openingElement.attributes.properties;
const directionTabsAttribute = (name) => directionTabsAttributes.find((attribute) =>
  ts.isJsxAttribute(attribute) && attribute.name.getText(sourceFile) === name,
);
const directionButtonNode = (() => {
  let result;
  const visit = (node) => {
    if (ts.isJsxElement(node)
      && node.openingElement.tagName.getText(sourceFile) === "button"
      && node.getText(sourceFile).includes("setSelected(index)")) {
      result = node;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(directionTabsNode);
  return result;
})();
assert.ok(directionButtonNode, "each proposed direction should have a selectable button");

const directionButtonAttributes = directionButtonNode.openingElement.attributes.properties;
const directionButtonAttribute = (name) => directionButtonAttributes.find((attribute) =>
  ts.isJsxAttribute(attribute) && attribute.name.getText(sourceFile) === name,
);
const directionButtonExpression = (name) => {
  const initializer = directionButtonAttribute(name)?.initializer;
  assert.ok(initializer && ts.isJsxExpression(initializer) && initializer.expression,
    `direction button should expose its ${name} expression`);
  return initializer.expression.getText(sourceFile);
};
const directionButtonRuntimeCompiled = ts.transpileModule(`
  exports.isPressed = (selected, index) => (${directionButtonExpression("aria-pressed")});
  exports.activeClass = (selected, index) => (${directionButtonExpression("className")});
  exports.createClickHandler = (index, setSelected) => (${directionButtonExpression("onClick")});
`, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
const directionButtonRuntime = {};
vm.runInNewContext(directionButtonRuntimeCompiled, { exports: directionButtonRuntime });

const projectRunsDeclaration = sourceFile.statements.find((statement) =>
  ts.isFunctionDeclaration(statement) && statement.name?.text === "loadProjectRuns",
);
assert.ok(projectRunsDeclaration, "the library should expose its two-source run loader for isolated tests");
const helperDeclaration = sourceFile.statements.find((statement) =>
  ts.isFunctionDeclaration(statement) && statement.name?.text === "findLatestActiveRunAcrossProjects",
);
assert.ok(helperDeclaration, "the library should expose its active-run selector for isolated tests");
const compiled = ts.transpileModule(
  `${projectRunsDeclaration.getText(sourceFile)}\n${helperDeclaration.getText(sourceFile)}\nexports.loadProjectRuns = loadProjectRuns;\nexports.findLatestActiveRunAcrossProjects = findLatestActiveRunAcrossProjects;`,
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

test("a failed Auto Director list still returns author-guided resumable runs", async () => {
  const project = { id: "project-author" };
  const paths = [];
  const runs = await helper.loadProjectRuns(project, async (path) => {
    paths.push(path);
    if (path.includes("auto-director")) throw new Error("synthetic Auto Director list failure");
    return [{ id: "author-run", status: "PAUSED", updated_at: "2026-12-11T12:00:00Z" }];
  });

  assert.equal(paths.length, 2, "a failure from one source must not skip the other source");
  assert.equal(runs.length, 1);
  assert.equal(runs[0].id, "author-run");
  assert.equal(runs[0].run_mode, "AUTHOR_GUIDED_VOLUME");
});

test("a failed author-guided list still returns Auto Director resumable runs", async () => {
  const project = { id: "project-auto" };
  const paths = [];
  const runs = await helper.loadProjectRuns(project, async (path) => {
    paths.push(path);
    if (path.includes("author-guided-volume")) throw new Error("synthetic author-guided list failure");
    return [{ id: "auto-run", status: "RUNNING", updated_at: "2026-12-11T12:00:00Z" }];
  });

  assert.equal(paths.length, 2, "a failure from one source must not discard the other source");
  assert.equal(runs.length, 1);
  assert.equal(runs[0].id, "auto-run");
  assert.equal(runs[0].run_mode, "FULL_AUTO");
});

test("aborting after the first run list prevents starting the second source", async () => {
  const controller = new AbortController();
  const paths = [];
  const runs = await helper.loadProjectRuns({ id: "project-aborted" }, async (path, options) => {
    paths.push(path);
    assert.equal(options.signal, controller.signal);
    controller.abort();
    return [{ id: "already-loaded", status: "RUNNING", updated_at: "2026-12-11T12:00:00Z" }];
  }, controller.signal);

  assert.deepEqual(paths, ["/projects/project-aborted/auto-director/runs?limit=20&step_limit=1"]);
  assert.equal(runs.length, 1, "the completed first source remains safe to return when cancellation stops the second request");
});

test("resume selection includes projects after the twentieth and caps HTTP requests at four across both modes", async () => {
  const projects = Array.from({ length: 21 }, (_, index) => ({ id: `project-${index + 1}` }));
  let active = 0;
  let peakActive = 0;
  const requestPaths = [];
  let project20Runs = [];
  const latest = await helper.findLatestActiveRunAcrossProjects(projects, async (project, signal) => {
    const runs = await helper.loadProjectRuns(project, async (path, options) => {
      requestPaths.push(path);
      assert.equal(options.signal, signal, "each mode lookup receives the project's current abort signal");
      active += 1;
      peakActive = Math.max(peakActive, active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active -= 1;
      if (project.id === "project-20" && path.includes("auto-director")) {
        return [{ id: "auto-run-20", status: "PAUSED", updated_at: "2026-12-11T12:00:00Z" }];
      }
      if (project.id === "project-21" && path.includes("auto-director")) {
        return [{ id: "older-auto-run-21", status: "FAILED", updated_at: "2026-12-11T11:00:00Z" }];
      }
      if (project.id === "project-21" && path.includes("author-guided-volume")) {
        return [{ id: "run-21", status: "BLOCKED", updated_at: "2026-12-11T13:00:00Z" }];
      }
      return [];
    }, signal);
    if (project.id === "project-20") project20Runs = runs;
    return runs;
  });

  assert.equal(latest?.projectId, "project-21");
  assert.equal(latest?.id, "run-21");
  assert.equal(latest?.run_mode, "AUTHOR_GUIDED_VOLUME");
  assert.equal(project20Runs[0]?.run_mode, "FULL_AUTO", "Auto Director records without an explicit mode use the correct source fallback");
  assert.equal(requestPaths.length, 42, "both list endpoints are requested for every project");
  assert.ok(requestPaths.includes("/projects/project-21/auto-director/runs?limit=20&step_limit=1"));
  assert.ok(requestPaths.includes("/projects/project-21/author-guided-volume/runs"));
  assert.ok(peakActive <= 4, `HTTP run-list requests peaked at ${peakActive} concurrent requests`);
  assert.match(source, /directorHref\(latest\.projectId, latest\)/, "the selected mode is passed through to the mode-aware destination helper");
  assert.match(source, /selectedRunMode=\{activeRunMode\}/, "the selected mode is also passed to the live showcase");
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

test("the book direction chooser has an accessible group name", () => {
  assert.equal(directionTabsAttribute("role")?.initializer?.getText(sourceFile), '"group"');
  assert.equal(directionTabsAttribute("aria-label")?.initializer?.getText(sourceFile), '"选择整本方向"');
  assert.equal(directionButtonAttribute("type")?.initializer?.getText(sourceFile), '"button"');
});

test("only the selected direction exposes pressed and active states", () => {
  assert.match(source, /const \[directions, setDirections\] = useState<Direction\[\]>\(\[\]\); const \[selected, setSelected\] = useState\(0\)/);
  assert.match(source, /setDirections\(result\.directions \|\| \[\]\); setSelected\(0\); setStep\("directions"\)/);

  for (let selected = 0; selected < 3; selected += 1) {
    let pressedCount = 0;
    for (let index = 0; index < 3; index += 1) {
      const expected = selected === index;
      const pressed = directionButtonRuntime.isPressed(selected, index);
      assert.equal(pressed, expected, `selected=${selected} should expose only index=${selected} as pressed`);
      assert.equal(directionButtonRuntime.activeClass(selected, index), expected ? "active" : "",
        `selected=${selected} should keep the visible active style on the same direction`);
      if (pressed) pressedCount += 1;
    }
    assert.equal(pressedCount, 1, `selected=${selected} should have exactly one pressed direction`);
  }
});

test("choosing a direction updates local selection without starting requests", () => {
  const selectedValues = [];
  const handler = directionButtonRuntime.createClickHandler(2, (index) => { selectedValues.push(index); });
  handler();

  assert.deepEqual(selectedValues, [2]);
  assert.doesNotMatch(directionButtonExpression("onClick"), /api\(|fetch\(|testModel\(|enterPlanning\(/);
});
