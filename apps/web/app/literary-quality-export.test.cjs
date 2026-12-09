const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "literary-quality-export.ts"), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(compiled, { exports: helper });

const build = helper.buildLiteraryQualityReport;

const evaluationFixture = () => ({
  enabled: true,
  status: "ATTENTION_REQUIRED",
  plan_id: "plan-1",
  plan_version: 3,
  chapters: [
    {
      number: 2,
      title: "潮声里的签字",
      chapter: { id: "chapter-2", status: "DRAFT", word_count: 2640 },
      quality_status: "PASS",
      quality_freshness_reasons: [],
      overall_score: 86,
      decision_reason_codes: [],
    },
    {
      number: 1,
      title: "提前二十年的警报",
      chapter: null,
      quality_status: "NOT_STARTED",
      quality_freshness_reasons: ["CHAPTER_NOT_CREATED"],
      overall_score: null,
      decision_reason_codes: [],
    },
  ],
  summary: { planned: 2, started: 1, approved: 1, blocked: 0, quality_pass_rate: 1 },
  continuity: { timeline_errors: [], quality_errors: [] },
});

const qualityFixture = (overrides = {}) => ({
  chapter_id: "chapter-2",
  effective_status: "PASS",
  stale: false,
  freshness_reasons: [],
  current_assessment: {
    id: "assessment-2",
    version: 4,
    status: "PASS",
    writer_draft_id: "draft-2",
    overall_score: 86,
    decision_reason_codes: [],
    critic_provider: "provider-fixture",
    critic_model: "model-fixture",
    created_at: "2026-12-09T08:00:00Z",
    completed_at: "2026-12-09T08:01:00Z",
    deterministic_report: { passed: true, issue_count: 0 },
    continuity_report: { passed: true, issue_count: 0 },
    critic_report: { summary: "线索推进清楚，人物选择可信。", score: 86 },
  },
  ...overrides,
});

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

test("literary report marks AI and deterministic review as evidence, not human reader scores", () => {
  const result = build("project-tidal-echo", evaluationFixture(), new Map([[2, qualityFixture()]]));

  assert.equal(result.schema_version, "literary-quality-evidence.v1");
  assert.equal(result.project_id, "project-tidal-echo");
  assert.equal(result.assessment_source, "ai_critic_and_deterministic_checks_not_human_reader_scores");
  assert.equal(result.consistency, "independent_api_reads");
  assert.ok(Number.isFinite(Date.parse(result.exported_at)));
});

test("literary report preserves the evaluation summary and continuity findings", () => {
  const evaluation = evaluationFixture();
  const result = build("project-tidal-echo", evaluation, new Map());

  assert.deepEqual(JSON.parse(JSON.stringify(result.summary)), evaluation.summary);
  assert.deepEqual(JSON.parse(JSON.stringify(result.continuity)), evaluation.continuity);
});

test("planned chapters are sorted and chapters not yet formally created remain visible", () => {
  const result = build("project-tidal-echo", evaluationFixture(), new Map([[2, qualityFixture()]]));

  assert.deepEqual(JSON.parse(JSON.stringify(result.chapters.map((chapter) => chapter.chapter_number))), [1, 2]);
  const missing = result.chapters[0];
  assert.equal(missing.chapter_id, null);
  assert.equal(missing.title, "提前二十年的警报");
  assert.equal(missing.quality_status, "NOT_STARTED");
  assert.deepEqual(JSON.parse(JSON.stringify(missing.freshness_reasons)), ["CHAPTER_NOT_CREATED"]);
  assert.equal(missing.assessment, null);
  assert.equal(result.chapters[1].chapter_id, "chapter-2");
});

test("current assessment keeps the report allowlist and excludes prose, credentials, and request identifiers", () => {
  const quality = qualityFixture({
    content: "PRIVATE_PROSE",
    prompt: "PRIVATE_PROMPT",
    api_key: "PRIVATE_API_KEY",
    request_id: "PRIVATE_REQUEST_ID",
    client_request_id: "PRIVATE_CLIENT_REQUEST_ID",
    current_assessment: {
      ...qualityFixture().current_assessment,
      content: "PRIVATE_ASSESSMENT_PROSE",
      prompt: "PRIVATE_ASSESSMENT_PROMPT",
      api_key: "PRIVATE_ASSESSMENT_KEY",
      request_id: "PRIVATE_ASSESSMENT_REQUEST_ID",
      client_request_id: "PRIVATE_ASSESSMENT_CLIENT_REQUEST_ID",
      critic_request_id: "PRIVATE_CRITIC_REQUEST_ID",
      findings: [{ excerpt: "PRIVATE_FINDING_EXCERPT" }],
      validation_report: { raw: "PRIVATE_VALIDATION_PAYLOAD" },
    },
  });
  const result = build("project-tidal-echo", evaluationFixture(), new Map([[2, quality]]));
  const assessment = result.chapters.find((chapter) => chapter.chapter_number === 2).assessment;

  assert.deepEqual(Object.keys(assessment).sort(), [
    "completed_at", "continuity_report", "created_at", "critic_model", "critic_provider",
    "critic_report", "decision_reason_codes", "deterministic_report", "overall_score", "status", "version", "writer_draft_id",
  ]);
  assert.equal(assessment.status, "PASS");
  assert.equal(assessment.version, 4);
  assert.equal(assessment.overall_score, 86);
  assert.equal(assessment.critic_model, "model-fixture");
  assert.deepEqual(JSON.parse(JSON.stringify(assessment.decision_reason_codes)), []);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_/);
});

test("assessment findings export their allowlisted review fields in ordinal order", () => {
  const quality = qualityFixture({
    assessment_findings_status: "AVAILABLE",
    assessment_findings: [
      {
        ordinal: 2,
        source: "CRITIC",
        category: "CONTINUITY",
        severity: "MAJOR",
        rule_code: "TIMELINE_CONFLICT",
        message: "角色返程时间与前文不一致。",
        start_offset: 18,
        end_offset: 26,
        excerpt: "PRIVATE_FINDING_EXCERPT",
        source_refs: [{ source_type: "CHAPTER", source_id: "chapter-1", secret: "PRIVATE_SOURCE_REF_SECRET" }],
        finding_fingerprint: "finding-2",
        metadata: { raw: "PRIVATE_FINDING_METADATA" },
        api_key: "PRIVATE_FINDING_API_KEY",
      },
      {
        ordinal: 1,
        source: "DETERMINISTIC",
        category: "STYLE",
        severity: "MINOR",
        rule_code: "REPEATED_OPENING",
        message: "相邻段落开头重复。",
        start_offset: 0,
        end_offset: 5,
        excerpt: "PRIVATE_FIRST_EXCERPT",
        source_refs: [],
        finding_fingerprint: "finding-1",
        metadata: { raw: "PRIVATE_FIRST_METADATA" },
        request_id: "PRIVATE_FINDING_REQUEST_ID",
      },
    ],
  });
  const result = build("project-tidal-echo", evaluationFixture(), new Map([[2, quality]]));
  const chapter = result.chapters.find((item) => item.chapter_number === 2);

  assert.equal(chapter.assessment.writer_draft_id, "draft-2");
  assert.equal(chapter.assessment_findings_status, "AVAILABLE");
  assert.deepEqual(JSON.parse(JSON.stringify(chapter.findings.map((finding) => finding.ordinal))), [1, 2]);
  assert.deepEqual(Object.keys(chapter.findings[0]).sort(), [
    "category", "end_offset", "finding_fingerprint", "message", "ordinal", "rule_code",
    "severity", "source", "source_refs", "start_offset",
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(chapter.findings[1].source_refs)), [
    { source_type: "CHAPTER", source_id: "chapter-1" },
  ]);
  assert.doesNotMatch(JSON.stringify(chapter), /PRIVATE_|excerpt|metadata|api_key|request_id|prose/);
});

test("literary report distinguishes chapters without assessment, unavailable details, and empty findings", () => {
  const evaluation = {
    chapters: [
      { number: 3, title: "意见暂不可用", chapter: { id: "chapter-3", word_count: 20 } },
      { number: 2, title: "尚未评估", chapter: { id: "chapter-2", word_count: 0 } },
      { number: 1, title: "本次无意见", chapter: { id: "chapter-1", word_count: 30 } },
    ],
  };
  const qualityByChapter = new Map([
    [1, qualityFixture({ assessment_findings_status: "EMPTY", assessment_findings: [] })],
    [3, qualityFixture({ assessment_findings_status: "UNAVAILABLE" })],
  ]);
  const result = build("project-tidal-echo", evaluation, qualityByChapter);

  assert.deepEqual(JSON.parse(JSON.stringify(result.chapters.map((item) => [item.chapter_number, item.assessment_findings_status, item.findings.length]))), [
    [1, "EMPTY", 0],
    [2, "NO_ASSESSMENT", 0],
    [3, "UNAVAILABLE", 0],
  ]);
  assert.ok(result.chapters.every((item) => !Object.hasOwn(item, "prose")));
});

test("empty evaluation exports an empty report without inventing chapters", () => {
  const result = build("project-empty", {
    enabled: false,
    status: "PLAN_REQUIRED",
    chapters: [],
    summary: { planned: 0, started: 0, approved: 0 },
    continuity: { timeline_errors: [], quality_errors: ["APPROVED_PLAN_REQUIRED"] },
  }, new Map());

  assert.deepEqual(JSON.parse(JSON.stringify(result.chapters)), []);
  assert.deepEqual(JSON.parse(JSON.stringify(result.summary)), { planned: 0, started: 0, approved: 0 });
});

test("literary report export does not mutate frozen API responses or quality records", () => {
  const evaluation = deepFreeze(evaluationFixture());
  const quality = deepFreeze(qualityFixture());
  const qualityByChapter = new Map([[2, quality]]);
  const before = JSON.stringify({ evaluation, quality: [...qualityByChapter] });

  build("project-tidal-echo", evaluation, qualityByChapter);

  assert.equal(JSON.stringify({ evaluation, quality: [...qualityByChapter] }), before);
});
