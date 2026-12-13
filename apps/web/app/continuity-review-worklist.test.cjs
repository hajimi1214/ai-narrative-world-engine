const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "continuity-review-worklist.ts"), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(compiled, { exports: helper });

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function incompleteSummary(missing) {
  return {
    status: "INCOMPLETE",
    total: missing.length,
    withWorldTime: 0,
    coveragePercent: 0,
    missing,
  };
}

function createStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem(key) { return values.has(key) ? values.get(key) : null; },
    setItem(key, value) { values.set(key, value); },
  };
}

test("only incomplete published-world-time coverage creates safe review rows", () => {
  const publishedScenes = [{
    scene_id: "scene-1",
    chapter_number: 4,
    sequence: 9,
    world_time: null,
    before_value: "private before",
    after_value: "private after",
    prose: "private scene text",
    structured_payload: { private: "secret payload" },
  }];
  const missing = [{
    scene_id: "scene-1",
    chapter_number: 4,
    sequence: 9,
    world_time: null,
    before_value: "private before",
    after_value: "private after",
    prose: "private scene text",
    structured_payload: { private: "secret payload" },
  }];

  const rows = helper.buildContinuityReviewWorklist("project-a", "snapshot-1", publishedScenes, incompleteSummary(missing));

  assert.deepEqual(plain(rows), [{
    id: "review:project-a:snapshot-1:scene:scene-1",
    chapterNumber: 4,
    sceneId: "scene-1",
    sequence: 9,
    timeStatus: "MISSING_OR_INVALID",
  }]);
  assert.doesNotMatch(JSON.stringify(rows), /private before|private after|private scene text|secret payload/);
});

test("unverifiable and complete coverage never create review rows", () => {
  const scenes = [{ scene_id: "scene-1", chapter_number: 1, sequence: 1 }];

  assert.deepEqual(plain(helper.buildContinuityReviewWorklist("project-a", "snapshot-1", scenes, {
    status: "UNVERIFIABLE", missing: [{ scene_id: "scene-1", sequence: 1 }],
  })), []);
  assert.deepEqual(plain(helper.buildContinuityReviewWorklist("project-a", "snapshot-1", scenes, {
    status: "COMPLETE", missing: [],
  })), []);
});

test("review rows remain non-persistable without both scene and sequence identity", () => {
  const rows = helper.buildContinuityReviewWorklist("project-a", "snapshot-1", [], incompleteSummary([
    { chapter_number: 4, before_value: "private" },
  ]));

  assert.equal(rows[0].id, null);
  assert.equal(rows[0].chapterNumber, 4);
  assert.equal(rows[0].timeStatus, "MISSING_OR_INVALID");
  assert.throws(() => helper.saveContinuityReviewItem(createStorage(), "project-a", rows[0], {
    status: "VERIFIED", note: "checked",
  }), /缺少稳定定位/);
});

test("review storage keys are namespaced by project", () => {
  const firstKey = helper.continuityReviewStorageKey("project/a");

  assert.match(firstKey, /^nwe-continuity-review:v1:/);
  assert.notEqual(firstKey, helper.continuityReviewStorageKey("project-b"));
  assert.ok(firstKey.endsWith(encodeURIComponent("project/a")));
});

test("all supported review statuses and notes persist for their project", () => {
  const storage = createStorage();
  const row = helper.buildContinuityReviewWorklist("project-a", "snapshot-1", [], incompleteSummary([
    { scene_id: "scene-1", sequence: 0, chapter_number: 1 },
  ]))[0];

  for (const status of ["VERIFIED", "NEEDS_REVISION", "STILL_UNKNOWN"]) {
    helper.saveContinuityReviewItem(storage, "project-a", row, { status, note: `note for ${status}` });
    assert.deepEqual(plain(helper.readContinuityReviewDocument(storage, "project-a").items[row.id]), {
      status, note: `note for ${status}`,
    });
  }

  const document = helper.readContinuityReviewDocument(storage, "project-a");
  assert.deepEqual(plain(document.items[row.id]), { status: "STILL_UNKNOWN", note: "note for STILL_UNKNOWN" });
  assert.deepEqual(plain(helper.readContinuityReviewDocument(storage, "project-b").items), {});
});

test("review documents can be exported without exposing unrelated fields", () => {
  const document = {
    schema_version: 1,
    project_id: "project-a",
    items: {
      "review:project-a:snapshot-1:scene:scene-1": { status: "STILL_UNKNOWN", note: "待核" },
    },
    private_payload: "should not export",
  };
  const exported = helper.serializeContinuityReviewDocument(document);
  assert.deepEqual(JSON.parse(exported), {
    schema_version: 1,
    project_id: "project-a",
    items: {
      "review:project-a:snapshot-1:scene:scene-1": { status: "STILL_UNKNOWN", note: "待核" },
    },
  });
  assert.doesNotMatch(exported, /should not export/);
});

test("review export rejects ids belonging to another project", () => {
  assert.throws(() => helper.serializeContinuityReviewDocument({
    schema_version: 1,
    project_id: "project-a",
    items: { "review:project-b:snapshot-1:scene:scene-1": { status: "VERIFIED", note: "" } },
  }), /归属无效/);
});

test("invalid review statuses are rejected without persisting", () => {
  const storage = createStorage();
  const row = helper.buildContinuityReviewWorklist("project-a", "snapshot-1", [], incompleteSummary([
    { scene_id: "scene-1", sequence: 1 },
  ]))[0];

  assert.throws(() => helper.saveContinuityReviewItem(storage, "project-a", row, {
    status: "GUESSED", note: "not a supported author status",
  }), /格式无效/);
  assert.equal(storage.values.size, 0);
});

test("failed local reads surface a retryable storage error", () => {
  const storage = { getItem() { throw new Error("synthetic storage denial"); } };

  assert.throws(() => helper.readContinuityReviewDocument(storage, "project-a"), /无法读取本机审读记录/);
});

test("failed local writes keep storage unchanged and a retry can save the same draft", () => {
  const values = new Map();
  let failWrites = true;
  const storage = {
    getItem(key) { return values.has(key) ? values.get(key) : null; },
    setItem(key, value) {
      if (failWrites) throw new Error("synthetic storage denial");
      values.set(key, value);
    },
  };
  const row = helper.buildContinuityReviewWorklist("project-a", "snapshot-1", [], incompleteSummary([
    { scene_id: "scene-1", sequence: 1 },
  ]))[0];
  const draft = { status: "NEEDS_REVISION", note: "review after checking" };

  assert.throws(() => helper.saveContinuityReviewItem(storage, "project-a", row, draft), /当前编辑仍保留/);
  assert.equal(values.size, 0);
  failWrites = false;
  helper.saveContinuityReviewItem(storage, "project-a", row, draft);

  assert.deepEqual(plain(helper.readContinuityReviewDocument(storage, "project-a").items[row.id]), draft);
});
