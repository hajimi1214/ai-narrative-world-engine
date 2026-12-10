const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "auto-cross-volume-setting.tsx"), "utf8");
const sourceFile = ts.createSourceFile("auto-cross-volume-setting.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const helperDeclaration = sourceFile.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "isCurrentBookAutomationRequest");
assert.ok(helperDeclaration, "book automation requests should expose a small ownership guard");
const compiled = ts.transpileModule(`exports.isCurrentBookAutomationRequest = ${helperDeclaration.getText(sourceFile)}`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(compiled, { exports: helper });

test("late automation settings reads cannot overwrite another project or newer retry", () => {
  assert.equal(helper.isCurrentBookAutomationRequest("project-a", "project-b", 1, 2), false);
  assert.equal(helper.isCurrentBookAutomationRequest("project-a", "project-a", 1, 2), false);
  assert.equal(helper.isCurrentBookAutomationRequest("project-b", "project-b", 2, 2), true);
});

test("project switches mask the old checkbox and retry reads in place", () => {
  assert.match(source, /const loaded = loadedProjectId === projectId/);
  assert.match(source, /setEnabled\(false\);\s*setLoadedProjectId\(null\)/);
  assert.match(source, /checked=\{loaded && enabled\} disabled=\{!loaded \|\| busy \|\| Boolean\(error\)\}/);
  assert.match(source, /!loaded \? "正在读取作品自动化设置…"/);
  assert.doesNotMatch(source, /setError\(reason instanceof ApiError[^\n]+\);\s*setLoadedProjectId\(projectId\)/);
  assert.match(source, /\[projectId, retry\]/);
  assert.match(source, /retry=\{\(\) => setRetry\(\(value\) => value \+ 1\)\}/);
});

test("initial automation state reads the saved book contract setting without requiring a run", () => {
  const effectStart = source.indexOf("useEffect(() =>");
  const updateStart = source.indexOf("async function update");
  assert.notEqual(effectStart, -1);
  assert.notEqual(updateStart, -1);
  const readEffect = source.slice(effectStart, updateStart);

  assert.match(readEffect, /api\(`\/projects\/\$\{projectId\}\/book-contract\/automation`/);
  assert.doesNotMatch(readEffect, /author-guided-volume\/runs/);
  assert.match(readEffect, /setEnabled\(Boolean\([^\n]*auto_cross_volume/);
});

test("late setting saves do not publish old-project status in the new project", () => {
  assert.match(source, /const requestedProjectId = projectId/);
  assert.match(source, /if \(projectIdRef\.current === requestedProjectId\) \{\s*setEnabled/);
  assert.match(source, /if \(projectIdRef\.current === requestedProjectId\) setBusy\(false\)/);
});
