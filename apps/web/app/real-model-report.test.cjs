const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "real-model-report.ts"), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(compiled, { exports: helper });

const build = helper.buildRealModelExecutionReport;

const spendSummaryFixture = (overrides = {}) => ({
  schema_version: "tidal-echo-spend-summary.v1",
  available: true,
  reason_code: null,
  read_at: "2026-12-09T08:00:00Z",
  currency: "CNY",
  control_status: "USAGE_UNKNOWN",
  limit_cny: 20,
  estimated_spend_cny: 18,
  reserved_spend_cny: 1.5,
  remaining_cny: 0.5,
  unknown_usage_reservation_held: true,
  unknown_usage_calls: 1,
  in_flight_call_count: 0,
  previous_spend_reconciled: false,
  provider_account_limit_changed: false,
  price_schedule_as_of: "2026-12-08T00:00:00Z",
  price_schedule_fresh: true,
  cost_basis: "PEAK_PUBLISHED_CNY_RATE_WITH_PADDED_PROMPT_ESTIMATE",
  provider_billed_cost_status: "CONFIRMED",
  token_usage_summary: {
    prompt_tokens: 1200,
    completion_tokens: 800,
    total_tokens: 2000,
    usage_records: 2,
    unknown_usage_calls: 1,
    completeness: "UNKNOWN",
    scope: "recorder_reported_known_recorded_subtotal_only",
  },
  authorization_id: "PRIVATE_AUTHORIZATION_ID",
  authorization_reference: "PRIVATE_AUTHORIZATION_REFERENCE",
  base_url: "PRIVATE_BASE_URL",
  model_id: "PRIVATE_MODEL_ID",
  api_key: "PRIVATE_API_KEY",
  request_id: "PRIVATE_REQUEST_ID",
  prompt: "PRIVATE_PROMPT",
  ledger_path: "PRIVATE_LEDGER_PATH",
  capability_calls: [{ id: "PRIVATE_CALL_ID", actual_billed_cost_cny: 0.04 }],
  ...overrides,
});

const unavailableSpendSummary = () => ({
  schema_version: "tidal-echo-spend-summary.v1",
  available: false,
  reason_code: "WORKSPACE_NOT_CONFIGURED",
  currency: null,
  limit_cny: null,
  estimated_spend_cny: null,
  reserved_spend_cny: null,
  remaining_cny: null,
  provider_billed_cost_status: "UNKNOWN",
  token_usage_summary: {
    prompt_tokens: 0,
    completion_tokens: 0,
    total_tokens: 0,
    usage_records: 0,
    unknown_usage_calls: 0,
    completeness: "UNKNOWN",
    scope: "recorder_reported_known_recorded_subtotal_only",
  },
});

const usageFixture = () => ({
  summary: {
    WRITER: {
      calls: 4,
      succeeded: 3,
      failed: 1,
      blocked: 0,
      latency_ms_avg: 1250,
      latency_ms_total: 5000,
      last_error: "MODEL_TIMEOUT",
      provider: "PRIVATE_PROVIDER_EXTRA",
      model: "PRIVATE_MODEL_EXTRA",
      prompt: "PRIVATE_PROMPT_EXTRA",
      request_id: "PRIVATE_REQUEST_ID_EXTRA",
      api_key: "PRIVATE_API_KEY_EXTRA",
      raw: { token_usage: 456, provider_billed_cost: 1.25 },
    },
    CRITIC: {
      calls: 0,
      succeeded: 0,
      failed: 0,
      blocked: 0,
      latency_ms_avg: 0,
      latency_ms_total: 0,
      last_error: null,
    },
  },
  recent: [{ id: "PRIVATE_USAGE_TRACE_ID", request_id: "PRIVATE_USAGE_REQUEST_ID", prompt: "PRIVATE_USAGE_PROMPT" }],
  api_key: "PRIVATE_USAGE_API_KEY",
});

const traceFixture = (overrides = {}) => ({
  id: "PRIVATE_TRACE_ID",
  project_id: "PRIVATE_PROJECT_ID",
  stage: "WRITER",
  status: "SUCCEEDED",
  provider: "openai_compatible",
  model: "deepseek-fiction-fixture",
  reported_model: "provider-model-fixture-v2",
  latency_ms: 1250,
  error_code: null,
  upstream_status: null,
  attempt_number: 1,
  created_at: "2026-12-09T08:00:00Z",
  retryable: false,
  repairable: false,
  request_id: "PRIVATE_REQUEST_ID",
  prompt: "PRIVATE_PROMPT",
  messages: ["PRIVATE_MESSAGES"],
  validation_report: { output: "PRIVATE_VALIDATION" },
  token_usage: { total_tokens: 900 },
  provider_billed_cost: 0.03,
  ...overrides,
});

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

test("report declares schema, independent reads, and the bounded trace sample", () => {
  const result = build("project-tidal-echo", usageFixture(), [traceFixture()], spendSummaryFixture());

  assert.equal(result.schema_version, "real-model-execution-report.v1");
  assert.equal(result.project_id, "project-tidal-echo");
  assert.equal(result.consistency, "independent_api_reads");
  assert.equal(result.scope, "most_recent_up_to_200_traces");
  assert.ok(Number.isFinite(Date.parse(result.exported_at)));
});

test("aggregate usage summary keeps only documented fields and preserves zero boundaries", () => {
  const result = build("project-tidal-echo", usageFixture(), [], spendSummaryFixture());

  assert.deepEqual(JSON.parse(JSON.stringify(result.api_summary)), {
    WRITER: {
      calls: 4,
      succeeded: 3,
      failed: 1,
      blocked: 0,
      latency_ms_avg: 1250,
      latency_ms_total: 5000,
      last_error: "MODEL_TIMEOUT",
    },
    CRITIC: {
      calls: 0,
      succeeded: 0,
      failed: 0,
      blocked: 0,
      latency_ms_avg: 0,
      latency_ms_total: 0,
      last_error: null,
    },
  });
});

test("execution traces use an explicit metadata allowlist, excluding identifiers and payloads", () => {
  const traces = [
    traceFixture(),
    traceFixture({
      stage: "CRITIC",
      status: "FAILED",
      provider: null,
      model: null,
      latency_ms: 0,
      error_code: "MODEL_UPSTREAM_ERROR",
      upstream_status: 503,
      attempt_number: 3,
      retryable: true,
      repairable: false,
      created_at: null,
    }),
  ];
  const result = build("project-tidal-echo", usageFixture(), traces, spendSummaryFixture());

  assert.deepEqual(JSON.parse(JSON.stringify(result.traces)), traces.map((trace) => ({
    stage: trace.stage,
    status: trace.status,
    provider: trace.provider,
    model: trace.model,
    reported_model: trace.reported_model,
    latency_ms: trace.latency_ms,
    error_code: trace.error_code,
    upstream_status: trace.upstream_status,
    attempt_number: trace.attempt_number,
    created_at: trace.created_at,
    retryable: trace.retryable,
    repairable: trace.repairable,
  })));
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_/);
  assert.doesNotMatch(JSON.stringify(result), /"validation_report"|"total_tokens"|"actual_billed_cost"/);
  assert.doesNotMatch(JSON.stringify(result), /900|0\.03/);
});

test("report includes Recorder token totals and distinguishes an incomplete subtotal", () => {
  const result = build("project-tidal-echo", usageFixture(), [traceFixture()], spendSummaryFixture());

  assert.deepEqual(JSON.parse(JSON.stringify(result.token_usage)), {
    completeness: "UNKNOWN",
    usage_records: 2,
    unknown_usage_calls: 1,
    prompt_tokens: 1200,
    completion_tokens: 800,
    reported_total_tokens: 2000,
    total_tokens_basis: "recorded_subtotal_incomplete",
    scope: "recorder_reported_known_recorded_subtotal_only",
  });
  assert.equal(result.provider_billed_cost_status, "UNKNOWN");
});

test("unknown token completeness is explicit and sensitive spend fields stay excluded", () => {
  const result = build("project-tidal-echo", usageFixture(), [], spendSummaryFixture({
    token_usage_summary: {
      prompt_tokens: 12,
      completion_tokens: 8,
      total_tokens: 20,
      usage_records: 1,
      unknown_usage_calls: 3,
      completeness: "UNKNOWN",
      api_key: "PRIVATE_TOKEN_API_KEY",
      request_id: "PRIVATE_TOKEN_REQUEST_ID",
    },
  }));

  assert.equal(result.token_usage.total_tokens_basis, "recorded_subtotal_incomplete");
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_TOKEN_/);
});

test("confirmed token completeness marks the reported total as complete recorded usage", () => {
  const result = build("project-tidal-echo", usageFixture(), [], spendSummaryFixture({
    token_usage_summary: {
      prompt_tokens: 1200,
      completion_tokens: 800,
      total_tokens: 2000,
      usage_records: 2,
      unknown_usage_calls: 0,
      completeness: "CONFIRMED",
      scope: "recorder_reported_known_recorded_subtotal_only",
    },
  }));

  assert.equal(result.token_usage.completeness, "CONFIRMED");
  assert.equal(result.token_usage.reported_total_tokens, 2000);
  assert.equal(result.token_usage.total_tokens_basis, "recorded_usage_complete");
});

test("Recorder spend summary preserves estimate, unknown reserve, and remaining allowance without exporting raw details", () => {
  const result = build("project-tidal-echo", usageFixture(), [], spendSummaryFixture());

  assert.deepEqual(JSON.parse(JSON.stringify(result.spend_gate_summary)), {
    schema_version: "tidal-echo-spend-summary.v1",
    available: true,
    reason_code: null,
    read_at: "2026-12-09T08:00:00Z",
    currency: "CNY",
    control_status: "USAGE_UNKNOWN",
    limit_cny: 20,
    estimated_spend_cny: 18,
    reserved_spend_cny: 1.5,
    remaining_cny: 0.5,
    unknown_usage_reservation_held: true,
    unknown_usage_calls: 1,
    in_flight_call_count: 0,
    previous_spend_reconciled: false,
    provider_account_limit_changed: false,
    price_schedule_as_of: "2026-12-08T00:00:00Z",
    price_schedule_fresh: true,
    cost_basis: "PEAK_PUBLISHED_CNY_RATE_WITH_PADDED_PROMPT_ESTIMATE",
    provider_billed_cost_status: "UNKNOWN",
    interpretation: {
      estimates_and_reservations: "local_recorder_spend_gate_not_supplier_invoice",
      unknown_usage_reservation_included_in_remaining: true,
      authorizes_future_requests: false,
    },
  });
  assert.equal(result.provider_billed_cost_status, "UNKNOWN");
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_/);
  assert.doesNotMatch(JSON.stringify(result), /0\.04/);
});

test("an unavailable Recorder summary remains unavailable while the execution report is still exportable", () => {
  const result = build("project-tidal-echo", usageFixture(), [], unavailableSpendSummary());

  assert.equal(result.spend_gate_summary.available, false);
  assert.equal(result.spend_gate_summary.reason_code, "WORKSPACE_NOT_CONFIGURED");
  assert.equal(result.spend_gate_summary.remaining_cny, null);
  assert.equal(result.provider_billed_cost_status, "UNKNOWN");
});

test("empty telemetry exports an empty summary and trace sample", () => {
  const result = build("project-empty", {}, [], unavailableSpendSummary());

  assert.deepEqual(JSON.parse(JSON.stringify(result.api_summary)), {});
  assert.deepEqual(JSON.parse(JSON.stringify(result.traces)), []);
  assert.equal(result.token_usage.completeness, "UNKNOWN");
  assert.equal(result.token_usage.total_tokens_basis, "recorded_subtotal_incomplete");
  assert.equal(result.provider_billed_cost_status, "UNKNOWN");
});

test("report building does not mutate frozen API responses", () => {
  const usage = deepFreeze(usageFixture());
  const traces = deepFreeze([traceFixture()]);
  const spendSummary = deepFreeze(spendSummaryFixture());
  const before = JSON.stringify({ usage, traces, spendSummary });

  build("project-tidal-echo", usage, traces, spendSummary);

  assert.equal(JSON.stringify({ usage, traces, spendSummary }), before);
});
