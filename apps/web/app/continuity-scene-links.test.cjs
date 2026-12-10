const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "continuity-scene-links.ts"), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(compiled, { exports: helper });

test("safe scene identifiers produce encoded continuity deep links", () => {
  assert.equal(helper.validContinuitySceneId("scene-1"), "scene-1");
  assert.equal(helper.continuitySceneHref("tidal-echo", " scene:1 "), "/projects/tidal-echo/continuity?scene_id=scene%3A1");
  assert.equal(helper.continuitySceneHref("tidal-echo", "scene-1"), "/projects/tidal-echo/continuity?scene_id=scene-1");
});

test("missing, malformed, overlong, or ambiguous scene ids cannot create deep links", () => {
  for (const value of [undefined, null, "", "   ", "../scene", "scene id", "?scene=1", "x".repeat(121), 4]) {
    assert.equal(helper.validContinuitySceneId(value), null, `unexpectedly accepted ${String(value)}`);
    assert.equal(helper.continuitySceneHref("tidal-echo", value), null);
  }
  assert.equal(helper.continuitySceneIdFromSearchParam(["scene-1", "scene-2"]), null);
  assert.equal(helper.continuitySceneIdFromSearchParam([]), null);
  assert.equal(helper.continuitySceneIdFromSearchParam(["scene-1"]), "scene-1");
});

test("timeline matching is exact and projects only safe event fields", () => {
  const result = JSON.parse(JSON.stringify(helper.continuityTimelineEventsForScene([
    { scene_id: "scene-1", event_type: "SCENE_COMMITTED", sequence: 2, ordinal: 0, world_time: "2042-08-17", structured_payload: "PRIVATE_PAYLOAD" },
    { scene_id: "scene-10", event_type: "SCENE_COMMITTED", sequence: 10, ordinal: 0, world_time: "2042-08-18" },
    { scene_id: "scene-1-extra", event_type: "STATE_CHANGED", sequence: 3, ordinal: 1 },
    null,
    { scene_id: "scene-1", event_type: { private: true }, sequence: Number.MAX_SAFE_INTEGER + 1, ordinal: -1, world_time: "x".repeat(81), before_value: "PRIVATE_BEFORE" },
  ], "scene-1")));

  assert.deepEqual(result, [
    { eventType: "SCENE_COMMITTED", sequence: 2, ordinal: 0, worldTime: "2042-08-17" },
    { eventType: "未知事件类型", sequence: null, ordinal: null, worldTime: null },
  ]);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_PAYLOAD|PRIVATE_BEFORE|scene-10|scene-1-extra/);
});

test("invalid requested scene or non-array event response returns no events", () => {
  assert.deepEqual(JSON.parse(JSON.stringify(helper.continuityTimelineEventsForScene("not-an-event-list", "scene-1"))), []);
  assert.deepEqual(JSON.parse(JSON.stringify(helper.continuityTimelineEventsForScene([{ scene_id: "scene-1" }], "bad id"))), []);
});
