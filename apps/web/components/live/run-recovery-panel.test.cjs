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
  const panel = sourceFile.statements.find((statement) =>
    ts.isFunctionDeclaration(statement) && statement.name?.text === "RunRecoveryPanel",
  );
  assert.ok(panel, "the recovery panel should remain available");
  const panelSource = panel.getText(sourceFile);
  assert.match(panelSource, /\{stageHeading\}：\{runStageLabel\(stage\)\}/);
  assert.doesNotMatch(panelSource, /\{stageHeading\}：\{checkpointLabels\[stage\]\s*\|\|\s*stage\}/);
});
