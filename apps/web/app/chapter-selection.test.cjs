const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "chapter-selection.ts"), "utf8");
const code = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(code, { exports: helper });

const chapters = [
  { id: "plan-1", number: 1, chapter: { id: "formal-1" } },
  { id: "plan-2", number: 2, chapter: { id: "formal-2" } },
];

test("chapter ID takes precedence over a conflicting chapter number", () => {
  assert.equal(helper.requestedChapterNumber(chapters, "formal-2", "1", 1), 2);
  assert.equal(helper.requestedChapterNumber(chapters, "plan-2", null, 1), 2);
});

test("valid chapter numbers resolve and invalid parameters use the existing fallback", () => {
  assert.equal(helper.requestedChapterNumber(chapters, null, "2"), 2);
  assert.equal(helper.requestedChapterNumber(chapters, "missing", "0", 1), 1);
  assert.equal(helper.requestedChapterNumber(chapters, null, "2.5", 1), 1);
  assert.equal(helper.requestedChapterNumber(chapters, null, "99", 1), 1);
});

test("invalid parameters without an available fallback do not select a chapter", () => {
  assert.equal(helper.requestedChapterNumber(chapters, null, "", null), null);
  assert.equal(helper.requestedChapterNumber(chapters, null, "99", null), null);
});
