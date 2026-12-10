const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "manuscript-export.ts"), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(compiled, { exports: helper });

test("only a 409 MANUSCRIPT_INCOMPLETE response becomes chapter blockers", () => {
  assert.equal(helper.normalizeManuscriptExportBlockers(500, { code: "MANUSCRIPT_INCOMPLETE", chapters: [] }), null);
  assert.equal(helper.normalizeManuscriptExportBlockers(409, { code: "SOMETHING_ELSE", chapters: [] }), null);
  assert.deepEqual(
    JSON.parse(JSON.stringify(helper.normalizeManuscriptExportBlockers(409, { code: "MANUSCRIPT_INCOMPLETE", chapters: [] }))),
    [],
  );
});

test("known chapter reasons are translated, deduplicated and merged by chapter", () => {
  const result = helper.normalizeManuscriptExportBlockers(409, {
    code: "MANUSCRIPT_INCOMPLETE",
    chapters: [
      { chapter_number: 3, reasons: ["CURRENT_PASS_ASSESSMENT_STALE", "CURRENT_PASS_ASSESSMENT_STALE"] },
      { chapter_number: 1, reasons: ["CHAPTER_MISSING", "SECRET_SERVER_TEXT", "__proto__", "constructor", "toString"] },
      { chapter_number: 3, reasons: ["CURRENT_DRAFT_MISMATCH"] },
    ],
    message: "DO_NOT_RENDER_SERVER_TEXT",
  });
  assert.deepEqual(JSON.parse(JSON.stringify(result)), [
    { chapterNumber: 1, reasons: ["缺少章节正文", "未满足完整导出条件"], planningIssue: false },
    { chapterNumber: 3, reasons: ["质量审校已过期", "当前工作稿与正式正文不一致"], planningIssue: false },
  ]);
  assert.doesNotMatch(JSON.stringify(result), /SECRET_SERVER_TEXT|DO_NOT_RENDER_SERVER_TEXT/);
});

test("malformed chapter rows and identifiers are ignored without echoing input", () => {
  const result = helper.normalizeManuscriptExportBlockers(409, {
    code: "MANUSCRIPT_INCOMPLETE",
    chapters: [
      null,
      [],
      { chapter_number: "2", reasons: ["CHAPTER_MISSING"] },
      { chapter_number: 0, reasons: ["CHAPTER_MISSING"] },
      { chapter_number: 1.5, reasons: ["CHAPTER_MISSING"] },
      { chapter_number: Number.MAX_SAFE_INTEGER + 1, reasons: ["CHAPTER_MISSING"] },
      { chapter_number: 4, reasons: ["__proto__", "toString", null, {}, "PRIVATE_SERVER_VALUE"] },
    ],
  });
  assert.deepEqual(JSON.parse(JSON.stringify(result)), [
    { chapterNumber: 4, reasons: ["未满足完整导出条件"], planningIssue: false },
  ]);
});

test("planning-scope blockers are marked for navigation without exposing raw reason codes", () => {
  const result = helper.normalizeManuscriptExportBlockers(409, {
    code: "MANUSCRIPT_INCOMPLETE",
    chapters: [
      { chapter_number: 2, reasons: ["PLAN_CHAPTER_MISSING"] },
      { chapter_number: 4, reasons: ["CHAPTER_OUT_OF_RANGE"] },
      { chapter_number: 7, reasons: ["CURRENT_PASS_ASSESSMENT_STALE"] },
    ],
  });

  assert.deepEqual(JSON.parse(JSON.stringify(result)), [
    { chapterNumber: 2, reasons: ["缺少已审批的章节任务"], planningIssue: true },
    { chapterNumber: 4, reasons: ["章节超出全书规划范围"], planningIssue: true },
    { chapterNumber: 7, reasons: ["质量审校已过期"], planningIssue: false },
  ]);
  assert.doesNotMatch(JSON.stringify(result), /PLAN_CHAPTER_MISSING|CHAPTER_OUT_OF_RANGE/);
});

test("chapter and reason lists are bounded", () => {
  const reasons = [
    "CHAPTER_MISSING", "CHAPTER_DUPLICATE", "CHAPTER_CONTENT_EMPTY", "CURRENT_DRAFT_MISSING",
    "CURRENT_DRAFT_MISMATCH", "CURRENT_PASS_ASSESSMENT_MISSING", "CURRENT_PASS_ASSESSMENT_MISMATCH",
    "CURRENT_PASS_ASSESSMENT_STALE", "CURRENT_PASS_ASSESSMENT_INVALID", "PLAN_CHAPTER_MISSING",
    "CHAPTER_OUT_OF_RANGE", "UNKNOWN_REASON",
  ];
  const result = helper.normalizeManuscriptExportBlockers(409, {
    code: "MANUSCRIPT_INCOMPLETE",
    chapters: Array.from({ length: 105 }, (_, index) => ({
      chapter_number: index + 1,
      reasons: index === 0 ? reasons : ["CHAPTER_MISSING"],
    })),
  });
  assert.equal(result.length, 100);
  assert.equal(result[0].reasons.length, 10);
  assert.equal(result[0].reasons[9], "还有未展示的检查项");
  assert.equal(result[99].chapterNumber, 100);
});
