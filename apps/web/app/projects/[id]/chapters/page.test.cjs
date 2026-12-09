const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "page.tsx"), "utf8");
const sourceFile = ts.createSourceFile("page.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const declarations = sourceFile.statements.filter((statement) => ts.isFunctionDeclaration(statement) && ["lengthProgressPercent", "editorLengthProgress", "adjacentChapterNumbers"].includes(statement.name?.text));
assert.equal(declarations.length, 3, "shared chapter calculations and navigation should stay available");
const compiled = ts.transpileModule(`${declarations.map((declaration) => `export ${declaration.getText(sourceFile)}`).join("\n")}`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(compiled, { exports: helper });

let downloadEditInitializer;
const findDownloadEdit = (node) => {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "downloadEdit") {
    downloadEditInitializer = node.initializer;
    return;
  }
  ts.forEachChild(node, findDownloadEdit);
};
findDownloadEdit(sourceFile);
assert.ok(downloadEditInitializer, "the chapter editor should expose its local download handler");
const downloadCompiled = ts.transpileModule(`exports.downloadEdit = ${downloadEditInitializer.getText(sourceFile)};`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;

test("editing counts match Writer CJK characters and contiguous alphanumeric runs", () => {
  const result = helper.editorLengthProgress("潮汐，回声！ A12 test_42\n㐀豈 🌊", 20);
  assert.equal(result.wordCount, 9);
  assert.equal(result.percent, 45);
  assert.equal(helper.editorLengthProgress(" \n，。🌊", 20).wordCount, 0);
});

test("delivery package note explains both formats are included regardless of format selection", () => {
  assert.match(source, /阶段七完整交付包始终同时包含 Markdown 和 TXT，格式选择不会改变 ZIP 内容/);
});

test("delivery package uses a fixed ZIP filename for its fixed dual-format contents", () => {
  assert.match(source, /anchor\.download = "小说-阶段七完整交付包\.zip"/);
});

test("delivery package failures can retry the GET download and clear stale errors", () => {
  assert.match(source, /const \[deliveryExportError, setDeliveryExportError\] = useState\(""\)/);
  const deliveryDownload = source.slice(source.indexOf("const downloadDeliveryPackage = async () => {"), source.indexOf("const downloadVersionHistory = async () => {"));
  assert.match(deliveryDownload, /^const downloadDeliveryPackage = async \(\) => \{\s*setDeliveryExportError\(""\)/);
  assert.match(deliveryDownload, /setDeliveryExportError\(typeof detail\?\.message === "string"[^\n]+\);/);
  assert.match(deliveryDownload, /catch \{ setDeliveryExportError\("阶段七完整交付包导出失败。请检查服务连接后重试。"\); \}/);
  assert.match(source, /\{deliveryExportError && <div className="error-state" role="alert"><span>\{deliveryExportError\}<\/span><button type="button" className="button secondary" onClick=\{\(\) => void downloadDeliveryPackage\(\)\} disabled=\{busy\}>重试下载<\/button><\/div>\}/);
  assert.ok(deliveryDownload.indexOf("setDeliveryExportError(\"\")") < deliveryDownload.indexOf("fetch(`${apiUrl}/projects/${params.id}/manuscript/delivery-package"), "a new download clears the previous failure before retrying the GET");
});

test("editing downloads the current editor text locally as a chapter-numbered UTF-8 text file", () => {
  const text = "潮汐回声\n未保存的编辑稿。🌊";
  const calls = { blobs: [], urls: [], appended: [], clicked: 0, removed: 0, timers: [] };
  class BlobStub {
    constructor(parts, options) { this.parts = parts; this.type = options.type; calls.blobs.push(this); }
  }
  const anchor = {
    href: "", download: "",
    click() { calls.clicked += 1; },
    remove() { calls.removed += 1; },
  };
  const downloadHelper = {};
  vm.runInNewContext(downloadCompiled, {
    exports: downloadHelper,
    editContent: text,
    row: { number: 7 },
    Blob: BlobStub,
    URL: {
      createObjectURL(blob) { calls.urls.push(blob); return "blob:chapter-edit"; },
      revokeObjectURL(url) { calls.revoked = url; },
    },
    document: {
      createElement(tag) { assert.equal(tag, "a"); return anchor; },
      body: { appendChild(value) { calls.appended.push(value); } },
    },
    window: { setTimeout(callback, delay) { calls.timers.push({ callback, delay }); } },
  });

  downloadHelper.downloadEdit();

  assert.equal(calls.blobs.length, 1);
  assert.equal(calls.blobs[0].parts[0], text);
  assert.equal(calls.blobs[0].type, "text/plain;charset=utf-8");
  assert.equal(calls.urls[0], calls.blobs[0]);
  assert.equal(anchor.href, "blob:chapter-edit");
  assert.equal(anchor.download, "第7章-编辑稿.txt");
  assert.deepEqual(calls.appended, [anchor]);
  assert.equal(calls.clicked, 1);
  assert.equal(calls.removed, 1);
  assert.equal(calls.timers[0].delay, 1000);
  calls.timers[0].callback();
  assert.equal(calls.revoked, "blob:chapter-edit");
});

test("editor download is wired to the local handler without an API request", () => {
  assert.match(source, /const downloadEdit = \(\) => \{/);
  const handler = source.slice(source.indexOf("const downloadEdit = () => {"), source.indexOf("const downloadManuscript = async () => {"));
  assert.doesNotMatch(handler, /\b(?:api|fetch|run)\s*\(/);
  assert.match(source, /<button className="secondary" onClick=\{downloadEdit\}><Download size=\{15\} \/>下载编辑稿 TXT<\/button>/);
});

test("editing progress updates from content, handles empty text and caps over-target length", () => {
  assert.equal(helper.editorLengthProgress("", 3).percent, 0);
  assert.equal(helper.editorLengthProgress("潮", 3).percent, 33);
  const overTarget = helper.editorLengthProgress("潮汐回声", 3);
  assert.equal(overTarget.wordCount, 4);
  assert.equal(overTarget.percent, 100);
});

test("saved and editing word progress does not round up before reaching the target", () => {
  assert.equal(helper.lengthProgressPercent(2999, 3000), 99);
  assert.equal(helper.lengthProgressPercent(3000, 3000), 100);
  assert.equal(helper.lengthProgressPercent(3001, 3000), 100);
  assert.equal(helper.editorLengthProgress("潮".repeat(2999), 3000).percent, 99);
  assert.equal(helper.editorLengthProgress("潮".repeat(3000), 3000).percent, 100);
  assert.equal(helper.editorLengthProgress("潮".repeat(3001), 3000).percent, 100);
});

test("whole-book saved progress reuses the downward-rounded chapter target helper", () => {
  assert.match(source, /const bookLengthProgress = totalTargetWords !== null && totalSavedWords !== null\s*\?\s*lengthProgressPercent\(totalSavedWords, totalTargetWords\)\s*:\s*null;/);
});

test("a missing target retains the live count without inventing progress", () => {
  const result = helper.editorLengthProgress("潮汐回声", null);
  assert.equal(result.wordCount, 4);
  assert.equal(result.percent, null);
  assert.equal(helper.lengthProgressPercent(3000, null), null);
});

test("chapter navigation follows chapter number and disables at both ends", () => {
  const chapters = [{ number: 5 }, { number: 1 }, { number: 3 }];
  const first = helper.adjacentChapterNumbers(chapters, 1);
  assert.equal(first.previous, null);
  assert.equal(first.next, 3);
  const middle = helper.adjacentChapterNumbers(chapters, 3);
  assert.equal(middle.previous, 1);
  assert.equal(middle.next, 5);
  const last = helper.adjacentChapterNumbers(chapters, 5);
  assert.equal(last.previous, 3);
  assert.equal(last.next, null);
});

test("chapter navigation reuses guarded chapter selection and the full chapter list", () => {
  assert.match(source, /adjacentChapterNumbers\(evaluation\?\.chapters \|\| \[\], selectedNumber\)/);
  assert.match(source, /aria-label="上一章" onClick=\{\(\) => \{ if \(adjacentChapters\.previous !== null\) selectChapter\(adjacentChapters\.previous\); \}\} disabled=\{busy \|\| adjacentChapters\.previous === null\}/);
  assert.match(source, /aria-label="下一章" onClick=\{\(\) => \{ if \(adjacentChapters\.next !== null\) selectChapter\(adjacentChapters\.next\); \}\} disabled=\{busy \|\| adjacentChapters\.next === null\}/);
  assert.match(source, /const selectChapter = \(number: number, alreadyConfirmed = false\) => \{ if \(!alreadyConfirmed && !leaveEditor\(\)\) return;/);
  assert.match(source, /router\.replace\(`\/projects\/\$\{params\.id\}\/chapters\?chapter_number=\$\{number\}`/);
});

test("page-level retry reloads the current chapter workspace instead of only dismissing the error", () => {
  assert.match(source, /\{error && <ErrorState message=\{error\} retry=\{\(\) => \{ setError\(""\); void load\(true\); \}\} \/>\}/);
  assert.match(source, /const load = async \(keepSelection = false\)/);
});

test("chapter findings distinguish a failed detail read from a successful empty assessment", () => {
  assert.match(source, /setQualityFindingsStatus\(assessmentId \? "loading" : qualityValue\?\.current_assessment \? "failed" : "idle"\)/);
  assert.match(source, /if \(Array\.isArray\(findings\)\) \{[\s\S]*setQualityFindingsStatus\(findings\.length \? "ready" : "empty"\)/);
  assert.match(source, /setQualityFindingsStatus\(qualityValue\?\.current_assessment \? "failed" : "idle"\)/);
  assert.match(source, /逐条审阅意见暂不可用，请刷新状态重试/);
  assert.match(source, /本次评估没有逐条审阅意见/);
  assert.ok(source.indexOf("const latest = drafts?") > source.indexOf("quality\/assessments\/${assessmentId}") , "draft loading should continue after the optional assessment detail request");
});
