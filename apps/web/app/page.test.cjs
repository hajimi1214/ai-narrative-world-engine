const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "page.tsx"), "utf8");
const sourceFile = ts.createSourceFile("page.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const helperDeclaration = sourceFile.statements.find((statement) =>
  ts.isFunctionDeclaration(statement) && statement.name?.text === "findLatestActiveRunAcrossProjects",
);
assert.ok(helperDeclaration, "the library should expose its active-run selector for isolated tests");
const compiled = ts.transpileModule(
  `${helperDeclaration.getText(sourceFile)}\nexports.findLatestActiveRunAcrossProjects = findLatestActiveRunAcrossProjects;`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;
const helper = {};
vm.runInNewContext(compiled, { exports: helper });

test("resume selection includes projects after the twentieth and caps concurrent run reads at four", async () => {
  const projects = Array.from({ length: 21 }, (_, index) => ({ id: `project-${index + 1}` }));
  let active = 0;
  let peakActive = 0;
  const loadedProjectIds = [];
  const latest = await helper.findLatestActiveRunAcrossProjects(projects, async (project) => {
    const projectId = typeof project === "string" ? project : project.id;
    loadedProjectIds.push(projectId);
    active += 1;
    peakActive = Math.max(peakActive, active);
    await new Promise((resolve) => setTimeout(resolve, 1));
    active -= 1;
    return projectId === "project-21"
      ? [{ id: "run-21", run_mode: "AUTHOR_GUIDED_VOLUME", status: "PAUSED", updated_at: "2026-12-11T12:00:00Z" }]
      : [];
  });

  assert.equal(latest?.projectId, "project-21");
  assert.equal(latest?.id, "run-21");
  assert.equal(loadedProjectIds.length, 21);
  assert.deepEqual([...loadedProjectIds].sort(), projects.map((project) => project.id).sort());
  assert.ok(peakActive <= 4, `run lookups peaked at ${peakActive} concurrent requests`);
});

test("a failed project lookup does not hide a resumable run from another project", async () => {
  const latest = await helper.findLatestActiveRunAcrossProjects(
    [{ id: "project-failed" }, { id: "project-ready" }],
    async (project) => {
      const projectId = typeof project === "string" ? project : project.id;
      if (projectId === "project-failed") throw new Error("synthetic lookup failure");
      return [{ id: "run-ready", status: "RUNNING", updated_at: "2026-12-11T12:00:00Z" }];
    },
  );

  assert.equal(latest?.projectId, "project-ready");
  assert.equal(latest?.id, "run-ready");
});

test("the home page searches the complete project list through the bounded selector", () => {
  assert.doesNotMatch(source, /projects\.slice\(0\s*,\s*20\s*\)/);
  assert.match(source, /findLatestActiveRunAcrossProjects\(\s*projects\s*,/);
});
