const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "project-dashboard.tsx"), "utf8");
const sourceFile = ts.createSourceFile("project-dashboard.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let dashboardQueryFunction;
const findDashboardQueryFunction = (node) => {
  if (ts.isPropertyAssignment(node) && node.name.getText(sourceFile) === "queryFn" && ts.isArrowFunction(node.initializer)) {
    dashboardQueryFunction = node.initializer;
    return;
  }
  ts.forEachChild(node, findDashboardQueryFunction);
};
findDashboardQueryFunction(sourceFile);
assert.ok(dashboardQueryFunction, "the dashboard query should remain testable with synthetic API results");
const queryCompiled = ts.transpileModule(`exports.queryFn = ${dashboardQueryFunction.getText(sourceFile)};`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
let workflowAvailableInitializer;
const findWorkflowAvailability = (node) => {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "workflowAvailable") {
    workflowAvailableInitializer = node.initializer;
    return;
  }
  ts.forEachChild(node, findWorkflowAvailability);
};
findWorkflowAvailability(sourceFile);
assert.ok(workflowAvailableInitializer, "empty-world auto generation should be gated by partial-read availability");
const availabilityCompiled = ts.transpileModule(`exports.workflowAvailable = (data) => ${workflowAvailableInitializer.getText(sourceFile)};`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const availabilityApi = {};
vm.runInNewContext(availabilityCompiled, { exports: availabilityApi });

async function runDashboardQuery(failurePath) {
  const calls = [];
  const api = async (path) => {
    calls.push(path);
    if (path === failurePath) throw new Error("synthetic auxiliary read failure");
    if (path.endsWith("/snapshot")) return { project: { id: "synthetic-project" }, recent_scenes: [] };
    if (path.endsWith("/planning/plan")) return { plan: { id: "plan" } };
    if (path.endsWith("/long-form/evaluation")) return { chapters: [] };
    if (path.endsWith("/long-form/next")) return { status: "READY", task: { number: 3 } };
    throw new Error(`unexpected API path: ${path}`);
  };
  const exports = {};
  vm.runInNewContext(queryCompiled, { exports, api, projectId: "synthetic-project" });
  return { data: await exports.queryFn(), calls };
}

test("chapter progress meter exposes its current value to assistive technology", () => {
  assert.equal(sourceFile.parseDiagnostics.length, 0, "dashboard TSX should parse");
  assert.match(source, /className="meter-track" role="progressbar" aria-label="正文推进" aria-valuemin=\{0\} aria-valuemax=\{100\} aria-valuenow=\{chaptersProgress\}/);
  assert.match(source, /<i style=\{\{ width: `\$\{chaptersProgress\}%` \}\} \/>/);
});

test("an available next-task summary failure is tracked and exposes an explicit refetch action", async () => {
  const { data, calls } = await runDashboardQuery("/projects/synthetic-project/long-form/next");
  assert.deepEqual(calls.sort(), [
    "/projects/synthetic-project/long-form/evaluation",
    "/projects/synthetic-project/long-form/next",
    "/projects/synthetic-project/planning/plan",
    "/projects/synthetic-project/snapshot",
  ]);
  assert.deepEqual(Array.from(data.workflowReadFailures), ["下一任务"]);
  assert.equal(data.next, null);
  assert.match(source, /workflowReadFailures\.length > 0 && <div className="preview-warning" role="status">/);
  assert.match(source, /部分进度暂时无法读取：[\s\S]*?onClick=\{retry\}>重试读取/);
  assert.match(source, /retry=\{\(\) => void query\.refetch\(\)\}/);
});

test("each auxiliary workflow read failure remains visible without failing the dashboard snapshot", async () => {
  const failingReads = [
    ["/projects/synthetic-project/planning/plan", "整本规划"],
    ["/projects/synthetic-project/long-form/evaluation", "章节评估"],
    ["/projects/synthetic-project/long-form/next", "下一任务"],
  ];
  for (const [path, label] of failingReads) {
    const { data } = await runDashboardQuery(path);
    assert.deepEqual(Array.from(data.workflowReadFailures), [label], `${label} failure must remain distinguishable`);
    assert.equal(data.project.id, "synthetic-project", "the core dashboard snapshot should still be available");
  }
  assert.match(source, /planFailed \? "暂时无法读取"/);
  assert.match(source, /evaluationFailed \? "暂时无法读取"/);
  assert.match(source, /evaluationFailed \? \{ label: "暂时无法读取", complete: false \}/);
  assert.match(source, /chaptersProgress === null \? "—"/);
});

test("a fully successful dashboard query has no partial-read warning", async () => {
  const { data } = await runDashboardQuery(null);
  assert.deepEqual(Array.from(data.workflowReadFailures), []);
  assert.equal(source.includes("workflowReadFailures.length > 0 && <div className=\"preview-warning\""), true, "the warning is gated by an actual non-empty failure list");
  assert.equal(availabilityApi.workflowAvailable(data), true, "successful auxiliary reads keep the normal auto-generation entry available");
});

test("the empty-world automatic-generation CTA is hidden when auxiliary reads are incomplete", () => {
  assert.equal(availabilityApi.workflowAvailable({ workflowReadFailures: ["章节评估"] }), false);
  assert.equal(availabilityApi.workflowAvailable({ workflowReadFailures: ["整本规划"] }), false);
  assert.equal(availabilityApi.workflowAvailable({ workflowReadFailures: ["下一任务"] }), false);
  assert.match(source, /workflowAvailable \? <Link className="path-run" href=\{`\/projects\/\$\{projectId\}\/director\/auto`\}>[\s\S]*?: <Link className="path-run" href=\{`\/projects\/\$\{projectId\}\/chapters`\}>/);
});
