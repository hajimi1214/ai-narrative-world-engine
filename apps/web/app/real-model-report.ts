type RecordValue = Record<string, unknown>;

const isRecord = (value: unknown): value is RecordValue =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const textOrNull = (value: unknown) => typeof value === "string" ? value : null;
const nonNegativeIntegerOrNull = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
const nonNegativeNumberOrNull = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
const booleanOrNull = (value: unknown) => typeof value === "boolean" ? value : null;
const timestampOrNull = (value: unknown) =>
  typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null;

function summaryValue(value: unknown) {
  const summary = isRecord(value) ? value : {};
  return {
    calls: nonNegativeIntegerOrNull(summary.calls),
    succeeded: nonNegativeIntegerOrNull(summary.succeeded),
    failed: nonNegativeIntegerOrNull(summary.failed),
    blocked: nonNegativeIntegerOrNull(summary.blocked),
    latency_ms_avg: nonNegativeNumberOrNull(summary.latency_ms_avg),
    latency_ms_total: nonNegativeNumberOrNull(summary.latency_ms_total),
    last_error: textOrNull(summary.last_error),
  };
}

function traceValue(value: unknown) {
  const trace = isRecord(value) ? value : {};
  return {
    stage: textOrNull(trace.stage),
    status: textOrNull(trace.status),
    provider: textOrNull(trace.provider),
    model: textOrNull(trace.model),
    latency_ms: nonNegativeIntegerOrNull(trace.latency_ms),
    error_code: textOrNull(trace.error_code),
    upstream_status: nonNegativeIntegerOrNull(trace.upstream_status),
    attempt_number: nonNegativeIntegerOrNull(trace.attempt_number),
    created_at: timestampOrNull(trace.created_at),
    retryable: booleanOrNull(trace.retryable),
    repairable: booleanOrNull(trace.repairable),
  };
}

export function buildRealModelExecutionReport(projectId: string, usage: RecordValue, traces: unknown[]) {
  const summary = isRecord(usage.summary) ? usage.summary : {};

  return {
    schema_version: "real-model-execution-report.v1",
    exported_at: new Date().toISOString(),
    project_id: projectId,
    consistency: "independent_api_reads",
    scope: "most_recent_up_to_200_traces",
    api_summary: Object.fromEntries(Object.entries(summary).map(([stage, value]) => [stage, summaryValue(value)])),
    traces: traces.map(traceValue),
    token_usage_status: "not_available_from_these_endpoints",
    provider_billed_cost_status: "not_available_from_these_endpoints",
  };
}
