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
