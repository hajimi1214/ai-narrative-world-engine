const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const pagePath = path.join(__dirname, "projects", "[id]", "chapters", "page.tsx");
const helperPath = path.join(__dirname, "chapter-markdown-export.ts");
const pageSource = fs.readFileSync(pagePath, "utf8");
const page = ts.createSourceFile(pagePath, pageSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

function compileModule(source, fileName, bindings = {}) {
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(compiled, { exports, ...bindings });
  return exports;
}

function functionDeclaration(sourceFile, name) {
  const declaration = sourceFile.statements.find((statement) =>
    ts.isFunctionDeclaration(statement) && statement.name?.text === name,
  );
  assert.ok(declaration, `${name} should be defined`);
  return declaration;
}

function variableInitializer(sourceFile, name) {
  let initializer;
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) {
      initializer = node.initializer;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  assert.ok(initializer, `${name} download handler should exist`);
  return initializer;
}

const helperSource = fs.readFileSync(helperPath, "utf8");
const helperFile = ts.createSourceFile(helperPath, helperSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const helper = compileModule(`${functionDeclaration(helperFile, "chapterMarkdownExport").getText(helperFile)}\nexports.chapterMarkdownExport = chapterMarkdownExport;`, helperPath);
const safeProjectId = compileModule(`${functionDeclaration(page, "safeOfflineChapterProjectId").getText(page)}\nexports.safeOfflineChapterProjectId = safeOfflineChapterProjectId;`, pagePath).safeOfflineChapterProjectId;

function createDownloadHarness(handlerName, state) {
  const events = [];
  const anchor = {
    set download(fileName) { events.push(["download", fileName]); },
    click() { events.push(["click"]); },
    remove() { events.push(["remove"]); },
  };
  class BlobStub {
    constructor(parts, options) {
      this.parts = parts;
      this.options = options;
      events.push(["blob", parts, options]);
    }
  }
  const context = {
    ...state,
    safeOfflineChapterProjectId: safeProjectId,
    chapterMarkdownExport: helper.chapterMarkdownExport,
    Blob: BlobStub,
    URL: {
      createObjectURL(blob) { events.push(["url", blob]); return "blob:chapter-markdown"; },
      revokeObjectURL(url) { events.push(["revoke", url]); },
    },
    document: {
      createElement(tag) { assert.equal(tag, "a"); events.push(["anchor"]); return anchor; },
      body: { appendChild(value) { events.push(["append", value]); } },
    },
    window: { setTimeout(callback, delay) { events.push(["timeout", delay]); } },
  };
  const handlerSource = variableInitializer(page, handlerName).getText(page);
  const module = compileModule(`exports.handler = ${handlerSource};`, pagePath, context);
  return { events, handler: module.handler };
}

test("chapter Markdown formatting keeps Unicode headings and multiline Markdown prose verbatim", () => {
  const title = "潮汐🌊与北向信号";
  const prose = "第一段。\n\n**第二段**保留格式。\n- 第三段";

  assert.equal(helper.chapterMarkdownExport(title, prose), `# ${title}\n\n${prose}`);
  assert.equal(helper.chapterMarkdownExport("空正文", ""), "# 空正文\n\n");
});

test("offline chapter Markdown download exports the current local draft under a safe project filename", () => {
  const title = "离线草稿🌊";
  const content = "只保存在本机的正文\n\n第二段**原样保留**";
  const download = createDownloadHarness("downloadOfflineWritingMarkdown", {
    planChapter: { id: "plan-3", number: 3, title },
    offlineWriting: true,
    importingOfflineWriting: false,
    offlineContent: content,
    params: { id: "project unsafe/3" },
  });

  download.handler();

  const blob = download.events.find(([kind]) => kind === "blob");
  assert.deepEqual(Array.from(blob[1]), [`# ${title}\n\n${content}`]);
  assert.equal(blob[2].type, "text/markdown;charset=utf-8");
  assert.ok(download.events.some(([kind, fileName]) => kind === "download" && fileName === `${safeProjectId("project unsafe/3")}-第3章-本机离线稿.md`));
  assert.doesNotMatch(variableInitializer(page, "downloadOfflineWritingMarkdown").getText(page), /\b(?:api|fetch)\s*\(/);
});

test("offline chapter Markdown download is unavailable without an active local draft or during import", () => {
  for (const state of [
    { planChapter: null, offlineWriting: true, importingOfflineWriting: false, offlineContent: "" },
    { planChapter: { number: 3 }, offlineWriting: false, importingOfflineWriting: false, offlineContent: "" },
    { planChapter: { number: 3 }, offlineWriting: true, importingOfflineWriting: true, offlineContent: "" },
  ]) {
    const download = createDownloadHarness("downloadOfflineWritingMarkdown", { params: { id: "project-1" }, ...state });
    download.handler();
    assert.equal(download.events.length, 0);
  }
  assert.match(pageSource, /onClick=\{downloadOfflineWritingMarkdown\}[^>]*disabled=\{importingOfflineWriting\}[^>]*>[^<]*<Download size=\{15\} \/>下载 Markdown/);
});

test("editor Markdown download exports the current editor buffer, including unsaved text", () => {
  const title = "风暴预警🌪️";
  const content = "编辑框中的未保存正文\n\n修改中的结尾";
  const download = createDownloadHarness("downloadEditMarkdown", {
    row: { number: 7, title },
    editContent: content,
    params: { id: "project-2" },
  });

  download.handler();

  const blob = download.events.find(([kind]) => kind === "blob");
  assert.deepEqual(Array.from(blob[1]), [`# ${title}\n\n${content}`]);
  assert.equal(blob[2].type, "text/markdown;charset=utf-8");
  assert.ok(download.events.some(([kind, fileName]) => kind === "download" && fileName === "project-2-第7章-编辑稿.md"));
  assert.doesNotMatch(variableInitializer(page, "downloadEditMarkdown").getText(page), /\b(?:api|fetch)\s*\(/);
});

test("editor Markdown download is inert without a selected chapter row", () => {
  const download = createDownloadHarness("downloadEditMarkdown", { row: null, editContent: "编辑中", params: { id: "project-2" } });

  download.handler();

  assert.equal(download.events.length, 0);
  assert.match(pageSource, /onClick=\{downloadEditMarkdown\}[^>]*disabled=\{importingEdit\}[^>]*>[^<]*<Download size=\{15\} \/>下载编辑稿 Markdown/);
});
