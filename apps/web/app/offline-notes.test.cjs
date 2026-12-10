const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "offline-notes.ts"), "utf8");
const pageSource = fs.readFileSync(path.join(__dirname, "projects", "[id]", "offline-notes", "page.tsx"), "utf8");
const code = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const api = {};
vm.runInNewContext(code, { exports: api, TextDecoder });

const note = { title: "潮汐线索", body: "第一段记录。\n\n第二段想法。" };

test("offline note keys are isolated by project", () => {
  const first = api.offlineNoteKey("project-1");

  assert.equal(first, "nwe-offline-note:v1:project-1");
  assert.notEqual(api.offlineNoteKey("project-2"), first);
  assert.equal(api.offlineNoteKey("project-1"), first);
});

test("a saved note round-trips its title, paragraphs, and timestamp", () => {
  const savedAt = "2026-12-10T01:02:03.000Z";
  const raw = api.serializeOfflineNote(note, savedAt);
  const restored = api.parseOfflineNote(raw);

  assert.equal(typeof raw, "string");
  assert.deepEqual(JSON.parse(JSON.stringify(restored)), { ...note, saved_at: savedAt });
  assert.equal(JSON.parse(raw).schema_version, "offline-note.v1");
});

test("corrupt or unsupported local notes fail closed", () => {
  for (const raw of [null, "{", "", "[]", "null", "{}", JSON.stringify({ schema_version: "offline-note.unsupported", ...note })]) {
    assert.equal(api.parseOfflineNote(raw), null, `unexpectedly accepted ${JSON.stringify(raw)}`);
  }
});

test("TXT export keeps the title and separates note paragraphs", () => {
  const text = api.offlineNoteText(note);

  assert.match(text, /潮汐线索/);
  assert.match(text, /第一段记录。\n\n第二段想法。/);
  assert.ok(text.indexOf(note.title) < text.indexOf("第一段记录。"));
});

test("TXT import preserves UTF-8 paragraphs and uses the filename as its title", async () => {
  const bytes = new TextEncoder().encode(note.body);
  const imported = await api.readOfflineNoteFile({
    name: "潮汐线索.TXT",
    size: bytes.byteLength,
    arrayBuffer: async () => bytes.buffer,
  });

  assert.deepEqual(JSON.parse(JSON.stringify(imported)), note);
});

test("JSON backup import preserves its title and paragraphs from the versioned envelope", async () => {
  const savedAt = "2026-12-10T01:02:03.000Z";
  const raw = api.serializeOfflineNote(note, savedAt);
  const bytes = new TextEncoder().encode(raw);
  const imported = await api.readOfflineNoteFile({
    name: "tidal-echo.JSON",
    size: bytes.byteLength,
    arrayBuffer: async () => bytes.buffer,
  });

  assert.deepEqual(JSON.parse(JSON.stringify(imported)), note);
  assert.equal(JSON.parse(raw).schema_version, "offline-note.v1");
});

test("JSON import rejects malformed, unsupported, and invalid-timestamp backups", async () => {
  const invalidBackups = [
    "{",
    JSON.stringify({ schema_version: "offline-note.unsupported", ...note, saved_at: "2026-12-10T01:02:03.000Z" }),
    JSON.stringify({ schema_version: "offline-note.v1", ...note, saved_at: "not-a-date" }),
  ];

  for (const raw of invalidBackups) {
    const bytes = new TextEncoder().encode(raw);
    await assert.rejects(api.readOfflineNoteFile({
      name: "backup.json",
      size: bytes.byteLength,
      arrayBuffer: async () => bytes.buffer,
    }), /不是有效的离线便笺备份/);
  }
});

test("TXT import rejects other files, invalid UTF-8, empty content, and oversized files before replacement", async () => {
  let reads = 0;
  const file = (name, size, bytes = new Uint8Array()) => ({ name, size, arrayBuffer: async () => { reads += 1; return bytes.buffer; } });

  await assert.rejects(api.readOfflineNoteFile(file("draft.md", 0)), /只能导入/);
  await assert.rejects(api.readOfflineNoteFile(file("large.txt", 1024 * 1024 + 1)), /不能超过/);
  assert.equal(reads, 0, "invalid type and excessive size do not read file contents");
  await assert.rejects(api.readOfflineNoteFile(file("broken.txt", 1, new Uint8Array([0xff]))), /有效的 UTF-8/);
  await assert.rejects(api.readOfflineNoteFile(file("empty.txt", 0)), /内容为空/);
});

test("page import confirms replacing saved notes and remains outside server draft and API flows", () => {
  assert.match(pageSource, /window\.confirm\("导入将替换当前本机便笺/);
  assert.match(pageSource, /<div data-no-page-draft>/);
  assert.match(pageSource, /readOfflineNoteFile\(file\)/);
  assert.match(pageSource, /accept="\.txt,\.json,text\/plain,application\/json"/);
  assert.match(pageSource, /下载 JSON 备份/);
  assert.match(pageSource, /导入 TXT \/ JSON/);
  const importIndex = pageSource.indexOf("const imported = await readOfflineNoteFile(file)");
  const persistIndex = pageSource.indexOf("persist(imported, false)", importIndex);
  assert.ok(importIndex >= 0 && persistIndex > importIndex, "the file must validate before imported content is persisted");
  assert.match(pageSource, /未导入|现有便笺未更改/);
  assert.doesNotMatch(pageSource, /\bapi\s*\(/);
});

test("a validated import can restore corrupt local data only after explicit confirmation", () => {
  const filePicker = pageSource.match(/<input ref=\{importInput\}[\s\S]*?onChange=\{[^\n]*\}\s*\/>/);
  assert.ok(filePicker, "the local note file picker must remain available in the page");
  assert.match(pageSource, /loadState\s*===\s*"ready"\s*\|\|\s*loadState\s*===\s*"corrupt"|loadState\s*===\s*"corrupt"\s*\|\|\s*loadState\s*===\s*"ready"|loadState\s*!==\s*"ready"\s*&&\s*loadState\s*!==\s*"corrupt"|\[\s*"ready"\s*,\s*"corrupt"\s*\]\.includes\(loadState\)/, "import controls must allow both ready and corrupt notes while retaining other state gates");

  const handlerStart = pageSource.indexOf("async function importTextFile(");
  const handlerEnd = pageSource.indexOf("\n  function editTitle", handlerStart);
  const handler = pageSource.slice(handlerStart, handlerEnd);
  const parseIndex = handler.indexOf("readOfflineNoteFile(file)");
  const confirmIndex = handler.indexOf("window.confirm(");
  const cancelReturnIndex = handler.indexOf("return;", confirmIndex);
  const persistIndex = handler.indexOf("persist(imported, false)");

  assert.match(handler, /loadState\s*===\s*"corrupt"/, "corrupt data must take the explicit replacement confirmation path");
  assert.ok(parseIndex >= 0 && confirmIndex > parseIndex, "the selected backup must validate before asking to replace corrupt data");
  assert.ok(cancelReturnIndex > confirmIndex && persistIndex > cancelReturnIndex, "cancelling replacement must return before localStorage persistence");
  assert.match(handler, /if\s*\(replacingCorrupt\)\s*\{\s*if\s*\(!window\.confirm\([\s\S]*?\)\)\s*return\s*;/, "a rejected corrupt-data confirmation must return before persistence");
});

test("switching projects masks the old note and disables controls until the new project is loaded", () => {
  const readiness = pageSource.match(/const\s+(\w+)\s*=\s*loadedProjectId\s*===\s*params\.id/);
  assert.ok(readiness, "current project readiness must compare loadedProjectId with params.id");
  const readyName = readiness[1];

  assert.match(pageSource, new RegExp(`fieldsDisabled\\s*=\\s*[^;]*\\b${readyName}\\b`), "editing and save controls must use the project readiness gate");
  const maskedValues = pageSource.match(new RegExp(`value=\\{[^}]*\\b${readyName}\\b`, "g")) || [];
  assert.ok(maskedValues.length >= 2, "title and body values must both be masked before the current project loads");
  const sharedDisabledGates = pageSource.match(/disabled=\{fieldsDisabled\}/g) || [];
  const projectDisabledGates = pageSource.match(new RegExp(`disabled=\\{[^}]*\\b${readyName}\\b`, "g")) || [];
  assert.ok(sharedDisabledGates.length >= 4, "download, edit, and save controls must use the shared disabled gate");
  assert.ok(projectDisabledGates.length >= 2, "both import controls must be disabled until the active project loads");
});

test("the current project id becomes ready only after its local note is read", () => {
  const readIndex = pageSource.indexOf("window.localStorage.getItem(offlineNoteKey(projectId))");
  const readyIndex = pageSource.indexOf("setLoadedProjectId(projectId)", readIndex);

  assert.ok(readIndex >= 0, "the active project note must be read from localStorage");
  assert.ok(readyIndex > readIndex, "the page must not expose the project as ready before loading its note");
  assert.match(pageSource, /\},\s*\[params\.id\]\)/, "changing params.id must reload project-local state");
});
