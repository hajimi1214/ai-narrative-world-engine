const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "offline-notes.ts"), "utf8");
const code = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const api = {};
vm.runInNewContext(code, { exports: api });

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
