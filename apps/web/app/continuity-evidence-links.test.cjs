const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "continuity-evidence-links.ts"), "utf8");
const pageSource = fs.readFileSync(path.join(__dirname, "projects", "[id]", "continuity", "page.tsx"), "utf8");
const code = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(code, { exports: helper });

test("positive safe integer chapter numbers create a chapter-workbench deep link", () => {
  assert.equal(
    helper.continuityEvidenceChapterHref("tidal-echo", 12),
    "/projects/tidal-echo/chapters?chapter_number=12",
  );
});

test("missing or non-numeric chapter numbers do not create a link", () => {
  for (const chapterNumber of [undefined, null, "12", "", true, {}]) {
    assert.equal(helper.continuityEvidenceChapterHref("tidal-echo", chapterNumber), null);
  }
});

test("zero, negative, fractional, and unsafe integers do not create a link", () => {
  for (const chapterNumber of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(helper.continuityEvidenceChapterHref("tidal-echo", chapterNumber), null);
  }
});

test("non-finite chapter numbers do not create a link", () => {
  for (const chapterNumber of [NaN, Infinity, -Infinity]) {
    assert.equal(helper.continuityEvidenceChapterHref("tidal-echo", chapterNumber), null);
  }
});

test("published scene titles link to valid chapters and remain plain text otherwise", () => {
  assert.match(pageSource, /publishedScenes\.map\(\(item\) => \{ const chapterHref = continuityEvidenceChapterHref\(params\.id, item\.chapter_number\);/);
  assert.ok(pageSource.includes("chapterHref ? <Link href={chapterHref}>第 {item.chapter_number} 章 · 场景 {item.sequence}</Link> : `第 ${item.chapter_number} 章 · 场景 ${item.sequence}`"));
});
