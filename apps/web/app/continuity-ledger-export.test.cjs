const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "continuity-ledger-export.ts"), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(compiled, { exports: helper });

const build = helper.buildContinuityLedgerExport;

const eventFixture = (overrides = {}) => ({
  id: "event-1",
  event_type: "CHARACTER_STATE_CHANGED",
  source_type: "SCENE",
  source_id: "scene-1",
  scene_id: "scene-1",
  sequence: 12,
  ordinal: 1,
  world_time: "2062-09-18T10:00:00Z",
  origin: "CANON",
  active: true,
  checkpoint_id: "checkpoint-1",
  target_type: "CHARACTER",
  target_id: "character-1",
  path: "emotional_state.trust",
  before_value: "疑虑",
  after_value: "信任",
  structured_payload: { reason: "共同保留原始数据" },
  event_fingerprint: "event-fingerprint-1",
  ...overrides,
});

const foreshadowingFixture = (overrides = {}) => ({
  id: "foreshadow-1",
  foreshadow_ref: "F01",
  title: "提前二十年的警报",
  description: "一份预警的生成时间早于系统建成时间。",
  source_volume_id: "volume-1",
  source_chapter_id: "chapter-1",
  status: "SEEDED",
  earliest_payoff_volume: 1,
  target_payoff_volume: 1,
  allowed_reveal_level: "HINT",
  related_character_ids: ["character-1"],
  related_fact_ids: ["fact-1"],
  aliases: ["旧警报", "提前生成记录"],
  ...overrides,
});

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

test("ledger export wraps data with the versioned schema and independent-read marker", () => {
  const result = build("project-tidal-echo", [], []);

  assert.equal(result.schema_version, "narrative-ledger-export.v1");
  assert.equal(result.project_id, "project-tidal-echo");
  assert.equal(result.consistency, "independent_api_reads");
  assert.ok(Number.isFinite(Date.parse(result.exported_at)));
});

test("timeline export includes active and inactive events and counts both", () => {
  const events = [
    eventFixture({ id: "event-active", active: true }),
    eventFixture({ id: "event-inactive", active: false, event_type: "SUPERSEDED" }),
  ];
  const result = build("project-tidal-echo", events, []);

  assert.equal(result.timeline.active_only, false);
  assert.equal(result.timeline.event_count, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(result.timeline.events)), events);
});

test("foreshadowing export counts entries and preserves their API fields", () => {
  const entries = [
    foreshadowingFixture(),
    foreshadowingFixture({
      id: "foreshadow-2",
      foreshadow_ref: "F02",
      status: "PAID_OFF",
      related_character_ids: [],
      aliases: [],
    }),
  ];
  const result = build("project-tidal-echo", [], entries);

  assert.equal(result.foreshadowings.count, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(result.foreshadowings.entries)), entries);
});

test("empty ledgers export with zero counts", () => {
  const result = build("project-empty", [], []);

  assert.equal(result.timeline.active_only, false);
  assert.equal(result.timeline.event_count, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(result.timeline.events)), []);
  assert.equal(result.foreshadowings.count, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(result.foreshadowings.entries)), []);
});

test("ledger export does not mutate frozen API responses", () => {
  const events = deepFreeze([eventFixture({ active: false })]);
  const entries = deepFreeze([foreshadowingFixture()]);
  const before = JSON.stringify({ events, entries });

  build("project-tidal-echo", events, entries);

  assert.equal(JSON.stringify({ events, entries }), before);
});
