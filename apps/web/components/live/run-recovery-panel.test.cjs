const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "run-recovery-panel.tsx"), "utf8");
const sourceFile = ts.createSourceFile("run-recovery-panel.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const checkpointLabelsStatement = sourceFile.statements.find((statement) =>
  ts.isVariableStatement(statement)
    && statement.declarationList.declarations.some((declaration) => ts.isIdentifier(declaration.name) && declaration.name.text === "checkpointLabels"),
);
const runStageLabelDeclaration = sourceFile.statements.find((statement) =>
  ts.isFunctionDeclaration(statement) && statement.name?.text === "runStageLabel",
);
function findVariableInitializer(name) {
  let initializer;
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) initializer = node.initializer;
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  assert.ok(initializer, `${name} should remain available to the recovery panel`);
  return initializer;
}
assert.ok(checkpointLabelsStatement, "the recovery panel should keep its known checkpoint labels");
assert.ok(runStageLabelDeclaration, "run stage display should use a testable label helper");
assert.ok(
  runStageLabelDeclaration.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword),
  "the auto director should reuse the shared run stage label helper",
);

const compiled = ts.transpileModule(
  `${checkpointLabelsStatement.getText(sourceFile)}\n${runStageLabelDeclaration.getText(sourceFile)}\nexports.runStageLabel = runStageLabel;`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;
const helper = {};
vm.runInNewContext(compiled, { exports: helper });
const errorCodeExpression = ts.transpileModule(
  `exports.resolve = (state, recovery) => {
    const errorCode = ${findVariableInitializer("errorCode").getText(sourceFile)};
    return ${findVariableInitializer("safeErrorCode").getText(sourceFile)};
  };`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;
const errorCodeHelper = {};
vm.runInNewContext(errorCodeExpression, { exports: errorCodeHelper });
const panelSource = sourceFile.statements.find((statement) =>
  ts.isFunctionDeclaration(statement) && statement.name?.text === "RunRecoveryPanel",
).getText(sourceFile);

test("known run stages keep their author-facing labels", () => {
  assert.equal(helper.runStageLabel("CHAPTER_EXECUTION"), "正文写作");
  assert.equal(helper.runStageLabel("IDEA", { IDEA: "灵感" }), "灵感");
  assert.equal(helper.runStageLabel("CHAPTER_EXECUTION", { CHAPTER_EXECUTION: "章节正文" }), "章节正文");
});

test("unknown or malformed run stages use a readable fallback", () => {
  const existingLabels = { IDEA: "灵感", CHAPTER_EXECUTION: "章节正文" };
  for (const stage of ["FUTURE_STAGE", "", undefined, null, 7]) {
    assert.equal(helper.runStageLabel(stage, existingLabels), "阶段信息待识别", String(stage));
  }
});

test("the current run stage is rendered through the safe label helper", () => {
  assert.match(panelSource, /\{stageHeading\}：\{runStageLabel\(stage\)\}/);
  assert.doesNotMatch(panelSource, /\{stageHeading\}：\{checkpointLabels\[stage\]\s*\|\|\s*stage\}/);
});

test("only safe error codes appear while the run needs author handling", () => {
  assert.equal(errorCodeHelper.resolve("NEEDS_AUTHOR", { error_code: "WRITER_SOURCE_CHANGED" }), "WRITER_SOURCE_CHANGED");
  assert.equal(errorCodeHelper.resolve("NEEDS_AUTHOR", { error_code: "" }), undefined);
  assert.equal(errorCodeHelper.resolve("NEEDS_AUTHOR", {}), undefined);
  assert.equal(errorCodeHelper.resolve("NEEDS_AUTHOR", { error_code: "provider request failed\nretry after 10 seconds" }), undefined);
  assert.equal(errorCodeHelper.resolve("RUNNING", { error_code: "WRITER_SOURCE_CHANGED" }), undefined);
  assert.match(panelSource, /\{safeErrorCode && <p>错误代码：\{safeErrorCode\}<\/p>\}/);
});

test("the recovery panel keeps its existing state and checkpoint hints", () => {
  assert.match(panelSource, /\{recoveryLabel\(run\)\}/);
  assert.match(panelSource, /最近保存的检查点：/);
  assert.match(panelSource, /\{stageHeading\}：\{runStageLabel\(stage\)\}/);
});

test("the recovery panel delegates the next-step text to the shared safe helper", () => {
  assert.match(panelSource, /recoveryNextAction\(run\)/);
  assert.match(panelSource, /className="run-recovery-next-action"[^>]*role="status"/);
  assert.match(panelSource, /\{action\}/);
});

test("the recovery panel keeps backend next_action and unsafe error text out of its next-step rendering", () => {
  assert.doesNotMatch(panelSource, /run\.next_action/);
  assert.doesNotMatch(panelSource, /recovery\?\.error_code[^\n]*\{action\}/);
  assert.match(panelSource, /safeErrorCode && <p>错误代码：\{safeErrorCode\}<\/p>/);
  assert.match(panelSource, /最近保存的检查点：/);
});
