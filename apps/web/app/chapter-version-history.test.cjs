const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "chapter-version-history.ts"), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(compiled, { exports: helper });

test("planned chapters are ordered and the formal current draft is marked", () => {
  const result = helper.buildChapterVersionHistory("project-1", [
    { number: 2, title: "第二章", chapter: { id: "chapter-2", current_writer_draft_id: "draft-current" } },
    { number: 1, title: "第一章", chapter: { id: "chapter-1", current_writer_draft_id: null } },
  ], new Map([[2, [
    { id: "draft-old", version: 1 },
    { id: "draft-current", version: 2 },
  ]]]));

  assert.deepEqual(JSON.parse(JSON.stringify(result.chapters.map(({ chapter_number, current_draft_id, current_draft_found, versions }) => ({
    chapter_number,
    current_draft_id,
    current_draft_found,
    current_versions: versions.filter((version) => version.is_current).map((version) => version.id),
  })))), [
    { chapter_number: 1, current_draft_id: null, current_draft_found: null, current_versions: [] },
    { chapter_number: 2, current_draft_id: "draft-current", current_draft_found: true, current_versions: ["draft-current"] },
  ]);
  assert.equal(result.chapter_coverage.chapters_missing_current_draft, 0);
});

test("a current draft pointer missing from history is marked and counted", () => {
  const result = helper.buildChapterVersionHistory("project-1", [{
    number: 3,
    chapter: { id: "chapter-3", current_writer_draft_id: "missing-current" },
  }], new Map([[3, [{ id: "older-draft", version: 1 }]]]));

  assert.equal(result.chapters[0].current_draft_id, "missing-current");
  assert.equal(result.chapters[0].current_draft_found, false);
  assert.equal(result.chapter_coverage.chapters_missing_current_draft, 1);
});

test("planned chapters without formal records or version history remain present and empty", () => {
  const result = helper.buildChapterVersionHistory("project-empty", [
    { number: 1, title: "开篇", chapter: null },
  ], new Map());

  assert.deepEqual(JSON.parse(JSON.stringify({
    coverage: result.chapter_coverage,
    chapter: result.chapters[0],
  })), {
    coverage: {
      planned_chapters: 1,
      chapters_with_formal_records: 0,
      chapters_without_formal_records: 1,
      chapters_with_versions: 0,
      chapters_missing_current_draft: 0,
      total_versions: 0,
      versions_with_parent_not_included: 0,
      metadata_complete: true,
    },
    chapter: { chapter_number: 1, title: "开篇", current_draft_id: null, current_draft_found: null, versions: [] },
  });
});

test("version and word-count metadata accept safe integers, including zero", () => {
  const result = helper.buildChapterVersionHistory("project-1", [{ number: 1 }], new Map([[1, [
    { id: "safe", version: Number.MAX_SAFE_INTEGER, word_count: 0 },
    { id: "invalid", version: Number.MAX_SAFE_INTEGER + 1, word_count: "12" },
    { id: "infinite", version: Infinity, word_count: NaN },
  ]]]));

  assert.deepEqual(JSON.parse(JSON.stringify(result.chapters[0].versions.map(({ id, version, word_count }) => ({ id, version, word_count })))), [
    { id: "safe", version: Number.MAX_SAFE_INTEGER, word_count: 0 },
    { id: "invalid", version: null, word_count: null },
    { id: "infinite", version: null, word_count: null },
  ]);
});

test("draft versions sort by valid version while ties and invalid rows remain stable", () => {
  const drafts = [
    { id: "version-2-first", version: 2 },
    { id: "missing-version" },
    { id: "version-zero", version: 0 },
    { id: "version-2-second", version: 2 },
    { id: "fractional-version", version: 1.5 },
    { id: "version-one", version: 1 },
    { id: "null-version", version: null },
    { id: "unsafe-version", version: Number.MAX_SAFE_INTEGER + 1 },
    { id: "version-max-safe", version: Number.MAX_SAFE_INTEGER },
  ];
  const originalOrder = drafts.map(({ id }) => id);
  drafts.forEach(Object.freeze);
  Object.freeze(drafts);

  const result = helper.buildChapterVersionHistory("project-1", [{
    number: 1,
    chapter: { id: "chapter-1", current_writer_draft_id: "version-2-first" },
  }], new Map([[1, drafts]]));
  const versions = result.chapters[0].versions;

  assert.deepEqual(versions.map(({ id }) => id), [
    "version-zero",
    "version-one",
    "version-2-first",
    "version-2-second",
    "version-max-safe",
    "missing-version",
    "fractional-version",
    "null-version",
    "unsafe-version",
  ]);
  assert.deepEqual(versions.filter(({ is_current }) => is_current).map(({ id }) => id), ["version-2-first"]);
  assert.deepEqual(versions.slice(5).map(({ version }) => version), [null, null, null, null]);
  assert.deepEqual(drafts.map(({ id }) => id), originalOrder, "sorting must not mutate the source draft array");
  assert.equal(result.chapter_coverage.total_versions, drafts.length);
});

test("root versions with missing, null, or empty parent ids have null parent inclusion", () => {
  const result = helper.buildChapterVersionHistory("project-1", [{ number: 1 }], new Map([[1, [
    { id: "root-missing", version: 1 },
    { id: "root-null", version: 2, parent_draft_id: null },
    { id: "root-empty", version: 3, parent_draft_id: "" },
  ]]]));

  assert.deepEqual(result.chapters[0].versions.map(({ parent_draft_included }) => parent_draft_included), [null, null, null]);
});

test("a parent included in the same chapter is found regardless of version order", () => {
  const result = helper.buildChapterVersionHistory("project-1", [{ number: 1 }], new Map([[1, [
    { id: "child", version: 1, parent_draft_id: "parent" },
    { id: "parent", version: 2 },
  ]]]));

  assert.equal(result.chapters[0].versions[0].parent_draft_included, true);
});

test("a parent absent from the exported versions is marked not included", () => {
  const result = helper.buildChapterVersionHistory("project-1", [{ number: 1 }], new Map([[1, [
    { id: "child", version: 1, parent_draft_id: "not-exported" },
  ]]]));

  assert.equal(result.chapters[0].versions[0].parent_draft_included, false);
});

test("a parent exported only in another chapter is not included in the child's chapter", () => {
  const result = helper.buildChapterVersionHistory("project-1", [{ number: 1 }, { number: 2 }], new Map([
    [1, [{ id: "child", version: 1, parent_draft_id: "other-chapter-parent" }]],
    [2, [{ id: "other-chapter-parent", version: 1 }]],
  ]));

  assert.equal(result.chapters[0].versions[0].parent_draft_included, false);
});

test("coverage counts only versions whose parent is not included across all chapters", () => {
  const result = helper.buildChapterVersionHistory("project-1", [{ number: 1 }, { number: 2 }, { number: 3 }], new Map([
    [1, [
      { id: "root", version: 1, parent_draft_id: null },
      { id: "child", version: 2, parent_draft_id: "root" },
      { id: "not-included-1", version: 3, parent_draft_id: "not-exported" },
    ]],
    [2, [{ id: "not-included-2", version: 1, parent_draft_id: "root" }]],
  ]));

  assert.equal(result.chapter_coverage.versions_with_parent_not_included, 2);
});

test("version export uses a metadata allowlist and excludes prose and request diagnostics", () => {
  const result = helper.buildChapterVersionHistory("project-1", [{ number: 1 }], new Map([[1, [{
    id: "draft-1",
    version: 1,
    status: "ADOPTED",
    origin: "WRITER",
    provider: "test-provider",
    model: "test-model",
    word_count: 0,
    content_fingerprint: "fingerprint",
    parent_draft_id: null,
    created_at: "2026-12-09T00:00:00Z",
    completed_at: null,
    adopted_at: null,
    stale_at: null,
    content: "PRIVATE_PROSE",
    prose: "PRIVATE_PROSE_ALIAS",
    prompt: "PRIVATE_PROMPT",
    prompt_fingerprint: "PRIVATE_PROMPT_FINGERPRINT",
    request_id: "PRIVATE_REQUEST_ID",
    client_request_id: "PRIVATE_CLIENT_REQUEST_ID",
    model_request_id: "PRIVATE_MODEL_REQUEST_ID",
    base_url: "PRIVATE_BASE_URL",
    validation_report: { secret: "PRIVATE_VALIDATION_REPORT" },
    source_refs: [{ secret: "PRIVATE_SOURCE_REFERENCE" }],
    source_scene_ids: ["PRIVATE_SOURCE_SCENE"],
  }]]]));

  assert.deepEqual(Object.keys(result.chapters[0].versions[0]).sort(), [
    "id", "version", "status", "origin", "provider", "model", "word_count",
    "content_fingerprint", "parent_draft_id", "parent_draft_included", "created_at", "completed_at",
    "adopted_at", "stale_at", "is_current",
  ].sort());
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_/);
});
