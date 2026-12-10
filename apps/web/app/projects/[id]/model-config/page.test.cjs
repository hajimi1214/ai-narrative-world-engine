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
