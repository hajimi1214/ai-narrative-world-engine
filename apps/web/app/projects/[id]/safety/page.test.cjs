const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "page.tsx"), "utf8");
const sourceFile = ts.createSourceFile("page.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const declarations = sourceFile.statements.filter((statement) => ts.isFunctionDeclaration(statement) && ["visibleSnapshots", "isCurrentSafetyRequest"].includes(statement.name?.text));
assert.equal(declarations.length, 2, "snapshot visibility and request ownership helpers should stay testable");
const compiled = ts.transpileModule(declarations.map((declaration) => `export ${declaration.getText(sourceFile)}`).join("\n"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(compiled, { exports: helper });

test("recovery point list shows eight by default and expands without reordering", () => {
  const snapshots = Array.from({ length: 9 }, (_, index) => ({ id: String(index + 1) }));
  assert.deepEqual(Array.from(helper.visibleSnapshots([], false)), []);
  assert.deepEqual(Array.from(helper.visibleSnapshots(snapshots.slice(0, 8), false)), snapshots.slice(0, 8));
  assert.deepEqual(Array.from(helper.visibleSnapshots(snapshots, false)), snapshots.slice(0, 8));
  assert.deepEqual(Array.from(helper.visibleSnapshots(snapshots, true)), snapshots);
});

test("expand control appears only beyond eight and exposes its state to assistive technology", () => {
  assert.match(source, /snapshots\.length > 8 && <button type="button" className="secondary" aria-expanded=\{snapshotsExpanded\} aria-controls="recovery-snapshot-list"/);
  assert.match(source, /onClick=\{\(\) => setSnapshotsExpanded\(\(expanded\) => !expanded\)\}/);
  assert.match(source, /visibleSnapshots\(snapshots, snapshotsExpanded\)/);
});

test("late safety status requests cannot publish across a project switch or over a newer refresh", () => {
  assert.equal(helper.isCurrentSafetyRequest(1, 2, "project-a", "project-a"), false, "a superseded refresh must not overwrite a newer one");
  assert.equal(helper.isCurrentSafetyRequest(2, 2, "project-a", "project-b"), false, "an old project response must not update the new project");
  assert.equal(helper.isCurrentSafetyRequest(2, 2, "project-b", "project-b"), true);
  assert.match(source, /return\s*\(\)\s*=>\s*\{\s*requestSequence\.current\s*\+=\s*1;\s*\};/);
  assert.match(source, /if\s*\(!isCurrentSafetyRequest\(requestId, requestSequence\.current, projectId, currentProjectId\.current\)\)\s*return;/g);
  assert.match(source, /loadedProjectId\s*!==\s*params\.id/);
  assert.match(source, /setStatus\(null\); setSnapshots\(\[\]\); setSnapshotsExpanded\(false\); setLoadedProjectId\(null\)/);
});
