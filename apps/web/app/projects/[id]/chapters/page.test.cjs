const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "page.tsx"), "utf8");
const sourceFile = ts.createSourceFile("page.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const declaration = sourceFile.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "editorLengthProgress");
assert.ok(declaration, "editor length calculation should stay available");
const compiled = ts.transpileModule(`export ${declaration.getText(sourceFile)}`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(compiled, { exports: helper });

test("editing counts match Writer CJK characters and contiguous alphanumeric runs", () => {
  const result = helper.editorLengthProgress("潮汐，回声！ A12 test_42\n㐀豈 🌊", 20);
  assert.equal(result.wordCount, 9);
  assert.equal(result.percent, 45);
  assert.equal(helper.editorLengthProgress(" \n，。🌊", 20).wordCount, 0);
});

test("editing progress updates from content, handles empty text and caps over-target length", () => {
  assert.equal(helper.editorLengthProgress("", 3).percent, 0);
  assert.equal(helper.editorLengthProgress("潮汐", 3).percent, 67);
  const overTarget = helper.editorLengthProgress("潮汐回声", 3);
  assert.equal(overTarget.wordCount, 4);
  assert.equal(overTarget.percent, 100);
});

test("a missing target retains the live count without inventing progress", () => {
  const result = helper.editorLengthProgress("潮汐回声", null);
  assert.equal(result.wordCount, 4);
  assert.equal(result.percent, null);
});
