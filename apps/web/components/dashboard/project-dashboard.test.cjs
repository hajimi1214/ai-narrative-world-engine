const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "project-dashboard.tsx"), "utf8");
const sourceFile = ts.createSourceFile("project-dashboard.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const storyHelpers = new Map();
for (const statement of sourceFile.statements) {
  if (ts.isFunctionDeclaration(statement) && ["storyPreview", "storyPreviewOmitsText"].includes(statement.name?.text)) {
    storyHelpers.set(statement.name.text, statement);
  }
}
assert.equal(storyHelpers.size, 2, "story seed preview and omission detection should stay testable");
const storyHelpersCompiled = ts.transpileModule(
  [...storyHelpers.values()].map((declaration) => `${declaration.getText(sourceFile)}\nexports.${declaration.name.text} = ${declaration.name.text};`).join("\n"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;
const storyHelpersApi = {};
vm.runInNewContext(storyHelpersCompiled, { exports: storyHelpersApi });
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

const runningWorldDeclaration = sourceFile.statements.find((statement) =>
  ts.isFunctionDeclaration(statement) && statement.name?.text === "RunningWorld",
);
assert.ok(runningWorldDeclaration, "the dashboard running-world readiness should remain testable");
const runningWorldDeclarations = new Map();
const readinessHeadingExpression = (() => {
  let expression;
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)
      && ["hasCharacters", "primaryActionHref", "primaryActionLabel"].includes(node.name.text)) {
      runningWorldDeclarations.set(node.name.text, node.initializer?.getText(sourceFile));
    }
    if (ts.isJsxElement(node) && node.openingElement.tagName.getText(sourceFile) === "h2"
      && node.getText(sourceFile).includes("所有要素都已就位")) {
      const child = node.children.find((item) => ts.isJsxExpression(item) && item.expression);
      expression = child?.expression?.getText(sourceFile);
    }
    ts.forEachChild(node, visit);
  };
  visit(runningWorldDeclaration);
  return expression;
})();
assert.ok(runningWorldDeclarations.get("hasCharacters"), "character readiness should stay testable");
assert.ok(runningWorldDeclarations.get("primaryActionHref"), "the primary action route should stay testable");
assert.ok(runningWorldDeclarations.get("primaryActionLabel"), "the primary action label should stay testable");
assert.ok(readinessHeadingExpression, "the readiness heading should stay testable");
const runningWorldReadinessCompiled = ts.transpileModule(
  `exports.readiness = (projectId, characters, scenes) => { const hasCharacters = ${runningWorldDeclarations.get("hasCharacters")}; const primaryActionHref = ${runningWorldDeclarations.get("primaryActionHref")}; const primaryActionLabel = ${runningWorldDeclarations.get("primaryActionLabel")}; const headline = ${readinessHeadingExpression}; return { hasCharacters, primaryActionHref, primaryActionLabel, headline }; };`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;
const runningWorldReadinessApi = {};
vm.runInNewContext(runningWorldReadinessCompiled, { exports: runningWorldReadinessApi });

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

test("a short multi-sentence story seed offers access to the saved text omitted by its preview", () => {
  const seed = "第一句先交代城市。第二句補充人物动机。";
  assert.equal(storyHelpersApi.storyPreview(seed), "第一句先交代城市。");
  assert.equal(storyHelpersApi.storyPreviewOmitsText(seed), true);
  assert.match(source, /storyPreviewOmitsText\(seed\) && <details className="story-source">/);
});

test("a fully visible single-sentence story seed does not add a redundant full-text disclosure", () => {
  const seed = "这是完整显示的一句话设定。";
  assert.equal(storyHelpersApi.storyPreview(seed), seed);
  assert.equal(storyHelpersApi.storyPreviewOmitsText(seed), false);
});

test("a single-sentence seed longer than 220 characters offers the omitted saved text", () => {
  const seed = `${"设".repeat(221)}。`;
  const preview = storyHelpersApi.storyPreview(seed);
  assert.equal(preview.length, 221, "the preview remains capped at 220 characters plus an ellipsis");
  assert.ok(preview.endsWith("…"));
  assert.equal(storyHelpersApi.storyPreviewOmitsText(seed), true);
});

test("the native details disclosure renders the original seed and has no request handler", () => {
  let disclosure;
  const findDisclosure = (node) => {
    if (ts.isJsxElement(node) && node.openingElement.tagName.getText(sourceFile) === "details"
      && node.getText(sourceFile).includes("查看已保存的完整设定")) {
      disclosure = node;
      return;
    }
    ts.forEachChild(node, findDisclosure);
  };
  findDisclosure(sourceFile);

  assert.ok(disclosure, "the omitted text should use a native details disclosure");
  assert.match(disclosure.getText(sourceFile), /<summary>查看已保存的完整设定[\s\S]*?<\/summary><div>\{seed\}<\/div>/);
  assert.doesNotMatch(disclosure.openingElement.attributes.getText(sourceFile), /onClick|onToggle|onChange/);
  assert.doesNotMatch(storyHelpers.get("storyPreviewOmitsText").getText(sourceFile), /\bapi\s*\(|\bfetch\s*\(/);
});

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

test("an existing story arc without active characters prompts the author to create a character", () => {
  const projectId = "synthetic-project";
  const result = JSON.parse(JSON.stringify(runningWorldReadinessApi.readiness(projectId, [], [])));

  assert.equal(result.hasCharacters, false);
  assert.equal(result.headline, "先建立人物，再开始第一场。");
  assert.equal(result.primaryActionHref, `/projects/${projectId}/characters`);
  assert.equal(result.primaryActionLabel, "建立人物");
  assert.match(source, /const emptyWorld = .*&& !arc/,
    "an existing story arc keeps the world in the running-world view where this prerequisite is shown");
  assert.match(source, /先创建人物，才能生成角色行为。/,
    "the dashboard's character guidance should agree with the primary next step");
});

test("an active character keeps the existing first-scene action and readiness headline", () => {
  const projectId = "synthetic-project";
  const result = JSON.parse(JSON.stringify(runningWorldReadinessApi.readiness(projectId, [{ id: "character-1" }], [])));

  assert.equal(result.hasCharacters, true);
  assert.equal(result.headline, "所有要素都已就位，可以开始第一场。");
  assert.equal(result.primaryActionHref, `/projects/${projectId}/director?mode=autonomy`);
  assert.equal(result.primaryActionLabel, "运行一场");
});
