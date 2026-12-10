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
  assert.ok(buttons.some(({ disabled }) => disabled.includes("!config.tidal_echo_workspace && !providerCapConfirmed")),
    "non-workspace generation tests must require explicit provider spending-cap confirmation");
  assert.match(source, /const \[providerCapConfirmed, setProviderCapConfirmed\] = useState\(false\)/,
    "provider spending-cap confirmation must default to unchecked");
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
    defaults: { provider: "disabled", base_url: "", shared_model: "" },
    AbortController,
    Promise,
    setConfig(value) { state.config = value; },
    setGenerationKey() {},
    setEmbeddingKey() {},
    setIndexStatus(value) { state.indexStatus = value; },
    setUsage(value) { state.usage = value; },
    setConnection(value) { state.connection = value; },
    setConnectionMessage(value) { state.connectionMessage = value; },
    setConnectionTestUsed() {},
    setProviderCapConfirmed() {},
    setMessage() {},
    setSaving(value) { state.saving = value; },
    setLoading(value) { state.loading = value; },
    setError(value) { state.error = value; },
    setLoadedProjectId(value) { state.loadedProjectId = value; runtime.loadedProjectId = value; },
    api(path, options) {
      const request = deferred();
      requests.push({ path, signal: options.signal, ...request });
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
