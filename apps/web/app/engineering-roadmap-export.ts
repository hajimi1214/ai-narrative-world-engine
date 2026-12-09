type RecordValue = Record<string, unknown>;

const isRecord = (value: unknown): value is RecordValue =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const textOrNull = (value: unknown) => typeof value === "string" ? value : null;
const nonNegativeIntegerOrNull = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
const booleanOrNull = (value: unknown) => typeof value === "boolean" ? value : null;
const timestampOrNull = (value: unknown) =>
  typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null;

function traceEvidence(value: unknown) {
  const trace = isRecord(value) ? value : {};
  return {
    stage: textOrNull(trace.stage),
    status: textOrNull(trace.status),
    error_code: textOrNull(trace.error_code),
    upstream_status: nonNegativeIntegerOrNull(trace.upstream_status),
    attempt_number: nonNegativeIntegerOrNull(trace.attempt_number),
    created_at: timestampOrNull(trace.created_at),
    retryable: booleanOrNull(trace.retryable),
    repairable: booleanOrNull(trace.repairable),
  };
}

export function buildEngineeringRoadmapExport(
  projectId: string,
  evaluation: RecordValue,
  traces: unknown[],
) {
  const continuity = isRecord(evaluation.continuity) ? evaluation.continuity : {};

  return {
    schema_version: "engineering-upgrade-evidence.v1",
    exported_at: new Date().toISOString(),
    project_id: projectId,
    consistency: "independent_api_reads",
    scope: "most_recent_up_to_200_traces",
    engineering_status: {
      roadmap_basis: "derived_from_recorded_execution_and_evaluation",
      evaluation_status: textOrNull(evaluation.status),
      evaluation_summary: isRecord(evaluation.summary) ? evaluation.summary : {},
      continuity: isRecord(evaluation.continuity)
        ? continuity
        : { timeline_errors: [], quality_errors: [] },
      traces: traces.map(traceEvidence),
      manual_triage_required: true,
      known_limits: [
        "不会自动分类所有 P0-P3 问题。",
        "不会自动生成改进建议。",
        "不会读取本地诊断资料、数据库或凭据。",
      ],
    },
  };
}
