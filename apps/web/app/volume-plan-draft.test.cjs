const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "volume-plan-draft.ts"), "utf8");
const code = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const api = {};
vm.runInNewContext(code, { exports: api });

const checkpoint = {
  run_id: "run-1",
  source_snapshot_id: "snapshot-1",
  next_volume_id: "volume-2",
};

test("draft storage keys are scoped to every project, volume, and checkpoint identity", () => {
  const key = api.volumePlanDraftStorageKey("project-1", "volume-1", checkpoint);

  assert.ok(key);
  assert.notEqual(api.volumePlanDraftStorageKey("project-2", "volume-1", checkpoint), key);
  assert.notEqual(api.volumePlanDraftStorageKey("project-1", "volume-other", checkpoint), key);
  for (const field of Object.keys(checkpoint)) {
    assert.notEqual(
      api.volumePlanDraftStorageKey("project-1", "volume-1", { ...checkpoint, [field]: `other-${field}` }),
      key,
    );
  }
});

test("draft storage key is unavailable when any checkpoint identity is missing", () => {
  for (const field of Object.keys(checkpoint)) {
    const incomplete = { ...checkpoint, [field]: "" };
    assert.equal(api.volumePlanDraftStorageKey("project-1", "volume-1", incomplete), null);
  }
  assert.equal(api.volumePlanDraftStorageKey("project-1", "volume-1", null), null);
});

test("valid saved draft is restored as a fresh value", () => {
  const saved = { goal: "夺回航道", conflict: "旧港封锁", closingState: '{"航道":"开放"}' };
  const restored = api.parseVolumePlanDraft(JSON.stringify(saved));

  assert.deepEqual(JSON.parse(JSON.stringify(restored)), saved);
  assert.notEqual(restored, saved);
});

test("corrupt or incomplete persisted drafts are ignored", () => {
  for (const value of [null, "", "{", "[]", "null", "{}", JSON.stringify({ goal: "a", conflict: 1, closingState: "{}" })]) {
    assert.equal(api.parseVolumePlanDraft(value), null);
  }
});
