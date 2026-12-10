const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "auto-cross-volume-setting.tsx"), "utf8");
const sourceFile = ts.createSourceFile("auto-cross-volume-setting.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const helperDeclaration = sourceFile.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "isCurrentRunPolicyRequest");
assert.ok(helperDeclaration, "run policy requests should expose a small ownership guard");
const compiled = ts.transpileModule(`exports.isCurrentRunPolicyRequest = ${helperDeclaration.getText(sourceFile)}`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(compiled, { exports: helper });

test("late automation settings reads cannot overwrite another project or newer retry", () => {
  assert.equal(helper.isCurrentRunPolicyRequest("project-a", "project-b", 1, 2), false);
  assert.equal(helper.isCurrentRunPolicyRequest("project-a", "project-a", 1, 2), false);
  assert.equal(helper.isCurrentRunPolicyRequest("project-b", "project-b", 2, 2), true);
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

test("late setting saves do not publish old-project status in the new project", () => {
  assert.match(source, /const requestedProjectId = projectId/);
  assert.match(source, /if \(projectIdRef\.current === requestedProjectId\) \{\s*setEnabled/);
  assert.match(source, /if \(projectIdRef\.current === requestedProjectId\) setBusy\(false\)/);
});
