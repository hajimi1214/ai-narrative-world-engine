const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "entity-detail.tsx"), "utf8");
const sourceFile = ts.createSourceFile("entity-detail.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const helperDeclarations = sourceFile.statements.filter((statement) =>
  ts.isFunctionDeclaration(statement) && ["entityProfilePresentation", "formatEntityProfileValue"].includes(statement.name?.text || ""),
);
assert.equal(helperDeclarations.length, 2, "entity profile normalization and values should stay independently testable");
const compiled = ts.transpileModule(`${helperDeclarations.map((declaration) => declaration.getText(sourceFile)).join("\n")}\nexports.entityProfilePresentation = entityProfilePresentation; exports.formatEntityProfileValue = formatEntityProfileValue;`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(compiled, { exports: helper, Object, Array });

test("string entity profiles stay whole descriptions instead of becoming indexed characters", () => {
  const description = "潮汐站建在旧防波堤下。🌊\n夜间只开放东侧入口。";
  const result = helper.entityProfilePresentation(description);
  assert.equal(result.description, description, "the complete description including newline and emoji should be preserved");
  assert.deepEqual(Array.from(result.entries), [], "a string profile must not be split into indexed character rows");
});

test("object profiles keep their key-value rows and empty profiles render safely", () => {
  const objectProfile = { region: "东堤", note: "夜间开放" };
  const result = helper.entityProfilePresentation(objectProfile);
  assert.equal(result.description, "");
  assert.deepEqual(JSON.parse(JSON.stringify(result.entries)), [["region", "东堤"], ["note", "夜间开放"]]);
  assert.deepEqual(JSON.parse(JSON.stringify(helper.entityProfilePresentation(null))), { description: "", entries: [] });
  assert.deepEqual(JSON.parse(JSON.stringify(helper.entityProfilePresentation(undefined))), { description: "", entries: [] });
  assert.deepEqual(JSON.parse(JSON.stringify(helper.entityProfilePresentation(["not", "a", "profile"]))), { description: "", entries: [] });
});

test("nested profile values render as readable JSON while scalars, null and missing values stay clear", () => {
  const nested = { gate: { direction: "东侧", open: true }, routes: ["堤顶", { level: 2 }], note: null };
  assert.equal(helper.formatEntityProfileValue(nested).structured, true);
  assert.equal(helper.formatEntityProfileValue(nested).text, JSON.stringify(nested, null, 2));
  assert.deepEqual(JSON.parse(JSON.stringify(helper.formatEntityProfileValue("东堤"))), { text: "东堤", structured: false });
  assert.deepEqual(JSON.parse(JSON.stringify(helper.formatEntityProfileValue(12))), { text: "12", structured: false });
  assert.deepEqual(JSON.parse(JSON.stringify(helper.formatEntityProfileValue(null))), { text: "空值（null）", structured: false });
  assert.deepEqual(JSON.parse(JSON.stringify(helper.formatEntityProfileValue(undefined))), { text: "未提供", structured: false });
});

test("entity details route profiles through the renderer", () => {
  assert.match(source, /const profile = entityProfilePresentation\(item\.profile\)/);
  assert.match(source, /profile\.description \? <p>\{profile\.description\}<\/p>/);
  assert.match(source, /profile\.entries\.map\(\(\[key,value\]\)/);
  assert.match(source, /const presentation = formatEntityProfileValue\(value\)/);
  assert.match(source, /<pre style=\{\{ margin: 0, maxWidth: "100%", whiteSpace: "pre-wrap", overflowWrap: "anywhere"/);
  assert.match(source, /presentation\.structured \? <pre/);
  assert.doesNotMatch(source, /Object\.entries\(item\.profile\s*\|\|\s*\{\}\)/);
});

test("empty entity profiles show an accessible empty state while populated profiles keep their existing paths", () => {
  assert.match(source, /profile\.description\s*\?\s*<p>\{profile\.description\}<\/p>\s*:\s*profile\.entries\.length\s*\?\s*<div className="key-value-grid">/);
  assert.match(source, /<p className="muted" role="status">暂无实体资料。<\/p>/);
  assert.match(source, /profile\.entries\.map\(\(\[key,value\]\)/, "object profile entries should remain rendered");
});
