const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "timeline-error-summary.ts"), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(compiled, { exports: helper });

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

test("known timeline error codes map to safe labels and preserve valid scene metadata", () => {
  const result = plain(helper.summarizeTimelineErrors([
    { code: "TIMELINE_SEQUENCE_INVALID", scene_id: "scene-1", sequence: 3 },
    { code: "TIMELINE_ORDER_INVALID", scene_id: "scene:2", sequence: 4 },
    { code: "LOCATION_CONFLICT", scene_id: "scene.3", sequence: 5 },
  ]));

  assert.deepEqual(result, {
    total: 3,
    remaining: 0,
    items: [
      { label: "正式场景顺序重复或倒置", sceneId: "scene-1", sequence: 3 },
      { label: "世界时间先后倒置", sceneId: "scene:2", sequence: 4 },
      { label: "同一时间的人物地点存在冲突", sceneId: "scene.3", sequence: 5 },
    ],
  });
});

test("unknown error codes use a generic label and never echo raw server values", () => {
  const result = plain(helper.summarizeTimelineErrors([
    { code: "PRIVATE_TIMELINE_CODE", scene_id: "scene-safe", sequence: 9, secret: "PRIVATE_DETAIL" },
  ]));

  assert.deepEqual(result.items, [{ label: "未分类的正式时间线错误", sceneId: "scene-safe", sequence: 9 }]);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_TIMELINE_CODE|PRIVATE_DETAIL/);
});

test("malformed rows are ignored instead of becoming synthetic timeline errors", () => {
  const result = plain(helper.summarizeTimelineErrors([
    null,
    [],
    "PRIVATE_ROW",
    { sequence: 2 },
    { code: 12, scene_id: "scene-4", sequence: 4 },
    { code: "TIMELINE_ORDER_INVALID", scene_id: "bad id with spaces", sequence: Number.MAX_SAFE_INTEGER + 1 },
  ]));

  assert.deepEqual(result, {
    total: 1,
    remaining: 0,
    items: [{ label: "世界时间先后倒置", sceneId: null, sequence: null }],
  });
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_ROW|bad id with spaces/);
});

test("summary details are capped at 50 while retaining the true count", () => {
  const result = plain(helper.summarizeTimelineErrors(Array.from({ length: 51 }, (_, index) => ({
    code: "TIMELINE_SEQUENCE_INVALID",
    scene_id: `scene-${index + 1}`,
    sequence: index + 1,
  }))));

  assert.equal(result.total, 51);
  assert.equal(result.items.length, 50);
  assert.equal(result.remaining, 1);
  assert.equal(result.items[49].sceneId, "scene-50");
});
