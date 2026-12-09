type Evaluation = {
  enabled?: boolean;
  status?: string;
  plan_id?: string;
  plan_version?: number;
  summary?: Record<string, unknown>;
  continuity?: Record<string, unknown>;
  chapters?: Array<Record<string, any> & {
    number: number;
    title?: string;
    chapter?: Record<string, any> | null;
    quality_status?: string;
    quality_freshness_reasons?: unknown[];
    overall_score?: number | null;
    decision_reason_codes?: unknown[];
  }>;
};

const assessmentFields = [
  "version", "status", "writer_draft_id", "overall_score", "decision_reason_codes", "critic_provider", "critic_model",
  "created_at", "completed_at", "deterministic_report", "continuity_report", "critic_report",
] as const;

function assessmentEvidence(quality: Record<string, any> | undefined) {
  const assessment = quality?.current_assessment;
  if (!assessment || typeof assessment !== "object" || Array.isArray(assessment)) return null;
  return Object.fromEntries(assessmentFields.map((field) => [field, assessment[field] ?? null]));
}

function findingEvidence(quality: Record<string, any> | undefined) {
  if (!quality?.current_assessment) return { status: "NO_ASSESSMENT", findings: [] };
  if (quality.assessment_findings_status === "UNAVAILABLE" || !Array.isArray(quality.assessment_findings)) {
    return { status: "UNAVAILABLE", findings: [] };
  }
  const findings = quality.assessment_findings.map((finding: Record<string, any>) => ({
    ordinal: Number.isSafeInteger(finding?.ordinal) && finding.ordinal > 0 ? finding.ordinal : null,
    source: typeof finding?.source === "string" ? finding.source : null,
    category: typeof finding?.category === "string" ? finding.category : null,
    severity: typeof finding?.severity === "string" ? finding.severity : null,
    rule_code: typeof finding?.rule_code === "string" ? finding.rule_code : null,
    message: typeof finding?.message === "string" ? finding.message : null,
    start_offset: Number.isSafeInteger(finding?.start_offset) ? finding.start_offset : null,
    end_offset: Number.isSafeInteger(finding?.end_offset) ? finding.end_offset : null,
    source_refs: Array.isArray(finding?.source_refs) ? finding.source_refs.flatMap((ref: Record<string, any>) =>
      typeof ref?.source_type === "string" && typeof ref?.source_id === "string"
        ? [{ source_type: ref.source_type, source_id: ref.source_id }]
        : [],
    ) : [],
    finding_fingerprint: typeof finding?.finding_fingerprint === "string" ? finding.finding_fingerprint : null,
  }));
  findings.sort((left, right) => (left.ordinal ?? Number.MAX_SAFE_INTEGER) - (right.ordinal ?? Number.MAX_SAFE_INTEGER));
  return { status: findings.length ? "AVAILABLE" : "EMPTY", findings };
}

export function buildLiteraryQualityReport(projectId: string, evaluation: Evaluation, qualityByChapter: Map<number, Record<string, any>>) {
  const chapters = [...(evaluation.chapters || [])].sort((left, right) => left.number - right.number).map((item) => {
    const quality = qualityByChapter.get(item.number);
    const assessment = assessmentEvidence(quality);
    const review = findingEvidence(quality);
    return {
      chapter_number: item.number,
      title: item.title || `第 ${item.number} 章`,
      chapter_id: item.chapter?.id || null,
      draft_id: item.chapter?.current_writer_draft_id || null,
      chapter_status: item.chapter?.status || null,
      word_count: typeof item.chapter?.word_count === "number" && Number.isSafeInteger(item.chapter.word_count) ? item.chapter.word_count : null,
      quality_status: quality?.effective_status || item.quality_status || "NOT_ASSESSED",
      stale: quality?.stale === true,
      freshness_reasons: Array.isArray(quality?.freshness_reasons) ? quality.freshness_reasons : item.quality_freshness_reasons || [],
      overall_score: assessment?.overall_score ?? item.overall_score ?? null,
      decision_reason_codes: assessment?.decision_reason_codes ?? item.decision_reason_codes ?? [],
      assessment,
      assessment_findings_status: review.status,
      findings: review.findings,
    };
  });

  return {
    schema_version: "literary-quality-evidence.v1",
    exported_at: new Date().toISOString(),
    project_id: projectId,
    assessment_source: "ai_critic_and_deterministic_checks_not_human_reader_scores",
    consistency: "independent_api_reads",
    plan: { id: evaluation.plan_id || null, version: evaluation.plan_version ?? null },
    evaluation_status: evaluation.status || null,
    enabled: evaluation.enabled === true,
    summary: evaluation.summary || {},
    continuity: evaluation.continuity || {},
    chapters,
  };
}
