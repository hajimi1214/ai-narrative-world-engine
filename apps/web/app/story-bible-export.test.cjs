const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "story-bible-export.ts"), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(compiled, { exports: helper });

const build = helper.buildStoryBibleExport;

const fixtures = () => ({
  characters: [{
    id: "character-1",
    name: "林遥",
    profile: { role: "工程师", age: 29 },
    personality: ["谨慎", "固执"],
    core_values: ["证据"],
    boundaries: { will_not: ["伪造记录"] },
    goals: ["查明预警来源"],
    current_state: { duty: "调查" },
    physical_state: { fatigue: 0 },
    emotional_state: { trust: "动摇" },
    abilities: ["信号分析"],
    voice_profile: { rhythm: "短句" },
    relationships: { "character-2": "旧同事" },
    secrets: ["母亲曾参与灾后档案整理"],
    narrative_relevance: "主视角人物",
    active: true,
    api_key: "PRIVATE_CHARACTER_API_KEY",
    prompt: "PRIVATE_CHARACTER_PROMPT",
  }],
  worldEntities: [{
    id: "entity-1",
    entity_type: "LOCATION",
    name: "潮镜市",
    profile: { setting: "海上城市" },
    active: true,
    secret: "PRIVATE_ENTITY_SECRET",
  }],
  canonFacts: [{
    id: "fact-1",
    fact_type: "HISTORY",
    proposition: "预警系统于 2042 年正式建成。",
    data: { locked_at: "2042-01-01" },
    locked: true,
    request_id: "PRIVATE_FACT_REQUEST_ID",
  }],
  storyThreads: [{
    id: "thread-1",
    title: "提前二十年的警报",
    type: "MYSTERY",
    status: "OPEN",
    weight: 1,
    goal: "追查警报生成源头",
    progress: 0,
    state: { clues: 1 },
    prompt: "PRIVATE_THREAD_PROMPT",
  }],
});

test("story bible export has the versioned schema, project id, and valid timestamp", () => {
  const result = build("project-tidal-echo", [], [], [], []);

  assert.equal(result.schema_version, "story-bible.v1");
  assert.equal(result.project_id, "project-tidal-echo");
  assert.equal(typeof result.exported_at, "string");
  assert.ok(Number.isFinite(Date.parse(result.exported_at)));
});

test("all five resource groups preserve their approved fields and exclude unapproved fields", () => {
  const input = fixtures();
  const result = build(
    "project-tidal-echo",
    input.characters,
    input.worldEntities,
    input.canonFacts,
    input.storyThreads,
  );

  assert.deepEqual(JSON.parse(JSON.stringify(result.characters)), [{
    id: "character-1",
    name: "林遥",
    profile: { role: "工程师", age: 29 },
    personality: ["谨慎", "固执"],
    core_values: ["证据"],
    boundaries: { will_not: ["伪造记录"] },
    goals: ["查明预警来源"],
    current_state: { duty: "调查" },
    physical_state: { fatigue: 0 },
    emotional_state: { trust: "动摇" },
    abilities: ["信号分析"],
    voice_profile: { rhythm: "短句" },
    relationships: { "character-2": "旧同事" },
    secrets: ["母亲曾参与灾后档案整理"],
    narrative_relevance: "主视角人物",
    active: true,
  }]);
  assert.deepEqual(JSON.parse(JSON.stringify(result.world_entities)), [{
    id: "entity-1", entity_type: "LOCATION", name: "潮镜市",
    profile: { setting: "海上城市" }, active: true,
  }]);
  assert.deepEqual(JSON.parse(JSON.stringify(result.canon_facts)), [{
    id: "fact-1", fact_type: "HISTORY", proposition: "预警系统于 2042 年正式建成。",
    data: { locked_at: "2042-01-01" }, locked: true,
  }]);
  assert.deepEqual(JSON.parse(JSON.stringify(result.story_threads)), [{
    id: "thread-1", title: "提前二十年的警报", type: "MYSTERY", status: "OPEN",
    weight: 1, goal: "追查警报生成源头", progress: 0, state: { clues: 1 },
  }]);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_/);
});

test("empty resource collections export as empty arrays", () => {
  const result = build("project-empty", [], [], [], []);

  assert.deepEqual(JSON.parse(JSON.stringify({
    characters: result.characters,
    world_entities: result.world_entities,
    canon_facts: result.canon_facts,
    story_threads: result.story_threads,
  })), {
    characters: [], world_entities: [], canon_facts: [], story_threads: [],
  });
});

test("export does not mutate frozen input resource groups", () => {
  const input = fixtures();
  const deepFreeze = (value) => {
    if (value && typeof value === "object" && !Object.isFrozen(value)) {
      Object.freeze(value);
      for (const child of Object.values(value)) deepFreeze(child);
    }
    return value;
  };
  deepFreeze(input);
  const before = JSON.stringify(input);

  build("project-tidal-echo", input.characters, input.worldEntities, input.canonFacts, input.storyThreads);

  assert.equal(JSON.stringify(input), before);
});
