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

type LiteraryQualityRecord = Record<string, unknown>;

function isLiteraryQualityRecord(value: unknown): value is LiteraryQualityRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function markdownValue(value: unknown) {
  const raw = typeof value === "string"
    ? value
    : value == null
      ? "未提供"
      : JSON.stringify(value) ?? String(value);
  const safe = raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/`/g, "&#96;")
    .replace(/[\r\n]+/g, " ↵ ");
  return `\`${safe}\``;
}

const privateLiteraryQualityKey = /(?:api.?key|credential|prompt|request.?id|base.?url|secret|prose|excerpt|content|body|raw|text)/i;

function safeLiteraryQualityMetadata(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(safeLiteraryQualityMetadata);
  if (isLiteraryQualityRecord(value)) {
    return Object.fromEntries(Object.entries(value)
      .filter(([key]) => !privateLiteraryQualityKey.test(key))
      .map(([key, item]) => [key, safeLiteraryQualityMetadata(item)]));
  }
  return value;
}

function markdownObjectEntries(value: unknown) {
  const safeValue = safeLiteraryQualityMetadata(value);
  if (isLiteraryQualityRecord(safeValue)) return Object.entries(safeValue);
  if (Array.isArray(safeValue)) return safeValue.map((item, index) => [String(index + 1), item] as const);
  return safeValue == null ? [] : [["值", safeValue] as const];
}

function markdownEvidenceSection(title: string, value: unknown) {
  const entries = markdownObjectEntries(value);
  return [
    `### ${title}`,
    "",
    ...(entries.length
      ? entries.map(([key, item]) => `- ${markdownValue(key)}：${markdownValue(item)}`)
      : ["- 无记录"]),
  ].join("\n");
}

export function literaryQualityReportMarkdown(report: unknown) {
  const value = isLiteraryQualityRecord(report) ? report : {};
  const chapters = Array.isArray(value.chapters) ? value.chapters.filter(isLiteraryQualityRecord) : [];
  const sections = [
    "# 整书文学审校证据",
    "",
    `- 项目 ID：${markdownValue(value.project_id)}`,
    `- 导出时间：${markdownValue(value.exported_at)}`,
    `- 评估状态：${markdownValue(value.evaluation_status)}`,
    `- 证据来源：${markdownValue(value.assessment_source)}（AI Critic 与确定性检查，不代表真实读者评分）`,
    `- 数据一致性：${markdownValue(value.consistency)}（各端点独立读取，不保证同属一个数据库快照）`,
    "",
    markdownEvidenceSection("整书总览", value.summary),
    "",
    markdownEvidenceSection("连续性摘要", value.continuity),
    "",
    "## 分章审校",
    "",
  ];

  for (const chapter of chapters) {
    const number = chapter.chapter_number;
    const title = chapter.title;
    const findings = Array.isArray(chapter.findings) ? chapter.findings.filter(isLiteraryQualityRecord) : [];
    sections.push(
      `### 第 ${markdownValue(number)} 章 · ${markdownValue(title)}`,
      "",
      `- 质量状态：${markdownValue(chapter.quality_status)}`,
      `- 正文字数：${markdownValue(chapter.word_count)}`,
      `- 新鲜度：${chapter.stale === true ? "过期" : chapter.stale === false ? "当前" : "未知"}`,
      `- 新鲜度原因：${markdownValue(chapter.freshness_reasons)}`,
      `- 评估分数：${markdownValue(chapter.overall_score)}`,
      `- 意见详情状态：${markdownValue(chapter.assessment_findings_status)}`,
      "",
      "#### 审校意见",
      "",
      ...(findings.length
        ? findings.map((finding) => {
          const refs = Array.isArray(finding.source_refs)
            ? finding.source_refs.filter(isLiteraryQualityRecord).map((ref) => `${String(ref.source_type ?? "未提供")}:${String(ref.source_id ?? "未提供")}`)
            : [];
          const location = `${markdownValue(finding.start_offset)}–${markdownValue(finding.end_offset)}`;
          return `- #${markdownValue(finding.ordinal)} [${markdownValue(finding.severity)} · ${markdownValue(finding.category)}] ${markdownValue(finding.rule_code)}：${markdownValue(finding.message)}（字符范围 ${location}；来源 ${markdownValue(refs)}）`;
        })
        : ["- 无可导出的审校意见"]),
      "",
    );
  }

  return `${sections.join("\n").trimEnd()}\n`;
}
