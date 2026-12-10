const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "entity-detail.tsx"), "utf8");
const sourceFile = ts.createSourceFile("entity-detail.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const profilePresentationDeclaration = sourceFile.statements.find((statement) =>
  ts.isFunctionDeclaration(statement) && statement.name?.text === "entityProfilePresentation",
);
assert.ok(profilePresentationDeclaration, "entity profile normalization should stay independently testable");
const compiled = ts.transpileModule(`${profilePresentationDeclaration.getText(sourceFile)}\nexports.entityProfilePresentation = entityProfilePresentation;`, {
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

test("entity details route profiles through the renderer", () => {
  assert.match(source, /const profile = entityProfilePresentation\(item\.profile\)/);
  assert.match(source, /profile\.description \? <p>\{profile\.description\}<\/p>/);
  assert.match(source, /profile\.entries\.map\(\(\[key,value\]\)/);
  assert.doesNotMatch(source, /Object\.entries\(item\.profile\s*\|\|\s*\{\}\)/);
});
