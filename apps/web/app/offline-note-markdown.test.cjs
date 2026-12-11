const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "offline-notes.ts"), "utf8");
const pageSource = fs.readFileSync(path.join(__dirname, "projects", "[id]", "offline-notes", "page.tsx"), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const api = {};
vm.runInNewContext(compiled, { exports: api, TextDecoder });

test("Markdown export keeps Unicode title, body paragraphs, and Markdown characters verbatim", () => {
  const note = { title: "潮汐🌊线索", body: "第一段\n\n**第二段** `代码`\n- 列表" };

  assert.equal(api.offlineNoteMarkdown(note), `# ${note.title}\n\n${note.body}`);
});

test("Markdown export preserves an empty or whitespace-only body", () => {
  assert.equal(api.offlineNoteMarkdown({ title: "空白", body: "  \n\n" }), "# 空白\n\n  \n\n");
});

test("Markdown export includes readable local save time only when a valid timestamp is supplied", () => {
  const note = { title: "草稿", body: "正文" };
  const savedAt = "2026-12-11T08:09:10.000Z";

  assert.equal(
    api.offlineNoteMarkdown(note, savedAt),
    `# 草稿\n\n正文\n\n---\n\n本机保存时间：${new Date(savedAt).toLocaleString("zh-CN")}`,
  );
  assert.equal(api.offlineNoteMarkdown(note), "# 草稿\n\n正文");
  assert.equal(api.offlineNoteMarkdown(note, "not-a-date"), "# 草稿\n\n正文");
});

test("Markdown download stays project-scoped and uses the local text/markdown download flow", () => {
  const download = pageSource.match(/function downloadMarkdown\(\) \{([\s\S]*?)\n  \}/)?.[1];
  assert.ok(download, "the offline notes page should expose its Markdown download handler");
  assert.match(download, /if \(!projectLoaded \|\| projectIdChanged\(\)\) return;/);
  assert.match(download, /dirty \? undefined : \(savedAt \|\| undefined\)/);
  assert.match(download, /type: "text\/markdown;charset=utf-8"/);
  assert.match(download, /offlineNoteExportFilename\(params\.id, "md"\)/);
  assert.match(pageSource, /onClick=\{downloadMarkdown\}[^>]*>\s*<Download size=\{15\} \/>下载 Markdown/);
});
