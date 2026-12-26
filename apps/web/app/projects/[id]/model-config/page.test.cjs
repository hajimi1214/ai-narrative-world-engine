const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "page.tsx"), "utf8");
const sourceFile = ts.createSourceFile("page.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const diagnosticSource = fs.readFileSync(path.join(__dirname, "../../../model-connection-error.ts"), "utf8");
const diagnosticCompiled = ts.transpileModule(diagnosticSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const diagnosticExports = {};
vm.runInNewContext(diagnosticCompiled, { exports: diagnosticExports });

function functionSource(name) {
  let declaration;
  let initializer;
  const visit = (node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) declaration = node;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) {
      initializer = node.initializer;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  if (declaration) return declaration.getText(sourceFile);
  assert.ok(initializer, `${name} should remain a named function for safety checks`);
  return initializer.getText(sourceFile);
}

function generationTestButtons() {
  const buttons = [];
  const visit = (node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const onClick = node.attributes.properties.find((attribute) =>
        ts.isJsxAttribute(attribute) && attribute.name.getText(sourceFile) === "onClick"
      );
      if (onClick?.initializer && ts.isJsxExpression(onClick.initializer)
        && onClick.initializer.expression?.getText(sourceFile) === "testGeneration") {
        const disabled = node.attributes.properties.find((attribute) =>
          ts.isJsxAttribute(attribute) && attribute.name.getText(sourceFile) === "disabled"
        );
        buttons.push({ node, disabled: disabled?.initializer?.getText(sourceFile) || "" });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return buttons;
}

function compileNamedFunction(name, globals = {}) {
  const compiled = ts.transpileModule(`exports.run = ${functionSource(name)};`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(compiled, { exports, modelConnectionFailureDiagnostic: diagnosticExports.modelConnectionFailureDiagnostic, ...globals });
  return exports.run;
}

function compileModelConfigReportDownload(name, globals) {
  const declarations = ["beginReportDownload", "isCurrentReportDownload", name]
    .map((functionName) => functionSource(functionName)).join("\n");
  const compiled = ts.transpileModule(`${declarations}\nexports.run = ${name};`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  globals.exports = {};
  vm.runInNewContext(compiled, globals);
  return globals.exports.run;
}

test("generation connection failures expose only generic error text and safe diagnostics", () => {
  const messages = [];
  const errors = [];
  const format = compileNamedFunction("generationConnectionFailureMessages");
  const result = format({
    detail: {
      code: "MODEL_AUTH_FAILED",
      upstream_status: 401,
      provider_error_code: "invalid_api_key",
      request_id: "req-safe-connection",
      latency_ms: 88,
      provider_error_message: "PRIVATE_PROVIDER_BODY api_key=do-not-show",
      response: "PRIVATE_RESPONSE_BODY",
    },
  });
  messages.push(result.connection);
  errors.push(result.error);

  assert.match(messages[0], /检查本机保存的密钥/);
  assert.match(messages[0], /MODEL_AUTH_FAILED/);
  assert.match(messages[0], /HTTP 401/);
  assert.match(messages[0], /供应商代码 invalid_api_key/);
  assert.match(messages[0], /Request ID req-safe-connection/);
  assert.match(messages[0], /88ms/);
  assert.doesNotMatch(messages[0], /PRIVATE_PROVIDER_BODY|do-not-show|PRIVATE_RESPONSE_BODY/);
  assert.deepEqual(errors, ["生成连接测试失败。"]);
});

test("malformed generation connection failures use generic guidance without throwing", () => {
  const format = compileNamedFunction("generationConnectionFailureMessages");
  for (const detail of [null, undefined, "network failure", { detail: null }, { detail: { code: { secret: true } } }]) {
    assert.deepEqual(JSON.parse(JSON.stringify(format(detail))), {
      connection: "生成连接测试失败。请核对模型服务配置，并依据以下安全诊断排查。",
      error: "生成连接测试失败。",
    });
  }
});

test("persisted connection failures do not expose provider error messages", () => {
  const format = compileNamedFunction("persistedConnectionFailureDiagnostic");
  const result = format({
    error_code: "MODEL_UPSTREAM_ERROR",
    upstream_status: 502,
    provider_error_code: "upstream_failure",
    request_id: "req-persisted",
    elapsed_ms: 91,
    provider_error_message: "PRIVATE_PERSISTED_BODY secret=do-not-show",
  });

  assert.match(result, /MODEL_UPSTREAM_ERROR|HTTP 502|供应商代码 upstream_failure|Request ID req-persisted|91ms/);
  assert.doesNotMatch(result, /PRIVATE_PERSISTED_BODY|do-not-show/);
  assert.match(source, /persistedConnectionFailureDiagnostic\(tidalEchoTest\)/);
  assert.match(source, /persistedConnectionFailureDiagnostic\(priorTest\)/);
});

test("opening the model configuration page only loads state and never starts generation testing", () => {
  const load = functionSource("load");
  assert.match(source, /useEffect\(load, \[params\.id\]\)/, "mount and project changes should call the read-only load path");
  assert.doesNotMatch(load, /test-generation/, "loading configuration must not send a generation test request");
  assert.doesNotMatch(load, /method:\s*["']POST["']/, "loading configuration must not issue a model-generation POST");
});

test("generation testing requires one explicit guarded button action", () => {
  const testGeneration = functionSource("testGeneration");
  const usedGuard = testGeneration.indexOf("if (connectionTestUsed) return;");
  const markUsed = testGeneration.indexOf("setConnectionTestUsed(true)");
  const request = testGeneration.indexOf("/model-config/test-generation");

  assert.ok(usedGuard >= 0, "a previously used configuration must return without retrying");
  assert.ok(markUsed > usedGuard, "the attempt must be consumed after the repeat guard");
  assert.ok(request > markUsed, "the attempt must be marked used before issuing the request");
  assert.equal((testGeneration.match(/\/model-config\/test-generation/g) || []).length, 1, "one click may issue only one generation-test request");
  const buttons = generationTestButtons();
  assert.equal(buttons.length, 2, "each visible generation-test entry point should use the guarded handler");
  assert.match(source, /onClick=\{testGeneration\}/, "the generation test must be bound to a user click");
  assert.doesNotMatch(source, /useEffect\([^)]*testGeneration/, "no lifecycle effect may invoke a generation test");
  for (const { disabled } of buttons) {
    for (const requirement of [
      "saving",
      "connectionTestUsed",
      "config.credentials?.GENERATION?.configured",
      'config.provider === "disabled"',
      "config.base_url",
      "config.shared_model || config.writer_model",
      "providerCapConfirmed",
    ]) {
      assert.ok(disabled.includes(requirement), `generation test button should be disabled without ${requirement}`);
    }
  }
  assert.ok(buttons.some(({ disabled }) => disabled.includes("requiresProviderCapConfirmation(config) && !providerCapConfirmed")),
    "ordinary project generation tests must retain the provider spending-cap confirmation");
  assert.ok(buttons.every(({ disabled }) => disabled.includes("requiresProviderCapConfirmation(config) && !providerCapConfirmed")),
    "both generation-test actions should use the same confirmation predicate");
  assert.match(source, /const \[providerCapConfirmed, setProviderCapConfirmed\] = useState\(false\)/,
    "provider spending-cap confirmation must default to unchecked");
});

test("provider cap confirmation is only required outside frozen experiment workspaces", () => {
  const requiresConfirmation = compileNamedFunction("requiresProviderCapConfirmation");

  assert.equal(requiresConfirmation({}), true);
  assert.equal(requiresConfirmation({ tidal_echo_workspace: true }), false);
  assert.equal(requiresConfirmation({ literary_experiment_workspace: true }), false);
});

test("generation connection test follows the shared model in single-model mode", () => {
  const selectModel = compileNamedFunction("generationTestModel");

  assert.equal(selectModel({ single_model_mode: true, shared_model: "shared-model", writer_model: "writer-model" }), "shared-model");
  assert.equal(selectModel({ single_model_mode: true, shared_model: "", writer_model: "writer-model" }), "writer-model");
  assert.match(functionSource("testGeneration"), /model: generationTestModel\(config\)/,
    "the explicit connection request must use the same model selection rule");
});

test("generation connection test follows the Writer model in per-role mode", () => {
  const selectModel = compileNamedFunction("generationTestModel");

  assert.equal(selectModel({ single_model_mode: false, shared_model: "stale-shared-model", writer_model: "writer-model" }), "writer-model");
});

function compileModelConfigUnmountEffect(globals) {
  let effect;
  const visit = (node) => {
    if (ts.isCallExpression(node) && node.expression.getText(sourceFile) === "useEffect"
      && node.arguments[1]?.getText(sourceFile) === "[]") effect = node.arguments[0];
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  assert.ok(effect, "the page should invalidate pending loads on unmount");
  const compiled = ts.transpileModule(`exports.run = ${effect.getText(sourceFile)};`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  globals.exports = {};
  vm.runInNewContext(compiled, globals);
  return globals.exports.run;
}

function createModelConfigLoadHarness(projectId = "project-a", loadedProjectId = projectId) {
  const requests = [];
  const state = {
    config: { marker: "initial-config" },
    indexStatus: { marker: "initial-index" },
    usage: { marker: "initial-usage" },
    loading: false,
    error: "initial-error",
    connection: "error",
    connectionMessage: "initial-connection-message",
    loadedProjectId,
  };
  const runtime = {
    params: { id: projectId },
    currentProjectId: { current: projectId },
    loadRequestSequence: { current: 0 },
    loadController: { current: null },
    loadedProjectId,
    memoryActionSequence: { current: 0 },
    memoryActionLock: { current: null },
    saveRequestSequence: { current: 0 },
    saveRequestLock: { current: null },
    reportRequestSequence: { current: 0 },
    reportController: { current: null },
    defaults: { provider: "disabled", base_url: "", shared_model: "" },
    Error,
    AbortController,
    Promise,
    setConfig(value) { state.config = typeof value === "function" ? value(state.config) : value; runtime.config = state.config; },
    setGenerationKey() {},
    setEmbeddingKey() {},
    setIndexStatus(value) { state.indexStatus = value; },
    setUsage(value) { state.usage = value; },
    setConnection(value) { state.connection = value; },
    setConnectionMessage(value) { state.connectionMessage = value; },
    setConnectionTestUsed() {},
    setProviderCapConfirmed() {},
    setMessage(value) { state.message = value; },
    setSaving(value) { state.saving = value; },
    setLoading(value) { state.loading = value; },
    setError(value) { state.error = value; },
    setLoadedProjectId(value) { state.loadedProjectId = value; runtime.loadedProjectId = value; },
    api(path, options) {
      const request = deferred();
      requests.push({ path, options, signal: options?.signal, ...request });
      return request.promise;
    },
  };
  runtime.exports = {};
  runtime.isCurrentModelConfigLoad = compileNamedFunction("isCurrentModelConfigLoad");
  runtime.generationTestModel = compileNamedFunction("generationTestModel");
  runtime.persistedConnectionFailureDiagnostic = compileNamedFunction("persistedConnectionFailureDiagnostic", {
      modelConnectionFailureDiagnostic: diagnosticExports.modelConnectionFailureDiagnostic,
  });
  const compiledLoad = ts.transpileModule(`exports.run = ${functionSource("load")};`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  vm.runInNewContext(compiledLoad, runtime);
  runtime.load = runtime.exports.run;
  runtime.unmount = compileModelConfigUnmountEffect(runtime);
  return { runtime, requests, state };
}

function createGenerationTestState() {
  return {
    currentProjectId: { current: "project-a" },
    loadRequestSequence: { current: 1 },
    requests: [],
    connection: "idle",
    connectionMessage: "",
    connectionTestUsed: false,
    error: "",
    message: "",
    saving: false,
  };
}

function createGenerationTestHandler(shared, projectId, options = {}) {
  const globals = {
    params: { id: projectId },
    config: options.config || {
      provider: "openai_compatible",
      base_url: `https://${projectId}.example/v1`,
      shared_model: "shared-model",
      writer_model: "writer-model",
      credentials: { GENERATION: { configured: true } },
      tidal_echo_workspace: false,
    },
    connectionTestUsed: options.connectionTestUsed ?? shared.connectionTestUsed,
    providerCapConfirmed: true,
    currentProjectId: shared.currentProjectId,
    loadRequestSequence: shared.loadRequestSequence,
    isCurrentModelConfigLoad: compileNamedFunction("isCurrentModelConfigLoad"),
    generationTestModel: compileNamedFunction("generationTestModel"),
    requiresProviderCapConfirmation: compileNamedFunction("requiresProviderCapConfirmation"),
    generationConnectionFailureMessages: compileNamedFunction("generationConnectionFailureMessages", {
      modelConnectionFailureDiagnostic: diagnosticExports.modelConnectionFailureDiagnostic,
    }),
    setConnectionTestUsed(value) { shared.connectionTestUsed = value; },
    setSaving(value) { shared.saving = value; },
    setError(value) { shared.error = value; },
    setMessage(value) { shared.message = value; },
    setConnection(value) { shared.connection = value; },
    setConnectionMessage(value) { shared.connectionMessage = value; },
    api(path, requestOptions) {
      const request = deferred();
      shared.requests.push({ path, options: requestOptions, ...request });
      return request.promise;
    },
  };
  return compileNamedFunction("testGeneration", globals);
}

function generationTestSnapshot(shared) {
  return JSON.parse(JSON.stringify({
    connection: shared.connection,
    connectionMessage: shared.connectionMessage,
    connectionTestUsed: shared.connectionTestUsed,
    error: shared.error,
    message: shared.message,
    saving: shared.saving,
  }));
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
  return { promise, resolve, reject };
}

function resolveModelConfigLoad(requests, prefix) {
  const [config, indexStatus, usage] = requests;
  config.resolve({ provider: "disabled", marker: `${prefix}-config` });
  indexStatus.resolve({ marker: `${prefix}-index` });
  usage.resolve({ marker: `${prefix}-usage` });
}

async function flushModelConfigLoad() {
  await new Promise((resolve) => setImmediate(resolve));
}

async function flushUntilModelConfigRequests(requests, count) {
  for (let attempt = 0; requests.length < count && attempt < 10; attempt += 1) await flushModelConfigLoad();
  assert.ok(requests.length >= count, `expected ${count} model-config requests, received ${requests.length}`);
}

function modelConfigLoadSnapshot(state) {
  return JSON.parse(JSON.stringify({
    config: state.config,
    indexStatus: state.indexStatus,
    usage: state.usage,
    error: state.error,
    loading: state.loading,
    connection: state.connection,
    connectionMessage: state.connectionMessage,
    loadedProjectId: state.loadedProjectId,
  }));
}

const reportTelemetry = { summary: { calls: 1 }, recent: [{ id: "synthetic-call" }] };
const reportTraces = [{ id: "synthetic-trace" }];
const reportSpendSummary = {
  schema_version: "tidal-echo-spend-summary.v1",
  available: false,
  token_usage_summary: {
    completeness: "NOT_RECORDED", scope: "recorder_reported_known_recorded_subtotal_only",
    usage_records: 0, unknown_usage_calls: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0,
  },
};
const roadmapEvaluation = {
  status: "READY", summary: { chapters: 1 }, continuity: { timeline_errors: [], quality_errors: [] },
};

function createReportDownloadHarness(projectId = "project-a") {
  const harness = createModelConfigLoadHarness(projectId, projectId);
  const { runtime, requests, state } = harness;
  state.saving = false;
  state.message = "";
  const anchors = [];
  const blobs = [];
  const helperArguments = [];
  runtime.safeModelConfigProjectId = compileNamedFunction("safeModelConfigProjectId");
  runtime.isCurrentModelConfigLoad = compileNamedFunction("isCurrentModelConfigLoad");
  runtime.buildRealModelExecutionReport = (...args) => { helperArguments.push(args); return { kind: "real-report", projectId: args[0] }; };
  runtime.buildEngineeringRoadmapExport = (...args) => { helperArguments.push(args); return { kind: "roadmap", projectId: args[0] }; };
  runtime.Blob = class {
    constructor(parts, options) { this.parts = parts; this.type = options.type; blobs.push(this); }
  };
  runtime.URL = {
    createObjectURL(blob) { return `blob:${blobs.indexOf(blob)}`; },
    revokeObjectURL(url) { state.revokedUrl = url; },
  };
  runtime.document = {
    createElement(tag) {
      const anchor = { tag, href: "", download: "", clicked: false, click() { this.clicked = true; }, remove() {} };
      anchors.push(anchor);
      return anchor;
    },
    body: { appendChild() {} },
  };
  runtime.window = { setTimeout(callback) { callback(); } };
  runtime.downloadRealModelReport = compileModelConfigReportDownload("downloadRealModelReport", runtime);
  runtime.downloadEngineeringRoadmap = compileModelConfigReportDownload("downloadEngineeringRoadmap", runtime);
  return { ...harness, anchors, blobs, helperArguments, beginReport(name) { const start = requests.length; const promise = runtime[name](); return { start, end: requests.length, promise }; } };
}

function resolveReportDownloadRequests(harness, start, end = harness.requests.length) {
  for (const request of harness.requests.slice(start, end)) {
    if (request.path.endsWith("/model-config/usage?limit=200")) request.resolve(reportTelemetry);
    else if (request.path.endsWith("/model-config/spend-summary")) request.resolve(reportSpendSummary);
    else if (request.path.endsWith("/long-form/evaluation")) request.resolve(roadmapEvaluation);
    else if (request.path.endsWith("/execution-traces?limit=200")) request.resolve(reportTraces);
    else assert.fail(`unexpected report download request ${request.path}`);
  }
}

function rejectReportDownloadRequests(harness, start, end = harness.requests.length) {
  const requests = harness.requests.slice(start, end);
  assert.ok(requests.length, "the report export should issue at least one request");
  requests[0].reject(new Error("synthetic report request failure"));
  resolveReportDownloadRequests(harness, start, end);
}

function reportDownloadSnapshot(harness) {
  return JSON.parse(JSON.stringify({
    saving: harness.state.saving,
    message: harness.state.message,
    error: harness.state.error,
    downloads: harness.anchors.map(({ download, clicked }) => ({ download, clicked })),
    helperArguments: harness.helperArguments,
  }));
}

async function switchReportHarnessProject(harness, projectId) {
  harness.runtime.params.id = projectId;
  harness.runtime.currentProjectId.current = projectId;
  const start = harness.requests.length;
  harness.runtime.load();
  resolveModelConfigLoad(harness.requests.slice(start), projectId);
  await flushModelConfigLoad();
}

function compileModelConfigMemoryAction(name, runtime) {
  const declarations = ["beginMemoryAction", "isCurrentMemoryAction", name]
    .map((functionName) => functionSource(functionName)).join("\n");
  const compiled = ts.transpileModule(`${declarations}\nexports.run = ${name};`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  runtime.exports = {};
  vm.runInNewContext(compiled, runtime);
  return runtime.exports.run;
}

function createModelConfigActionHarness(projectId = "project-a") {
  const harness = createModelConfigLoadHarness(projectId, projectId);
  const { runtime, requests, state } = harness;
  state.saving = false;
  state.message = "";
  state.error = "";
  runtime.config = {
    embedding_use_main_connection: false,
    embedding_provider: "openai_compatible",
    embedding_base_url: `https://${projectId}.example/v1`,
    embedding_model: "embedding-model",
    embedding_dimension: 1024,
    provider: "openai_compatible",
    base_url: `https://${projectId}.example/v1`,
  };
  runtime.generationKey = "";
  runtime.embeddingKey = "";
  const testEmbedding = compileModelConfigMemoryAction("testEmbedding", runtime);
  const indexMemories = compileModelConfigMemoryAction("indexMemories", runtime);
  return { ...harness, testEmbedding, indexMemories };
}

async function loadActionProject(harness, projectId) {
  const { runtime, requests } = harness;
  runtime.params.id = projectId;
  runtime.currentProjectId.current = projectId;
  const start = requests.length;
  runtime.load();
  const projectLoads = requests.slice(start, start + 3);
  resolveModelConfigLoad(projectLoads, projectId);
  await flushModelConfigLoad();
  return projectLoads;
}

function modelConfigActionSnapshot(state) {
  return JSON.parse(JSON.stringify({
    config: state.config,
    indexStatus: state.indexStatus,
    message: state.message,
    error: state.error,
    saving: state.saving,
  }));
}

test("a newer model-config load for the same project wins over a late earlier response", async () => {
  const { runtime, requests, state } = createModelConfigLoadHarness();
  runtime.load();
  const earlierRequests = requests.slice(0, 3);
  runtime.load();
  const latestRequests = requests.slice(3, 6);

  assert.ok(earlierRequests.every((request) => request.signal.aborted), "starting a new load should abort the previous request group");
  resolveModelConfigLoad(latestRequests, "latest");
  await flushModelConfigLoad();
  const latestState = modelConfigLoadSnapshot(state);

  resolveModelConfigLoad(earlierRequests, "earlier");
  await flushModelConfigLoad();
  assert.deepEqual(modelConfigLoadSnapshot(state), latestState, "late config, index, usage, error, and loading writes must be ignored");
  assert.equal(state.config.marker, "latest-config");
  assert.equal(state.indexStatus.marker, "latest-index");
  assert.equal(state.usage.marker, "latest-usage");
  assert.equal(state.loading, false);
});

test("switching projects prevents the previous model-config load from replacing current state", async () => {
  const { runtime, requests, state } = createModelConfigLoadHarness("project-a", "project-a");
  runtime.load();
  const projectARequests = requests.slice(0, 3);
  runtime.params.id = "project-b";
  runtime.currentProjectId.current = "project-b";
  runtime.load();
  const projectBRequests = requests.slice(3, 6);

  assert.ok(projectARequests.every((request) => request.signal.aborted));
  assert.ok(projectBRequests.every((request) => request.path.includes("/projects/project-b/")));
  resolveModelConfigLoad(projectBRequests, "project-b");
  await flushModelConfigLoad();
  const projectBState = modelConfigLoadSnapshot(state);

  resolveModelConfigLoad(projectARequests, "project-a-late");
  await flushModelConfigLoad();
  assert.deepEqual(modelConfigLoadSnapshot(state), projectBState);
  assert.equal(state.loadedProjectId, "project-b");
  assert.equal(state.config.marker, "project-b-config");
  assert.equal(state.indexStatus.marker, "project-b-index");
  assert.equal(state.usage.marker, "project-b-usage");
});

test("unmount invalidates late model-config successes and preserves all load state", async () => {
  const { runtime, requests, state } = createModelConfigLoadHarness();
  runtime.load();
  const beforeUnmount = modelConfigLoadSnapshot(state);
  const cleanup = runtime.unmount();
  cleanup();

  assert.ok(requests.every((request) => request.signal.aborted));
  resolveModelConfigLoad(requests, "unmounted-late");
  await flushModelConfigLoad();
  assert.deepEqual(modelConfigLoadSnapshot(state), beforeUnmount);
});

test("unmount ignores a late model-config failure without changing error or loading state", async () => {
  const { runtime, requests, state } = createModelConfigLoadHarness();
  runtime.load();
  const beforeUnmount = modelConfigLoadSnapshot(state);
  const cleanup = runtime.unmount();
  cleanup();

  requests[0].reject(new Error("late failure after unmount"));
  requests[1].resolve({ marker: "late-index" });
  requests[2].resolve({ marker: "late-usage" });
  await flushModelConfigLoad();
  assert.deepEqual(modelConfigLoadSnapshot(state), beforeUnmount);
});

function successfulGenerationResponse(model) {
  return {
    response_matches_expected: true,
    model_id_status: "MATCHED",
    reported_model: model,
    latency_ms: 42,
    usage: { usage_status: "CONFIRMED", total_tokens: 3 },
    response: "连接正常",
  };
}

function switchGenerationTestToProjectB(shared) {
  shared.currentProjectId.current = "project-b";
  shared.loadRequestSequence.current += 1;
  shared.connection = "idle";
  shared.connectionMessage = "B 配置尚未测试";
  shared.connectionTestUsed = false;
  shared.error = "";
  shared.message = "";
  shared.saving = false;
}

test("late project A generation success cannot overwrite B connection state or saving", async () => {
  const shared = createGenerationTestState();
  shared.connectionMessage = "A 配置尚未测试";
  const testProjectA = createGenerationTestHandler(shared, "project-a");
  const pendingProjectA = testProjectA();
  assert.equal(shared.requests.length, 1);
  assert.equal(shared.requests[0].path, "/projects/project-a/model-config/test-generation");
  assert.equal(shared.connection, "checking");
  assert.equal(shared.connectionTestUsed, true, "the one-shot attempt is consumed when the request starts");

  switchGenerationTestToProjectB(shared);
  const testProjectB = createGenerationTestHandler(shared, "project-b");
  const pendingProjectB = testProjectB();
  assert.equal(shared.requests[1].path, "/projects/project-b/model-config/test-generation");
  assert.equal(shared.saving, true, "B's current request owns the saving state");
  const projectBPendingState = generationTestSnapshot(shared);

  shared.requests[0].resolve(successfulGenerationResponse("project-a-model"));
  await pendingProjectA;

  assert.deepEqual(generationTestSnapshot(shared), projectBPendingState,
    "A's late success must not update B's connection, diagnostics, messages, one-shot lock, or saving state");

  shared.requests[1].resolve(successfulGenerationResponse("project-b-model"));
  await pendingProjectB;
  assert.equal(shared.connection, "ready");
  assert.match(shared.connectionMessage, /project-b-model/);
  assert.equal(shared.message, "连接成功：连接正常");
  assert.equal(shared.error, "");
  assert.equal(shared.saving, false);
  assert.equal(shared.connectionTestUsed, true);
});

test("late project A generation failure cannot replace B state or clear B saving", async () => {
  const shared = createGenerationTestState();
  const testProjectA = createGenerationTestHandler(shared, "project-a");
  const pendingProjectA = testProjectA();

  switchGenerationTestToProjectB(shared);
  const testProjectB = createGenerationTestHandler(shared, "project-b");
  const pendingProjectB = testProjectB();
  const projectBPendingState = generationTestSnapshot(shared);

  shared.requests[0].reject({ detail: { code: "A_PRIVATE_FAILURE", provider_error_message: "A private detail" } });
  await pendingProjectA;

  assert.deepEqual(generationTestSnapshot(shared), projectBPendingState,
    "A's late failure and finally must not leak its diagnostic or clear B's pending state");
  assert.doesNotMatch(shared.error, /A_PRIVATE_FAILURE|A private detail/);

  shared.requests[1].reject({ detail: { detail: { code: "MODEL_AUTH_FAILED", upstream_status: 401 } } });
  await pendingProjectB;
  assert.equal(shared.connection, "error");
  assert.equal(shared.error, "生成连接测试失败。");
  assert.match(shared.connectionMessage, /MODEL_AUTH_FAILED/);
  assert.equal(shared.saving, false);
  assert.equal(shared.connectionTestUsed, true);
});

test("a generation configuration's one-shot attempt cannot be submitted again from a refreshed handler", async () => {
  const shared = createGenerationTestState();
  const firstAttempt = createGenerationTestHandler(shared, "project-a");
  const pending = firstAttempt();
  assert.equal(shared.requests.length, 1);

  const rerenderedHandler = createGenerationTestHandler(shared, "project-a", { connectionTestUsed: true });
  await rerenderedHandler();
  assert.equal(shared.requests.length, 1, "the refreshed handler must retain the one-shot guard");

  shared.requests[0].resolve(successfulGenerationResponse("project-a-model"));
  await pending;
});

test("embedding tests single-flight within a project and can be retried after success", async () => {
  const harness = createModelConfigActionHarness();
  const first = harness.testEmbedding();
  const duplicate = harness.testEmbedding();

  assert.equal(harness.requests.length, 1, "same-render repeated calls must issue one embedding POST");
  assert.equal(harness.requests[0].path, "/projects/project-a/model-config/test-embedding");
  assert.equal(harness.state.saving, true);
  harness.requests[0].resolve({ model: "embedding-a", dimension: 768 });
  await Promise.all([first, duplicate]);
  assert.equal(harness.state.config.embedding_dimension, 768);
  assert.equal(harness.state.message, "嵌入连接可用：embedding-a，768 维。");
  assert.equal(harness.state.error, "");
  assert.equal(harness.state.saving, false);

  const retry = harness.testEmbedding();
  assert.equal(harness.requests.length, 2, "a settled action must permit a fresh retry");
  assert.equal(harness.requests[1].path, "/projects/project-a/model-config/test-embedding");
  harness.requests[1].resolve({ model: "embedding-a", dimension: 1024 });
  await retry;
  assert.equal(harness.state.config.embedding_dimension, 1024);
  assert.equal(harness.state.saving, false);
});

test("late project A embedding success cannot change project B config, feedback, or saving", async () => {
  const harness = createModelConfigActionHarness();
  const projectA = harness.testEmbedding();

  await loadActionProject(harness, "project-b");
  const projectB = harness.testEmbedding();
  const projectBPending = modelConfigActionSnapshot(harness.state);
  assert.equal(harness.requests.at(-1).path, "/projects/project-b/model-config/test-embedding");

  harness.requests[0].resolve({ model: "stale-a-model", dimension: 999 });
  await projectA;
  assert.deepEqual(modelConfigActionSnapshot(harness.state), projectBPending,
    "late A success and finally must not mutate B's config, feedback, or saving state");

  harness.requests.at(-1).resolve({ model: "project-b-model", dimension: 512 });
  await projectB;
  assert.equal(harness.state.config.embedding_dimension, 512);
  assert.equal(harness.state.message, "嵌入连接可用：project-b-model，512 维。");
  assert.equal(harness.state.saving, false);
});

test("late project A embedding failure cannot replace project B feedback or clear B saving", async () => {
  const harness = createModelConfigActionHarness();
  const projectA = harness.testEmbedding();

  await loadActionProject(harness, "project-b");
  const projectB = harness.testEmbedding();
  const projectBPending = modelConfigActionSnapshot(harness.state);

  harness.requests[0].reject(new Error("project-a embedding failed"));
  await projectA;
  assert.deepEqual(modelConfigActionSnapshot(harness.state), projectBPending,
    "late A rejection and finally must not leak errors or clear B's pending state");

  harness.requests.at(-1).reject(new Error("project-b embedding failed"));
  await projectB;
  assert.equal(harness.state.error, "project-b embedding failed");
  assert.equal(harness.state.saving, false);
});

test("late project A index POST success neither reports completion nor starts a status read", async () => {
  const harness = createModelConfigActionHarness();
  const projectA = harness.indexMemories(false);

  await loadActionProject(harness, "project-b");
  const projectB = harness.indexMemories(true);
  const projectBPending = modelConfigActionSnapshot(harness.state);
  const requestCountBeforeLatePost = harness.requests.length;

  harness.requests[0].resolve({ indexed: 7, skipped: 2 });
  await projectA;
  assert.deepEqual(modelConfigActionSnapshot(harness.state), projectBPending,
    "late A POST success and finally must preserve B's pending state");
  assert.equal(harness.requests.length, requestCountBeforeLatePost,
    "a stale A POST must not trigger its follow-up status GET");

  harness.requests.at(-1).resolve({ indexed: 3, skipped: 1 });
  await flushUntilModelConfigRequests(harness.requests, requestCountBeforeLatePost + 1);
  const statusRequest = harness.requests.at(-1);
  assert.equal(statusRequest.path, "/projects/project-b/memory-embeddings/status");
  statusRequest.resolve({ ready_count: 3, marker: "project-b-index" });
  await projectB;
  assert.match(harness.state.message, /3 条更新，1 条跳过/);
  assert.equal(harness.state.indexStatus.marker, "project-b-index");
  assert.equal(harness.state.saving, false);
});

test("late project A index status GET cannot overwrite project B index status or saving", async () => {
  const harness = createModelConfigActionHarness();
  const projectA = harness.indexMemories(false);
  harness.requests[0].resolve({ indexed: 4, skipped: 0 });
  await flushUntilModelConfigRequests(harness.requests, 2);
  const projectAStatus = harness.requests[1];
  assert.equal(projectAStatus.path, "/projects/project-a/memory-embeddings/status");

  await loadActionProject(harness, "project-b");
  const projectB = harness.indexMemories(true);
  const projectBPending = modelConfigActionSnapshot(harness.state);
  projectAStatus.resolve({ ready_count: 400, marker: "stale-project-a-status" });
  await projectA;
  assert.deepEqual(modelConfigActionSnapshot(harness.state), projectBPending,
    "late A status success and finally must not update B's indexStatus, feedback, or saving");

  const projectBPost = harness.requests.find((request) => request.path === "/projects/project-b/memory-embeddings/rebuild");
  assert.ok(projectBPost, "B's rebuild POST should be present");
  const statusRequestCount = harness.requests.length + 1;
  projectBPost.resolve({ indexed: 2, skipped: 1 });
  await flushUntilModelConfigRequests(harness.requests, statusRequestCount);
  const projectBStatus = harness.requests.at(-1);
  projectBStatus.resolve({ ready_count: 2, marker: "project-b-status" });
  await projectB;
  assert.equal(harness.state.indexStatus.marker, "project-b-status");
  assert.equal(harness.state.saving, false);
});

test("a failed memory index action releases its lock and a fresh retry updates current status", async () => {
  const harness = createModelConfigActionHarness();
  const failed = harness.indexMemories(false);
  assert.equal(harness.requests.length, 1);
  harness.requests[0].reject(new Error("synthetic index failure"));
  await failed;
  assert.equal(harness.state.error, "synthetic index failure");
  assert.equal(harness.state.saving, false);

  const retry = harness.indexMemories(false);
  assert.equal(harness.requests.length, 2, "a settled failed action must allow exactly one new POST");
  harness.requests[1].resolve({ indexed: 1, skipped: 0 });
  await flushUntilModelConfigRequests(harness.requests, 3);
  assert.equal(harness.requests.length, 3, "the retry performs one current-project status read");
  harness.requests[2].resolve({ ready_count: 1, marker: "retried-status" });
  await retry;
  assert.equal(harness.state.error, "");
  assert.equal(harness.state.indexStatus.marker, "retried-status");
  assert.equal(harness.state.saving, false);
});

function createModelConfigSaveHarness(options = {}) {
  const harness = createModelConfigLoadHarness();
  const { runtime, requests, state } = harness;
  Object.assign(state, {
    config: {
      provider: "openai_compatible",
      base_url: "https://project-a.example/v1",
      writer_model: "synthetic-writer",
      embedding_dimension: "768",
      memory_semantic_min_similarity: "",
      credentials: { GENERATION: { configured: true } },
      tidal_echo_workspace: options.workspace ?? false,
    },
    generationKey: "synthetic-generation-token",
    embeddingKey: "synthetic-embedding-token",
    connection: "ready",
    connectionMessage: "previous connection",
    saving: false,
    message: "previous message",
    error: "previous error",
  });
  Object.assign(runtime, {
    config: state.config,
    generationKey: state.generationKey,
    embeddingKey: state.embeddingKey,
    connectionTestUsed: options.connectionTestUsed ?? false,
    setGenerationKey(value) { state.generationKey = value; runtime.generationKey = value; },
    setEmbeddingKey(value) { state.embeddingKey = value; runtime.embeddingKey = value; },
    setConnectionTestUsed(value) { runtime.connectionTestUsed = value; },
  });
  const declarations = ["buildModelConfigWritePayload", "isCurrentConfigSave", "save"]
    .map((name) => functionSource(name)).join("\n");
  const compiled = ts.transpileModule(`const editableConfigFields = ${functionSource("editableConfigFields")};\n${declarations}\nexports.run = save;`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  runtime.exports = {};
  vm.runInNewContext(compiled, runtime);
  const save = runtime.exports.run;
  return { ...harness, submit: () => save({ preventDefault() {} }) };
}

function modelConfigSaveSnapshot(state) {
  return JSON.parse(JSON.stringify({
    ...modelConfigActionSnapshot(state),
    generationKey: state.generationKey,
    embeddingKey: state.embeddingKey,
    connection: state.connection,
    connectionMessage: state.connectionMessage,
  }));
}

test("model-config save is single-flight and preserves current success behavior", async () => {
  const harness = createModelConfigSaveHarness();
  const pending = harness.submit();
  const duplicate = harness.submit();
  const put = harness.requests[0];
  assert.equal(put.path, "/projects/project-a/model-config");
  assert.equal(put.options.method, "PUT");
  assert.equal(harness.requests.filter((request) => request.options?.method === "PUT").length, 1);
  assert.deepEqual(JSON.parse(put.options.body), {
    provider: "openai_compatible",
    base_url: "https://project-a.example/v1",
    writer_model: "synthetic-writer",
    embedding_dimension: 768,
    memory_semantic_min_similarity: null,
    api_key: "synthetic-generation-token",
    embedding_api_key: "synthetic-embedding-token",
  });
  put.resolve({ writer_model: "saved-writer", embedding_dimension: 768 });
  await Promise.all([pending, duplicate]);
  assert.deepEqual([harness.state.generationKey, harness.state.embeddingKey], ["", ""]);
  assert.deepEqual([harness.state.connection, harness.state.connectionMessage], [
    "idle", "配置已保存，尚未发送连接测试请求。",
  ]);
  assert.equal(harness.state.message, "配置已保存。密钥不会再次显示。");
  assert.equal(harness.state.error, "");
  assert.equal(harness.state.saving, false);
  assert.equal(harness.requests[1].path, "/projects/project-a/memory-embeddings/status");
  harness.requests[1].resolve({ marker: "saved-index" });
  await flushModelConfigLoad();
  assert.equal(harness.state.indexStatus.marker, "saved-index");
});

test("current model-config save preserves an already tested connection", async () => {
  const harness = createModelConfigSaveHarness({ connectionTestUsed: true });
  const pending = harness.submit();
  harness.requests[0].resolve({ writer_model: "saved-writer" });
  await pending;
  assert.deepEqual([harness.state.connection, harness.state.connectionMessage], ["ready", "previous connection"]);
  harness.requests[1].resolve({ ready_count: 1 });
  await flushModelConfigLoad();
});

test("a failed model-config save preserves editable values and permits one fresh retry", async () => {
  const harness = createModelConfigSaveHarness();
  const before = modelConfigSaveSnapshot(harness.state);
  const failed = harness.submit();
  harness.requests[0].reject(new Error("synthetic save failure"));
  await failed;
  assert.equal(harness.state.error, "synthetic save failure");
  assert.equal(harness.state.saving, false);
  assert.deepEqual([harness.state.config, harness.state.generationKey, harness.state.embeddingKey], [
    before.config, before.generationKey, before.embeddingKey,
  ]);
  const retry = harness.submit();
  const duplicate = harness.submit();
  assert.equal(harness.requests.length, 2, "settling a failed save permits exactly one new PUT");
  harness.requests[1].resolve({ writer_model: "retry-saved" });
  await Promise.all([retry, duplicate]);
  assert.equal(harness.state.error, "");
  assert.equal(harness.state.message, "配置已保存。密钥不会再次显示。");
  harness.requests[2].resolve({ ready_count: 2 });
  await flushModelConfigLoad();
});

for (const outcome of ["success", "failure"]) {
  test(`late A save ${outcome} cannot mutate the active A→B→A save`, async () => {
    const harness = createModelConfigSaveHarness();
    const staleSave = harness.submit();
    await loadActionProject(harness, "project-b");
    await loadActionProject(harness, "project-a");
    const currentSave = harness.submit();
    const currentPut = harness.requests.at(-1);
    const currentLock = harness.runtime.saveRequestLock.current;
    const pendingState = modelConfigSaveSnapshot(harness.state);
    assert.equal(currentPut.path, "/projects/project-a/model-config");
    assert.equal(currentPut.options.method, "PUT");

    if (outcome === "success") harness.requests[0].resolve({ writer_model: "stale-project-a" });
    else harness.requests[0].reject(new Error("stale project-a failure"));
    await staleSave;
    assert.deepEqual(modelConfigSaveSnapshot(harness.state), pendingState);
    assert.equal(harness.runtime.saveRequestLock.current, currentLock, "old finally cannot release the newer save lock");
    const duplicate = harness.submit();
    assert.equal(harness.requests.at(-1), currentPut, "stale finally cannot unlock a duplicate current PUT");

    currentPut.resolve({ writer_model: "current-project-saved" });
    await Promise.all([currentSave, duplicate]);
    assert.equal(harness.requests.at(-1).path, "/projects/project-a/memory-embeddings/status");
    harness.requests.at(-1).resolve({ ready_count: 1 });
    await flushModelConfigLoad();
  });
}

test("a post-save memory-status response is ignored after the project leaves and returns", async () => {
  const harness = createModelConfigSaveHarness();
  const firstSave = harness.submit();
  harness.requests[0].resolve({ writer_model: "first-saved" });
  await firstSave;
  const oldStatus = harness.requests[1];
  assert.equal(oldStatus.path, "/projects/project-a/memory-embeddings/status");

  await loadActionProject(harness, "project-b");
  await loadActionProject(harness, "project-a");
  const currentSave = harness.submit();
  const currentPut = harness.requests.at(-1);
  const currentState = modelConfigSaveSnapshot(harness.state);
  oldStatus.resolve({ marker: "stale-project-a-index" });
  await flushModelConfigLoad();
  assert.deepEqual(modelConfigSaveSnapshot(harness.state), currentState);
  currentPut.reject(new Error("current save failed"));
  await currentSave;
});

test("model-config export project IDs are safe and fall back when empty", () => {
  const safeProjectId = compileNamedFunction("safeModelConfigProjectId");

  assert.equal(safeProjectId("my project/海岸"), "my-project");
  assert.equal(safeProjectId("../潮汐回声?"), "project");
  assert.equal(safeProjectId(""), "project");
});

test("model-config evidence exports include the safe project ID without changing request or JSON data", async () => {
  const telemetry = { summary: { calls: 2 }, recent: [{ id: "synthetic-call" }] };
  const traces = [{ id: "synthetic-trace" }];
  const spendSummary = {
    schema_version: "tidal-echo-spend-summary.v1",
    available: false,
    token_usage_summary: {
      completeness: "NOT_RECORDED",
      scope: "recorder_reported_known_recorded_subtotal_only",
      usage_records: 0,
      unknown_usage_calls: 0,
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
    },
  };
  const evaluation = {
    status: "READY",
    summary: { chapters: 2 },
    continuity: { timeline_errors: [], quality_errors: [] },
  };
  const report = { marker: "synthetic-real-model-report", telemetry, traces, spendSummary };
  const roadmap = { marker: "synthetic-engineering-roadmap", evaluation, traces };
  const exportCases = [
    {
      name: "downloadRealModelReport",
      output: report,
      expectedCalls(projectId) {
        return [
          `/projects/${projectId}/model-config/usage?limit=200`,
          `/projects/${projectId}/execution-traces?limit=200`,
          `/projects/${projectId}/model-config/spend-summary`,
        ];
      },
      expectedArguments(projectId) { return [projectId, telemetry, traces, spendSummary]; },
      expectedFilename(projectId, date) { return `real-model-execution-report-${projectId}-${date}.json`; },
    },
    {
      name: "downloadEngineeringRoadmap",
      output: roadmap,
      expectedCalls(projectId) {
        return [
          `/projects/${projectId}/long-form/evaluation`,
          `/projects/${projectId}/execution-traces?limit=200`,
        ];
      },
      expectedArguments(projectId) { return [projectId, evaluation, traces]; },
      expectedFilename(projectId, date) { return `engineering-upgrade-evidence-${projectId}-${date}.json`; },
    },
  ];

  for (const project of [
    { id: "my project/海岸", safeId: "my-project" },
    { id: "other project", safeId: "other-project" },
  ]) {
    for (const scenario of exportCases) {
      const requests = [];
      const helperArguments = [];
      const blobs = [];
      const anchors = [];
      const messages = [];
      const errors = [];
      const state = { saving: false };
      const compiledExport = compileModelConfigReportDownload(scenario.name, {
        params: { id: project.id },
        currentProjectId: { current: project.id },
        loadRequestSequence: { current: 0 },
        reportRequestSequence: { current: 0 },
        reportController: { current: null },
        AbortController,
        isCurrentModelConfigLoad: compileNamedFunction("isCurrentModelConfigLoad"),
        safeModelConfigProjectId: compileNamedFunction("safeModelConfigProjectId"),
        api(path) {
          requests.push(path);
          const responses = {
            [`/projects/${project.id}/model-config/usage?limit=200`]: telemetry,
            [`/projects/${project.id}/execution-traces?limit=200`]: traces,
            [`/projects/${project.id}/model-config/spend-summary`]: spendSummary,
            [`/projects/${project.id}/long-form/evaluation`]: evaluation,
          };
          return Promise.resolve(responses[path]);
        },
        buildRealModelExecutionReport(...args) { helperArguments.push(args); return report; },
        buildEngineeringRoadmapExport(...args) { helperArguments.push(args); return roadmap; },
        Blob: class {
          constructor(parts, options) { this.parts = parts; this.type = options.type; blobs.push(this); }
        },
        URL: {
          createObjectURL(blob) { return `blob:${blobs.indexOf(blob)}`; },
          revokeObjectURL() {},
        },
        document: {
          createElement(tag) {
            const anchor = { tag, href: "", download: "", clicked: false, click() { this.clicked = true; }, remove() {} };
            anchors.push(anchor);
            return anchor;
          },
          body: { appendChild() {} },
        },
        window: { setTimeout(callback) { callback(); } },
        setSaving(value) { state.saving = value; },
        setError(value) { errors.push(value); },
        setMessage(value) { messages.push(value); },
      });

      await compiledExport();

      const expectedDate = new Date().toISOString().slice(0, 10);
      assert.deepEqual(requests, scenario.expectedCalls(project.id), `${scenario.name} preserves its API paths`);
      assert.deepEqual(JSON.parse(JSON.stringify(helperArguments)), [scenario.expectedArguments(project.id)], `${scenario.name} passes the original evidence through`);
      assert.equal(anchors.length, 1);
      assert.equal(anchors[0].download, scenario.expectedFilename(project.safeId, expectedDate));
      assert.equal(anchors[0].clicked, true);
      assert.equal(blobs.length, 1);
      assert.equal(blobs[0].type, "application/json;charset=utf-8");
      assert.deepEqual(JSON.parse(blobs[0].parts[0]), scenario.output, `${scenario.name} keeps the generated JSON unchanged`);
      assert.equal(state.saving, false);
      assert.equal(errors.at(-1), "");
      assert.notEqual(
        scenario.expectedFilename("my-project", expectedDate),
        scenario.expectedFilename("other-project", expectedDate),
        "separate projects should receive distinguishable download filenames",
      );
    }
  }
});

for (const name of ["downloadRealModelReport", "downloadEngineeringRoadmap"]) {
  for (const outcome of ["success", "failure"]) {
    test(`late project A ${name} ${outcome} cannot affect project B report state`, async () => {
      const harness = createReportDownloadHarness();
      const stale = harness.beginReport(name);
      await switchReportHarnessProject(harness, "project-b");
      assert.ok(harness.requests.slice(stale.start, stale.end).every(({ signal }) => signal?.aborted),
        "switching projects should abort the old report requests");

      const current = harness.beginReport(name);
      assert.ok(harness.requests.slice(current.start).every(({ path }) => path.startsWith("/projects/project-b/")),
        "the current export should use project B endpoints");
      const pendingState = reportDownloadSnapshot(harness);

      if (outcome === "success") resolveReportDownloadRequests(harness, stale.start, stale.end);
      else rejectReportDownloadRequests(harness, stale.start, stale.end);
      await stale.promise;
      assert.deepEqual(reportDownloadSnapshot(harness), pendingState,
        "the stale report must not download, replace feedback, or clear project B's saving state");

      resolveReportDownloadRequests(harness, current.start, current.end);
      await current.promise;
      assert.equal(harness.state.saving, false);
      assert.equal(harness.anchors.length, 1);
      assert.match(harness.anchors[0].download, /project-b-/);
    });
  }
}

test("a project A report remains stale after switching A to B and back to A", async () => {
  const harness = createReportDownloadHarness();
  const stale = harness.beginReport("downloadRealModelReport");
  await switchReportHarnessProject(harness, "project-b");
  await switchReportHarnessProject(harness, "project-a");

  const current = harness.beginReport("downloadEngineeringRoadmap");
  const pendingState = reportDownloadSnapshot(harness);
  assert.ok(harness.requests.slice(stale.start, stale.end).every(({ signal }) => signal?.aborted),
    "both project transitions should invalidate the original report request");

  resolveReportDownloadRequests(harness, stale.start, stale.end);
  await stale.promise;
  assert.deepEqual(reportDownloadSnapshot(harness), pendingState,
    "matching the project ID again must not revive a request from the previous load generation");

  resolveReportDownloadRequests(harness, current.start, current.end);
  await current.promise;
  assert.equal(harness.anchors.length, 1);
  assert.match(harness.anchors[0].download, /engineering-upgrade-evidence-project-a-/);
  assert.equal(harness.state.saving, false);
});

for (const [name, outcome] of [
  ["downloadRealModelReport", "success"],
  ["downloadEngineeringRoadmap", "failure"],
]) {
  test(`unmounted ${name} ignores a late ${outcome} response`, async () => {
    const harness = createReportDownloadHarness();
    const pending = harness.beginReport(name);
    const pendingState = reportDownloadSnapshot(harness);

    const cleanup = harness.runtime.unmount();
    cleanup();
    assert.ok(harness.requests.slice(pending.start).every(({ signal }) => signal?.aborted),
      "unmount should abort report requests");
    if (outcome === "success") resolveReportDownloadRequests(harness, pending.start, pending.end);
    else rejectReportDownloadRequests(harness, pending.start, pending.end);
    await pending.promise;

    assert.deepEqual(reportDownloadSnapshot(harness), pendingState,
      "a late response after unmount must not create a download or update component state");
  });
}

test("a stale same-project report failure cannot clear feedback or saving for the newer export", async () => {
  const harness = createReportDownloadHarness();
  const stale = harness.beginReport("downloadRealModelReport");
  const current = harness.beginReport("downloadEngineeringRoadmap");
  const pendingState = reportDownloadSnapshot(harness);
  assert.ok(harness.requests.slice(stale.start, stale.end).every(({ signal }) => signal?.aborted),
    "starting a newer report should abort the earlier report requests");

  rejectReportDownloadRequests(harness, stale.start, stale.end);
  await stale.promise;
  assert.deepEqual(reportDownloadSnapshot(harness), pendingState,
    "the stale failure and finally must not replace current feedback or clear saving");

  resolveReportDownloadRequests(harness, current.start, current.end);
  await current.promise;
  assert.equal(harness.anchors.length, 1);
  assert.match(harness.anchors[0].download, /engineering-upgrade-evidence-project-a-/);
  assert.equal(harness.state.saving, false);
});
