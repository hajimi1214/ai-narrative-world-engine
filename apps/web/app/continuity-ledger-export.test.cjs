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
const summarizePublishedSceneWorldTime = helper.summarizePublishedSceneWorldTime;
const summarizeActiveTimelineWorldTime = helper.summarizeActiveTimelineWorldTime;

test("published scene world-time coverage is complete only for valid timestamps", () => {
  const result = summarizePublishedSceneWorldTime([
    { scene_id: "scene-1", chapter_number: 1, sequence: 4, world_time: " 2062-09-18T10:00:00Z " },
    { scene_id: "scene-2", chapter_number: 1, sequence: 5, world_time: "2062-09-18T11:00:00Z" },
  ], 2);

  assert.deepEqual(JSON.parse(JSON.stringify(result)), {
    status: "COMPLETE",
    total: 2,
    withWorldTime: 2,
    missing: [],
    coveragePercent: 100,
  });
});

test("published scene coverage identifies missing and invalid world times", () => {
  const result = summarizePublishedSceneWorldTime([
    { scene_id: "scene-1", chapter_number: 2, sequence: 8, world_time: null },
    { scene_id: "scene-2", chapter_number: 3, sequence: 11, world_time: "not-a-date" },
    { scene_id: "scene-3", chapter_number: 3, sequence: 12, world_time: "2026-04-01T12:00:00Z" },
  ], 3);

  assert.equal(result.status, "INCOMPLETE");
  assert.equal(result.withWorldTime, 1);
  assert.equal(result.coveragePercent, 33);
  assert.deepEqual(JSON.parse(JSON.stringify(result.missing)), [
    { chapter_number: 2, sequence: 8, scene_id: "scene-1" },
    { chapter_number: 3, sequence: 11, scene_id: "scene-2" },
  ]);
});

test("empty published scene coverage is unverifiable rather than complete", () => {
  assert.deepEqual(JSON.parse(JSON.stringify(summarizePublishedSceneWorldTime([], 0))), {
    status: "UNVERIFIABLE",
    reason: "NO_SCENES",
    total: 0,
    withWorldTime: 0,
    missing: [],
  });
});

test("published scene coverage is unverifiable when the declared count disagrees", () => {
  const result = summarizePublishedSceneWorldTime([
    { scene_id: "scene-1", chapter_number: 1, sequence: 2, world_time: "2026-04-01T12:00:00Z" },
  ], 2);

  assert.equal(result.status, "UNVERIFIABLE");
  assert.equal(result.reason, "COUNT_MISMATCH");
  assert.equal(result.total, 1);
  assert.equal(result.withWorldTime, 1);
  assert.equal("coveragePercent" in result, false);
});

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

test("timeline world-time coverage counts active ledger events and flags invalid times", () => {
  const events = [
    eventFixture({ id: "event-active-valid", active: true, event_type: "SCENE_OCCURRED" }),
    eventFixture({ id: "event-active-missing", active: true, event_type: "STATE_CHANGE", world_time: null }),
    eventFixture({ id: "event-active-invalid", active: true, event_type: "STATE_CHANGE", world_time: "not-a-date" }),
    eventFixture({ id: "event-inactive-missing", active: false, world_time: null }),
    eventFixture({ id: "event-truthy-not-active", active: 1, world_time: null }),
    eventFixture({ id: "event-retcon-no-time", active: true, scene_id: null, event_type: "RETCON_APPLIED", world_time: null }),
    eventFixture({ id: "event-replay-no-time", active: true, scene_id: null, event_type: "REPLAY_COMMITTED", world_time: null }),
  ];
  const result = build("project-tidal-echo", events, []);

  assert.deepEqual(JSON.parse(JSON.stringify(result.timeline.world_time_coverage)), {
    scope: "active_scene_timeline_events",
    count_unit: "scene_timeline_ledger_events",
    status: "INCOMPLETE",
    active_scene_timeline_event_count: 3,
    active_non_scene_event_count: 2,
    events_with_world_time: 1,
    events_missing_world_time: 2,
    coverage_percent: 33,
    missing_events: [
      { event_type: "STATE_CHANGE", scene_id: "scene-1", sequence: 12, ordinal: 1 },
      { event_type: "STATE_CHANGE", scene_id: "scene-1", sequence: 12, ordinal: 1 },
    ],
    semantics: "仅统计 active=true 且类型为 SCENE_OCCURRED 或 STATE_CHANGE 的场景时间线事件；RETCON_APPLIED、REPLAY_COMMITTED 等其他活动账本事件单列且不适用世界时间。此字段覆盖不代表场景数量、时间顺序或整书连续性验收通过。",
  });
  assert.equal(result.timeline.event_count, events.length);
  assert.deepEqual(JSON.parse(JSON.stringify(result.timeline.events)), events);
});

test("timeline world-time coverage reports full active-event coverage", () => {
  const result = build("project-tidal-echo", [
    eventFixture({ active: true, event_type: "SCENE_OCCURRED" }),
    eventFixture({ id: "event-active-2", active: true, event_type: "STATE_CHANGE", world_time: " 2062-09-18T11:00:00Z " }),
  ], []);

  assert.equal(result.timeline.world_time_coverage.status, "COMPLETE");
  assert.equal(result.timeline.world_time_coverage.coverage_percent, 100);
  assert.equal(result.timeline.world_time_coverage.events_missing_world_time, 0);
});

test("timeline world-time coverage is unverifiable without active events", () => {
  const result = build("project-tidal-echo", [
    eventFixture({ active: false, world_time: null }),
    eventFixture({ id: "active-non-scene", active: true, scene_id: null, world_time: null }),
  ], []);

  assert.equal(result.timeline.world_time_coverage.status, "UNVERIFIABLE");
  assert.equal(result.timeline.world_time_coverage.active_scene_timeline_event_count, 0);
  assert.equal(result.timeline.world_time_coverage.active_non_scene_event_count, 1);
  assert.equal(result.timeline.world_time_coverage.coverage_percent, null);
  assert.deepEqual(JSON.parse(JSON.stringify(result.timeline.world_time_coverage.missing_events)), []);
});

test("timeline world-time coverage lists only safe identifiers for missing or invalid times", () => {
  const result = summarizeActiveTimelineWorldTime([
    { active: true, event_type: "SCENE_OCCURRED", scene_id: "scene-no-time", sequence: 0, ordinal: 0, world_time: "", structured_payload: { prose: "private text" } },
    { active: true, event_type: "STATE_CHANGE", scene_id: "scene-invalid-time", sequence: 4, ordinal: 2, world_time: "not-a-date", before_value: "private before", after_value: "private after" },
    { active: true, event_type: "STATE_CHANGE", world_time: "", source_id: "secret-source", structured_payload: { prose: "private text" } },
    null,
  ]);

  assert.equal(result.active_scene_timeline_event_count, 3);
  assert.equal(result.events_missing_world_time, 3);
  assert.deepEqual(JSON.parse(JSON.stringify(result.missing_events)), [
    { event_type: "SCENE_OCCURRED", scene_id: "scene-no-time", sequence: 0, ordinal: 0 },
    { event_type: "STATE_CHANGE", scene_id: "scene-invalid-time", sequence: 4, ordinal: 2 },
    { event_type: "STATE_CHANGE" },
  ]);
  assert.doesNotMatch(JSON.stringify(result.missing_events), /private text|private before|private after|secret-source/);
});

test("an empty active scene timeline is unverifiable", () => {
  const result = build("project-empty", [], []).timeline.world_time_coverage;

  assert.equal(result.status, "UNVERIFIABLE");
  assert.equal(result.active_scene_timeline_event_count, 0);
  assert.equal(result.active_non_scene_event_count, 0);
  assert.equal(result.coverage_percent, null);
  assert.deepEqual(JSON.parse(JSON.stringify(result.missing_events)), []);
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

test("Markdown ledger reports incomplete world-time coverage and safe missing-event identifiers", () => {
  const report = build("project-tidal-echo", [
    eventFixture({ id: "valid", active: true, event_type: "SCENE_OCCURRED" }),
    eventFixture({ id: "missing", active: true, event_type: "STATE_CHANGE", scene_id: "scene-missing", world_time: null }),
    eventFixture({ id: "retcon", active: true, event_type: "RETCON_APPLIED", scene_id: null, world_time: null }),
  ], []);
  const markdown = helper.narrativeLedgerExportMarkdown(report);

  assert.match(markdown, /适用时间统计状态：`INCOMPLETE`/);
  assert.match(markdown, /含有效世界时间：`1`/);
  assert.match(markdown, /缺少有效世界时间：`1`/);
  assert.match(markdown, /覆盖百分比：`50`/);
  assert.match(markdown, /场景事件数（不适用）：`1`/);
  assert.match(markdown, /scene-missing/);
  assert.match(markdown, /RETCON_APPLIED/);
  assert.match(markdown, /覆盖率不代表时间顺序或整书连续性通过/);
});

test("Markdown ledger preserves seeded and paid-off foreshadowing status and payoff metadata", () => {
  const report = build("project-tidal-echo", [], [
    foreshadowingFixture({ status: "SEEDED" }),
    foreshadowingFixture({
      id: "foreshadow-2",
      foreshadow_ref: "F02",
      title: "潮汐记录的回声",
      status: "PAID_OFF",
      earliest_payoff_volume: 2,
      target_payoff_volume: 3,
    }),
  ]);
  const markdown = helper.narrativeLedgerExportMarkdown(report);

  for (const value of ["SEEDED", "PAID_OFF", "提前二十年的警报", "潮汐记录的回声", "F01", "F02", "2", "3", "HINT", "character-1", "fact-1"]) {
    assert.ok(markdown.includes(value), `Markdown ledger should retain ${value}`);
  }
});

test("Markdown timeline records include only the approved event fields", () => {
  const report = build("project-tidal-echo", [eventFixture({
    event_type: "STATE_CHANGE",
    scene_id: "scene-public",
    before_value: "PRIVATE_BEFORE",
    after_value: "PRIVATE_AFTER",
    structured_payload: { prose: "PRIVATE_STRUCTURED_PROSE" },
    event_fingerprint: "PRIVATE_EVENT_FINGERPRINT",
    api_key: "PRIVATE_API_KEY",
    request_id: "PRIVATE_REQUEST_ID",
  })], [foreshadowingFixture({
    private_note: "PRIVATE_FORESHADOW_NOTE",
    api_key: "PRIVATE_FORESHADOW_API_KEY",
    request_id: "PRIVATE_FORESHADOW_REQUEST_ID",
  })]);
  const markdown = helper.narrativeLedgerExportMarkdown(report);

  for (const allowed of ["STATE_CHANGE", "scene-public", "sequence", "world_time", "CANON", "SCENE", "CHARACTER", "emotional_state.trust"]) {
    assert.ok(markdown.includes(allowed), `Markdown ledger should include allowed field ${allowed}`);
  }
  assert.doesNotMatch(markdown, /PRIVATE_/);
});

test("Markdown timeline records distinguish active from inactive events", () => {
  const report = build("project-tidal-echo", [
    eventFixture({ id: "active-event", active: true }),
    eventFixture({ id: "inactive-event", active: false }),
  ], []);
  const markdown = helper.narrativeLedgerExportMarkdown(report);

  assert.match(markdown, /- `active`：`true`/);
  assert.match(markdown, /- `active`：`false`/);
});

test("Markdown ledger escapes hostile text and does not mutate its input report", () => {
  const entries = [foreshadowingFixture({
    title: "提前警报\n# 恶意标题 <img src=x onerror=alert(1)> `ticks`",
    description: "说明\n[恶意链接](javascript:alert(1)) <svg onload=alert(1)>",
  })];
  const events = [eventFixture({
    scene_id: "scene-1\n## injected",
    before_value: "PRIVATE_BEFORE",
  })];
  const report = build("project-safe", events, entries);
  deepFreeze(report);
  const before = JSON.stringify(report);
  const markdown = helper.narrativeLedgerExportMarkdown(report);
  const outsideInlineCode = markdown.replace(/`[^`]*`/g, "");

  assert.doesNotMatch(markdown, /\n# 恶意标题|\n## injected/);
  assert.doesNotMatch(markdown, /<img\b|<svg\b/i);
  assert.doesNotMatch(outsideInlineCode, /\]\(javascript:/i);
  assert.match(markdown, /&lt;|&#60;/i);
  assert.doesNotMatch(markdown, /PRIVATE_BEFORE/);
  assert.equal(JSON.stringify(report), before, "Markdown rendering must not mutate the ledger report");
});
