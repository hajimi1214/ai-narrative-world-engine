const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "chapter-list-filter.ts"), "utf8");
const code = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(code, { exports: helper });

const chapters = [
  { number: 2, title: "潮线", quality_status: "PASS", chapter: { status: "APPROVED" } },
  { number: 12, title: "Storm Warning", quality_status: "REPAIR_REQUIRED", chapter: { status: "DRAFT" } },
  { number: 23, title: "终章", quality_status: "NOT_ASSESSED", task_locked: false, chapter: null },
];

test("chapter search matches number, title, status, and task lock state", () => {
  assert.deepEqual(JSON.parse(JSON.stringify(helper.filterChapterList(chapters, "12").map((item) => item.number))), [12]);
  assert.deepEqual(JSON.parse(JSON.stringify(helper.filterChapterList(chapters, "第 2 章").map((item) => item.number))), [2]);
  assert.deepEqual(JSON.parse(JSON.stringify(helper.filterChapterList(chapters, "潮线").map((item) => item.number))), [2]);
  assert.deepEqual(JSON.parse(JSON.stringify(helper.filterChapterList(chapters, "repair_required").map((item) => item.number))), [12]);
  assert.deepEqual(JSON.parse(JSON.stringify(helper.filterChapterList(chapters, "待锁定").map((item) => item.number))), [23]);
  assert.deepEqual(JSON.parse(JSON.stringify(helper.filterChapterList(chapters, "1").map((item) => item.number))), []);
});

test("empty search returns all chapters and no match returns an empty list", () => {
  assert.equal(helper.filterChapterList(chapters, "  "), chapters);
  assert.deepEqual(JSON.parse(JSON.stringify(helper.filterChapterList(chapters, "no such chapter"))), []);
});

test("quality status filter includes only exact PASS rows as passed", () => {
  const rows = [
    { number: 1, quality_status: "PASS" },
    { number: 2, quality_status: "REPAIR_REQUIRED" },
    { number: 3, quality_status: "NOT_ASSESSED" },
    { number: 4 },
  ];

  assert.deepEqual(JSON.parse(JSON.stringify(helper.filterChapterQuality(rows, "passed").map((item) => item.number))), [1]);
  assert.deepEqual(JSON.parse(JSON.stringify(helper.filterChapterQuality(rows, "not-passed").map((item) => item.number))), [2, 3, 4]);
  assert.equal(helper.filterChapterQuality(rows, "all"), rows);
});
