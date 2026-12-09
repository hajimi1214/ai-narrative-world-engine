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
  "version", "status", "overall_score", "decision_reason_codes", "critic_provider", "critic_model",
  "created_at", "completed_at", "deterministic_report", "continuity_report", "critic_report",
] as const;

function assessmentEvidence(quality: Record<string, any> | undefined) {
  const assessment = quality?.current_assessment;
  if (!assessment || typeof assessment !== "object" || Array.isArray(assessment)) return null;
  return Object.fromEntries(assessmentFields.map((field) => [field, assessment[field] ?? null]));
}

export function buildLiteraryQualityReport(projectId: string, evaluation: Evaluation, qualityByChapter: Map<number, Record<string, any>>) {
  const chapters = [...(evaluation.chapters || [])].sort((left, right) => left.number - right.number).map((item) => {
    const quality = qualityByChapter.get(item.number);
    const assessment = assessmentEvidence(quality);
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
