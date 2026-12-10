const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "model-connection-error.ts"), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(compiled, { exports: helper });

test("authentication failures provide actionable guidance and safe diagnostic identifiers", () => {
  const result = helper.modelConnectionFailureDiagnostic({
    detail: {
      code: "MODEL_AUTH_FAILED",
      upstream_status: 401,
      provider_error_code: "invalid_api_key",
      request_id: "req-auth-42",
      latency_ms: 127,
    },
  });

  assert.match(result, /检查本机保存的密钥/);
  assert.match(result, /模型权限/);
  assert.match(result, /Base URL/);
  assert.match(result, /MODEL_AUTH_FAILED/);
  assert.match(result, /HTTP 401/);
  assert.match(result, /供应商代码 invalid_api_key/);
  assert.match(result, /Request ID req-auth-42/);
  assert.match(result, /127ms/);
});

test("rate-limit failures explain that the connection test will not retry", () => {
  const result = helper.modelConnectionFailureDiagnostic({
    detail: { code: "MODEL_RATE_LIMITED", upstream_status: 429 },
  });

  assert.match(result, /服务商暂时限流/);
  assert.match(result, /不会自动重试/);
  assert.match(result, /MODEL_RATE_LIMITED/);
  assert.match(result, /HTTP 429/);
});

test("only whitelisted diagnostics are shown and arbitrary provider detail is omitted", () => {
  const result = helper.modelConnectionFailureDiagnostic({
    detail: {
      code: "MODEL_UPSTREAM_ERROR",
      upstream_status: 502,
      provider_error_code: "upstream_failure",
      request_id: "req-safe-5",
      provider_error_message: "PRIVATE_PROVIDER_BODY api_key=do-not-show",
      response: "PRIVATE_RESPONSE_BODY",
      arbitrary: { secret: "PRIVATE_NESTED_VALUE" },
    },
  });

  assert.match(result, /模型服务配置/);
  assert.match(result, /MODEL_UPSTREAM_ERROR/);
  assert.match(result, /HTTP 502/);
  assert.match(result, /供应商代码 upstream_failure/);
  assert.match(result, /Request ID req-safe-5/);
  assert.doesNotMatch(result, /PRIVATE_PROVIDER_BODY|do-not-show|PRIVATE_RESPONSE_BODY|PRIVATE_NESTED_VALUE|arbitrary/);
});

test("malformed error payloads return generic safe guidance without throwing", () => {
  const generic = "请核对模型服务配置，并依据以下安全诊断排查。";
  for (const detail of [
    null,
    undefined,
    "unexpected error",
    502,
    [],
    {},
    { detail: null },
    { detail: [] },
    { detail: { code: { private: true }, upstream_status: "401", provider_error_code: {}, request_id: "bad id" } },
  ]) {
    assert.equal(helper.modelConnectionFailureDiagnostic(detail), generic);
  }
});
