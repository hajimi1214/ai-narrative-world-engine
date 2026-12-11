const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "story-bible-export.ts"), "utf8");
const pagePath = path.join(__dirname, "projects", "[id]", "continuity", "page.tsx");
const pageSource = fs.readFileSync(pagePath, "utf8");
const pageSourceFile = ts.createSourceFile(pagePath, pageSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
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

test("all resource groups export in ID order regardless of API arrival order", () => {
  const input = {
    characters: [{ id: "c-3", name: "C" }, { id: "c-1", name: "A" }, { id: "c-2", name: "B" }],
    worldEntities: [{ id: "e-3", name: "C" }, { id: "e-1", name: "A" }, { id: "e-2", name: "B" }],
    canonFacts: [{ id: "f-3", proposition: "C" }, { id: "f-1", proposition: "A" }, { id: "f-2", proposition: "B" }],
    storyThreads: [{ id: "t-3", title: "C" }, { id: "t-1", title: "A" }, { id: "t-2", title: "B" }],
  };
  const getIds = (result) => ({
    characters: result.characters.map((record) => record.id),
    world_entities: result.world_entities.map((record) => record.id),
    canon_facts: result.canon_facts.map((record) => record.id),
    story_threads: result.story_threads.map((record) => record.id),
  });
  const forward = build("project-order", input.characters, input.worldEntities, input.canonFacts, input.storyThreads);
  const reverse = build("project-order", ...[
    [...input.characters].reverse(),
    [...input.worldEntities].reverse(),
    [...input.canonFacts].reverse(),
    [...input.storyThreads].reverse(),
  ]);

  assert.deepEqual(JSON.parse(JSON.stringify(getIds(forward))), {
    characters: ["c-1", "c-2", "c-3"],
    world_entities: ["e-1", "e-2", "e-3"],
    canon_facts: ["f-1", "f-2", "f-3"],
    story_threads: ["t-1", "t-2", "t-3"],
  });
  assert.deepEqual(JSON.parse(JSON.stringify(getIds(reverse))), JSON.parse(JSON.stringify(getIds(forward))));
});

test("duplicate IDs keep their input order after sorting and export only approved fields", () => {
  const input = {
    characters: [{ id: "c-b", name: "B", prompt: "PRIVATE_B" }, { id: "c-a", name: "first", prompt: "PRIVATE_FIRST" }, { id: "c-a", name: "second", prompt: "PRIVATE_SECOND" }],
    worldEntities: [{ id: "e-b", name: "B", secret: "PRIVATE_B" }, { id: "e-a", name: "first", secret: "PRIVATE_FIRST" }, { id: "e-a", name: "second", secret: "PRIVATE_SECOND" }],
    canonFacts: [{ id: "f-b", proposition: "B", request_id: "PRIVATE_B" }, { id: "f-a", proposition: "first", request_id: "PRIVATE_FIRST" }, { id: "f-a", proposition: "second", request_id: "PRIVATE_SECOND" }],
    storyThreads: [{ id: "t-b", title: "B", prompt: "PRIVATE_B" }, { id: "t-a", title: "first", prompt: "PRIVATE_FIRST" }, { id: "t-a", title: "second", prompt: "PRIVATE_SECOND" }],
  };
  const before = JSON.stringify(input);
  const result = build("project-stable-ties", input.characters, input.worldEntities, input.canonFacts, input.storyThreads);
  const project = (items, field) => items.map((item) => ({ id: item.id, value: item[field] }));

  assert.deepEqual(JSON.parse(JSON.stringify(project(result.characters, "name"))), [
    { id: "c-a", value: "first" }, { id: "c-a", value: "second" }, { id: "c-b", value: "B" },
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(project(result.world_entities, "name"))), [
    { id: "e-a", value: "first" }, { id: "e-a", value: "second" }, { id: "e-b", value: "B" },
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(project(result.canon_facts, "proposition"))), [
    { id: "f-a", value: "first" }, { id: "f-a", value: "second" }, { id: "f-b", value: "B" },
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(project(result.story_threads, "title"))), [
    { id: "t-a", value: "first" }, { id: "t-a", value: "second" }, { id: "t-b", value: "B" },
  ]);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_/);
  assert.equal(JSON.stringify(input), before, "sorting must not mutate the source arrays or records");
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

test("Story Bible Markdown contains all four resource groups and preserves Chinese values", () => {
  const input = fixtures();
  const report = build("project-tidal-echo", input.characters, input.worldEntities, input.canonFacts, input.storyThreads);
  const markdown = helper.storyBibleExportMarkdown(report);

  for (const expected of [
    "人物与世界设定集",
    "人物",
    "世界实体",
    "已核实事实",
    "剧情线程",
    "林遥",
    "工程师",
    "查明预警来源",
    "母亲曾参与灾后档案整理",
    "潮镜市",
    "海上城市",
    "预警系统于 2042 年正式建成。",
    "提前二十年的警报",
    "追查警报生成源头",
  ]) assert.ok(markdown.includes(expected), `Markdown export should preserve ${expected}`);
  assert.doesNotMatch(markdown, /PRIVATE_/);
});

test("Story Bible Markdown escapes untrusted headings, links, HTML, and backticks without dropping secrets", () => {
  const input = fixtures();
  input.characters[0].name = "林遥\n# 恶意标题 <img src=x onerror=alert(1)> `code`";
  input.characters[0].secrets = ["作者设定：母亲参与过档案整理"];
  input.worldEntities[0].profile = { setting: "潮镜市\n[跳转](javascript:alert(1)) <svg onload=alert(1)>" };
  const report = build("project-safe", input.characters, input.worldEntities, input.canonFacts, input.storyThreads);
  const markdown = helper.storyBibleExportMarkdown(report);
  const outsideInlineCode = markdown.replace(/`[^`]*`/g, "");

  assert.doesNotMatch(markdown, /\n# 恶意标题/);
  assert.doesNotMatch(markdown, /<img\b|<svg\b/i);
  assert.doesNotMatch(outsideInlineCode, /\]\(javascript:/i);
  assert.match(markdown, /&lt;|&#60;/i);
  assert.match(markdown, /作者设定：母亲参与过档案整理/, "the user-requested Story Bible export retains allowlisted secret fields");
});

test("Story Bible Markdown excludes unapproved credentials and does not mutate its report", () => {
  const input = fixtures();
  const report = build("project-tidal-echo", input.characters, input.worldEntities, input.canonFacts, input.storyThreads);
  const deepFreeze = (value) => {
    if (value && typeof value === "object" && !Object.isFrozen(value)) {
      Object.freeze(value);
      for (const child of Object.values(value)) deepFreeze(child);
    }
    return value;
  };
  deepFreeze(report);
  const before = JSON.stringify(report);
  const markdown = helper.storyBibleExportMarkdown(report);

  assert.doesNotMatch(markdown, /PRIVATE_/);
  assert.equal(JSON.stringify(report), before, "Markdown rendering must not mutate the exported Story Bible");
});

test("JSON and Markdown Story Bible downloads share one four-read handler with format-specific files", () => {
  let handler;
  const visit = (node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "downloadStoryBible") handler = node;
    ts.forEachChild(node, visit);
  };
  visit(pageSourceFile);
  assert.ok(handler, "the continuity page should keep a testable Story Bible download handler");
  const sourceText = handler.getText(pageSourceFile);

  assert.match(sourceText, /format:\s*["']json["']\s*\|\s*["']md["']\s*=\s*["']json["']/i, "JSON remains the default");
  assert.match(sourceText, /storyBibleExportMarkdown\(data\)/);
  assert.match(sourceText, /text\/markdown;charset=utf-8/);
  assert.match(sourceText, /application\/json;charset=utf-8/);
  assert.match(sourceText, /story-bible-\$\{safeContinuityProjectId\(projectId\)\}-\$\{new Date\(\)\.toISOString\(\)\.slice\(0, 10\)\}\.\$\{format\}/);
  assert.equal((sourceText.match(/\bapi\(/g) || []).length, 4, "both formats should reuse one handler's existing four reads");
  assert.match(pageSource, /<button[^>]*onClick=\{\(\) => void downloadStoryBible\(\)\}[^>]*>[\s\S]*?下载人物与世界设定集 JSON[\s\S]*?<\/button>/);
  assert.match(pageSource, /<button[^>]*onClick=\{\(\) => void downloadStoryBible\(["']md["']\)\}[^>]*>[\s\S]*?下载人物与世界设定集 Markdown[\s\S]*?<\/button>/);
});
