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
const safeCodeOrNull = (value: unknown) =>
  typeof value === "string" && /^[A-Z0-9_]{1,80}$/.test(value) ? value : null;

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
    reported_model: textOrNull(trace.reported_model),
    latency_ms: nonNegativeIntegerOrNull(trace.latency_ms),
    error_code: textOrNull(trace.error_code),
    upstream_status: nonNegativeIntegerOrNull(trace.upstream_status),
    attempt_number: nonNegativeIntegerOrNull(trace.attempt_number),
    created_at: timestampOrNull(trace.created_at),
    retryable: booleanOrNull(trace.retryable),
    repairable: booleanOrNull(trace.repairable),
  };
}

function spendGateValue(value: RecordValue) {
  return {
    schema_version: value.schema_version === "tidal-echo-spend-summary.v1" ? value.schema_version : null,
    available: value.available === true,
    reason_code: safeCodeOrNull(value.reason_code),
    read_at: timestampOrNull(value.read_at),
    currency: value.currency === "CNY" ? "CNY" : null,
    control_status: safeCodeOrNull(value.control_status),
    limit_cny: nonNegativeNumberOrNull(value.limit_cny),
    estimated_spend_cny: nonNegativeNumberOrNull(value.estimated_spend_cny),
    reserved_spend_cny: nonNegativeNumberOrNull(value.reserved_spend_cny),
    remaining_cny: nonNegativeNumberOrNull(value.remaining_cny),
    unknown_usage_reservation_held: booleanOrNull(value.unknown_usage_reservation_held),
    unknown_usage_calls: nonNegativeIntegerOrNull(value.unknown_usage_calls),
    in_flight_call_count: nonNegativeIntegerOrNull(value.in_flight_call_count),
    previous_spend_reconciled: booleanOrNull(value.previous_spend_reconciled),
    provider_account_limit_changed: booleanOrNull(value.provider_account_limit_changed),
    price_schedule_as_of: timestampOrNull(value.price_schedule_as_of),
    price_schedule_fresh: booleanOrNull(value.price_schedule_fresh),
    cost_basis: safeCodeOrNull(value.cost_basis),
    provider_billed_cost_status: "UNKNOWN",
    interpretation: {
      estimates_and_reservations: "local_recorder_spend_gate_not_supplier_invoice",
      unknown_usage_reservation_included_in_remaining: true,
      authorizes_future_requests: false,
    },
  };
}

function tokenUsageValue(value: unknown) {
  const usage = isRecord(value) ? value : {};
  const completeness = usage.completeness === "CONFIRMED" || usage.completeness === "UNKNOWN" || usage.completeness === "NOT_RECORDED"
    ? usage.completeness
    : "UNKNOWN";
  return {
    completeness,
    usage_records: nonNegativeIntegerOrNull(usage.usage_records),
    unknown_usage_calls: nonNegativeIntegerOrNull(usage.unknown_usage_calls),
    prompt_tokens: nonNegativeIntegerOrNull(usage.prompt_tokens),
    completion_tokens: nonNegativeIntegerOrNull(usage.completion_tokens),
    reported_total_tokens: nonNegativeIntegerOrNull(usage.total_tokens),
    total_tokens_basis: completeness === "UNKNOWN"
      ? "recorded_subtotal_incomplete"
      : completeness === "CONFIRMED"
        ? "recorded_usage_complete"
        : "no_usage_records",
    scope: "recorder_reported_known_recorded_subtotal_only",
  };
}

export function buildRealModelExecutionReport(projectId: string, usage: RecordValue, traces: unknown[], spendSummary: RecordValue) {
  const summary = isRecord(usage.summary) ? usage.summary : {};

  return {
    schema_version: "real-model-execution-report.v1",
    exported_at: new Date().toISOString(),
    project_id: projectId,
    consistency: "independent_api_reads",
    scope: "most_recent_up_to_200_traces",
    api_summary: Object.fromEntries(Object.entries(summary).map(([stage, value]) => [stage, summaryValue(value)])),
    traces: traces.map(traceValue),
    token_usage: tokenUsageValue(spendSummary.token_usage_summary),
    provider_billed_cost_status: "UNKNOWN",
    spend_gate_summary: spendGateValue(spendSummary),
  };
}
