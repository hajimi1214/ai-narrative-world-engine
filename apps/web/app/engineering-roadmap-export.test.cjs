const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "engineering-roadmap-export.ts"), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(compiled, { exports: helper });

const build = helper.buildEngineeringRoadmapExport;

const evaluationFixture = () => ({
  enabled: true,
  status: "ATTENTION_REQUIRED",
  summary: { planned: 12, started: 7, approved: 6, blocked: 1 },
  continuity: {
    timeline_errors: [{ code: "TIMELINE_ORDER_INVALID", chapter_number: 5 }],
    quality_errors: ["QUALITY_NOT_ASSESSED"],
    detail: "preserve recorded evaluation data",
  },
  content: "PRIVATE_EVALUATION_BODY",
  prompt: "PRIVATE_PROMPT",
});

const traceFixture = (overrides = {}) => ({
  id: "PRIVATE_TRACE_ID",
  project_id: "PRIVATE_PROJECT_ID",
  stage: "WRITER",
  status: "FAILED",
  error_code: "MODEL_TIMEOUT",
  upstream_status: 504,
  attempt_number: 2,
  created_at: "2026-12-09T08:00:00Z",
  retryable: true,
  repairable: false,
  request_id: "PRIVATE_REQUEST_ID",
  prompt: "PRIVATE_PROMPT",
  messages: ["PRIVATE_MESSAGES"],
  validation_report: { output: "PRIVATE_VALIDATION" },
  raw_response: "PRIVATE_RAW_RESPONSE",
  ...overrides,
});

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

test("report declares the versioned schema, independent reads, bounded sample, and evidence-derived scope", () => {
  const result = build("project-tidal-echo", evaluationFixture(), [traceFixture()]);

  assert.equal(result.schema_version, "engineering-upgrade-evidence.v1");
  assert.equal(result.project_id, "project-tidal-echo");
  assert.equal(result.consistency, "independent_api_reads");
  assert.equal(result.scope, "most_recent_up_to_200_traces");
  assert.equal(result.engineering_status.roadmap_basis, "derived_from_recorded_execution_and_evaluation");
  assert.ok(Number.isFinite(Date.parse(result.exported_at)));
});

test("evaluation status, summary, and continuity errors are preserved as recorded", () => {
  const evaluation = evaluationFixture();
  const result = build("project-tidal-echo", evaluation, []);

  assert.equal(result.engineering_status.evaluation_status, evaluation.status);
  assert.deepEqual(JSON.parse(JSON.stringify(result.engineering_status.evaluation_summary)), evaluation.summary);
  assert.deepEqual(JSON.parse(JSON.stringify(result.engineering_status.continuity.timeline_errors)), evaluation.continuity.timeline_errors);
  assert.deepEqual(JSON.parse(JSON.stringify(result.engineering_status.continuity.quality_errors)), evaluation.continuity.quality_errors);
});

test("trace metadata follows an explicit allowlist and excludes payloads and identifiers", () => {
  const traces = [traceFixture(), traceFixture({
    stage: "CRITIC",
    status: "SUCCEEDED",
    error_code: null,
    upstream_status: null,
    attempt_number: 1,
    created_at: null,
    retryable: false,
  })];
  const result = build("project-tidal-echo", evaluationFixture(), traces);

  assert.deepEqual(JSON.parse(JSON.stringify(result.engineering_status.traces)), traces.map((trace) => ({
    stage: trace.stage,
    status: trace.status,
    error_code: trace.error_code,
    upstream_status: trace.upstream_status,
    attempt_number: trace.attempt_number,
    created_at: trace.created_at,
    retryable: trace.retryable,
    repairable: trace.repairable,
  })));
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_/);
  assert.doesNotMatch(JSON.stringify(result), /"request_id"|"validation_report"|"raw_response"|"messages"|"prompt"/);
});

test("report requires manual triage and states its planning limits", () => {
  const result = build("project-tidal-echo", evaluationFixture(), []);

  assert.equal(result.engineering_status.manual_triage_required, true);
  assert.ok(Array.isArray(result.engineering_status.known_limits));
  const limits = result.engineering_status.known_limits.join(" ").toLowerCase();
  assert.match(limits, /p0.?p3|p0.*p3/);
  assert.match(limits, /recommend|suggest|改进建议|自动建议/);
  assert.match(limits, /diagnostic|diagnostics|诊断/);
  assert.match(limits, /credential|secret|凭据|密钥/);
});

test("empty evidence remains an empty report without invented issues or traces", () => {
  const result = build("project-empty", {
    enabled: false,
    status: "PLAN_REQUIRED",
    summary: { planned: 0, started: 0, approved: 0 },
    continuity: { timeline_errors: [], quality_errors: [] },
  }, []);

  assert.deepEqual(JSON.parse(JSON.stringify(result.engineering_status.evaluation_summary)), { planned: 0, started: 0, approved: 0 });
  assert.deepEqual(JSON.parse(JSON.stringify(result.engineering_status.continuity.timeline_errors)), []);
  assert.deepEqual(JSON.parse(JSON.stringify(result.engineering_status.continuity.quality_errors)), []);
  assert.deepEqual(JSON.parse(JSON.stringify(result.engineering_status.traces)), []);
  assert.equal(result.engineering_status.manual_triage_required, true);
});

test("report building does not mutate frozen evaluation or trace responses", () => {
  const evaluation = deepFreeze(evaluationFixture());
  const traces = deepFreeze([traceFixture()]);
  const before = JSON.stringify({ evaluation, traces });

  build("project-tidal-echo", evaluation, traces);

  assert.equal(JSON.stringify({ evaluation, traces }), before);
});
