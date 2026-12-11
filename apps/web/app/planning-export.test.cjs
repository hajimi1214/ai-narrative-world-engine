const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "planning-export.ts"), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(compiled, { exports: helper });

const planFixture = () => ({
  id: "plan-12",
  version: 4,
  status: "APPROVED",
  premise: "一次异常预警牵出被改写的城市历史。",
  framing: { target_chapters: 12, pov: "THIRD_PERSON_LIMITED" },
  macro_plan: { logline: "工程师追查三次相互矛盾的风暴警报。" },
  volumes: [{ id: "volume-1", number: 1, title: "异常" }],
  arcs: [{ id: "arc-1", number: 1, title: "调查" }],
  chapters: [{
    id: "chapter-1",
    number: 1,
    title: "提前二十年的警报",
    summary: "林遥发现一份警报早于系统建成二十年。",
    status: "LOCKED",
    locked: true,
  }],
  counts: { volumes: 1, arcs: 1, chapters: 1 },
});

test("approved plan export includes the versioned schema, project id, and valid export time", () => {
  const plan = planFixture();
  const result = helper.buildApprovedPlanExport("project-tidal-echo", plan);

  assert.equal(result.schema_version, "approved-story-plan.v1");
  assert.equal(result.project_id, "project-tidal-echo");
  assert.equal(typeof result.exported_at, "string");
  assert.ok(Number.isFinite(Date.parse(result.exported_at)));
});

test("approved plan export preserves the whole plan including approval state and chapter summaries", () => {
  const plan = planFixture();
  const result = helper.buildApprovedPlanExport("project-tidal-echo", plan);

  assert.deepEqual(JSON.parse(JSON.stringify(result.plan)), plan);
  assert.equal(result.plan.status, "APPROVED");
  assert.equal(result.plan.chapters[0].summary, plan.chapters[0].summary);
  assert.equal(result.plan.chapters[0].status, "LOCKED");
});

test("export does not mutate the input plan", () => {
  const plan = planFixture();
  const before = JSON.stringify(plan);
  Object.freeze(plan.chapters[0]);
  Object.freeze(plan.chapters);
  Object.freeze(plan);

  helper.buildApprovedPlanExport("project-tidal-echo", plan);

  assert.equal(JSON.stringify(plan), before);
});

const markdownPlanFixture = () => ({
  ...planFixture(),
  macro_plan: { logline: "合成整本方向", core_conflict: "合成核心冲突" },
  volumes: [{ id: "volume-1", number: 1, title: "合成第一卷", summary: "合成卷摘要", theme: "合成卷主题" }],
  arcs: [{ id: "arc-1", number: 1, volume_number: 1, title: "合成故事弧", goal: "合成弧目标" }],
  chapters: [{
    id: "chapter-1", number: 1, volume_number: 1, arc_number: 1, title: "合成章节任务",
    summary: "合成章节摘要", objective: "合成章节目标", conflict: "合成章节冲突",
    scene_beats: ["合成场景节拍"], must_events: ["合成必须事件"], forbidden_events: ["合成禁止事件"],
    allowed_reveals: ["合成允许揭示"], forbidden_reveals: ["合成禁止揭示"], status: "LOCKED", locked: true,
  }],
});

test("approved Markdown export includes approval metadata and every planning level", () => {
  const plan = markdownPlanFixture();
  const markdown = helper.buildApprovedPlanMarkdown("project-synthetic", plan);

  assert.equal(typeof markdown, "string");
  assert.match(markdown, /4/);
  assert.match(markdown, /APPROVED|已审批/);
  for (const text of [
    plan.premise, "合成整本方向", "合成核心冲突", "合成第一卷", "合成卷摘要", "合成卷主题",
    "合成故事弧", "合成弧目标", "合成章节任务", "合成章节摘要", "合成章节目标", "合成章节冲突",
    "合成场景节拍", "合成必须事件", "合成禁止事件", "合成允许揭示", "合成禁止揭示",
  ]) assert.ok(markdown.includes(text), `the readable export should retain ${text}`);
  assert.ok(markdown.indexOf("合成第一卷") < markdown.indexOf("合成故事弧"));
  assert.ok(markdown.indexOf("合成故事弧") < markdown.indexOf("合成章节任务"));
});

test("approved Markdown export groups arcs and chapters under their matching volumes", () => {
  const plan = markdownPlanFixture();
  plan.volumes.push({ id: "volume-2", number: 2, title: "合成第二卷" });
  plan.arcs.unshift({ id: "arc-2", number: 2, volume_number: 2, title: "合成第二弧" });
  plan.chapters.unshift({ id: "chapter-2", number: 2, volume_number: 2, arc_number: 2, title: "合成第二章" });
  const before = JSON.stringify(plan);

  const markdown = helper.buildApprovedPlanMarkdown("project-synthetic", plan);
  const secondVolumeStart = markdown.indexOf("合成第二卷");
  const firstVolumeSection = markdown.slice(markdown.indexOf("合成第一卷"), secondVolumeStart);
  const secondVolumeSection = markdown.slice(secondVolumeStart);

  assert.ok(firstVolumeSection.includes("合成故事弧") && firstVolumeSection.includes("合成章节任务"));
  assert.doesNotMatch(firstVolumeSection, /合成第二弧|合成第二章/);
  assert.ok(secondVolumeSection.includes("合成第二弧") && secondVolumeSection.includes("合成第二章"));
  assert.doesNotMatch(secondVolumeSection, /合成故事弧|合成章节任务/);
  assert.equal(JSON.stringify(plan), before, "grouping the readable export should retain the source order and values");
});

test("approved Markdown export treats author Markdown and newlines as literal text", () => {
  const plan = markdownPlanFixture();
  const payload = "合成文本\r\n# 注入标题\n- 注入列表 [注入链接](https://example.test) <script> `code` ![image](x)";
  plan.premise = payload;
  plan.macro_plan.logline = payload;
  plan.volumes[0].title = payload;
  plan.chapters[0].summary = payload;
  const markdown = helper.buildApprovedPlanMarkdown("project-synthetic", plan);
  const literalText = markdown.replace(/\\([!-/:-@\[-`{-~])/g, "$1");

  assert.ok(literalText.includes(payload.replace(/\s+/g, " ")), "escaped author text should remain readable as the original words");
  assert.doesNotMatch(markdown, /^# 注入标题$/m);
  assert.doesNotMatch(markdown, /^- 注入列表/m);
  assert.doesNotMatch(markdown, /(?<!\\)\[注入链接(?<!\\)\]\(https:\/\/example\.test\)/);
  assert.doesNotMatch(markdown, /<script>/);
  assert.doesNotMatch(markdown, /(?<!\\)`code(?<!\\)`/);
});

test("author-controlled Markdown cannot create a heading, list, or link in the export", () => {
  const plan = markdownPlanFixture();
  const injected = "# 新标题\n- 新列表 [外部链接](https://example.test)";
  plan.premise = injected;
  plan.chapters[0].summary = injected;

  const markdown = helper.buildApprovedPlanMarkdown("project-synthetic", plan);

  assert.deepEqual(markdown.match(/^#{1,6} .+$/gm), [
    "# 第 4 版整本规划",
    "## 整本方向",
    "## 创作边界",
    "## 第 1 卷 · 合成第一卷",
    "### 故事弧 1 · 合成故事弧",
    "#### 第 1 章 · 合成章节任务",
  ]);
  assert.doesNotMatch(markdown, /(?<!\\)\[外部链接(?<!\\)\]\(https:\/\/example\.test\)/);
  assert.ok(markdown.includes(String.raw`\# 新标题 \- 新列表 \[外部链接\]\(https\:\/\/example\.test\)`));
});

test("approved Markdown export tolerates empty planning collections without changing input", () => {
  const plan = { version: 1, status: "APPROVED", macro_plan: {}, volumes: [], arcs: [], chapters: [] };
  const before = JSON.stringify(plan);
  Object.freeze(plan.volumes);
  Object.freeze(plan.arcs);
  Object.freeze(plan.chapters);
  Object.freeze(plan);

  const markdown = helper.buildApprovedPlanMarkdown("project-synthetic", plan);

  assert.equal(typeof markdown, "string");
  assert.ok(markdown.length > 0);
  assert.doesNotMatch(markdown, /undefined|null/);
  assert.equal(JSON.stringify(plan), before);
  assert.doesNotMatch(source, /\bfetch\s*\(|\bapi\s*\(|localStorage/);
});
