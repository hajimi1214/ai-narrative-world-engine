const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "page.tsx"), "utf8");
const sourceFile = ts.createSourceFile("page.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const declaration = sourceFile.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "isCurrentSnapshotRequest");
assert.ok(declaration, "snapshot request currentness should stay testable");
const compiled = ts.transpileModule(`exports.isCurrentSnapshotRequest = ${declaration.getText(sourceFile)}`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(compiled, { exports: helper });

test("only the latest volume snapshot request may update result or error state", () => {
  const firstRequest = 1;
  const latestRequest = 2;
  assert.equal(helper.isCurrentSnapshotRequest(firstRequest, latestRequest), false);
  assert.equal(helper.isCurrentSnapshotRequest(latestRequest, latestRequest), true);
  assert.match(source, /const requestId = \+\+snapshotRequestSequence\.current/);
  assert.match(source, /if \(isCurrentSnapshotRequest\(requestId, snapshotRequestSequence\.current\)\) setSnapshot\(nextSnapshot\)/);
  assert.match(source, /catch \(reason: unknown\) \{\s*if \(isCurrentSnapshotRequest\(requestId, snapshotRequestSequence\.current\)\) setError/);
  assert.match(source, /useEffect\(\(\) => \(\) => \{ snapshotRequestSequence\.current \+= 1; \}, \[params\.id\]\)/);
});
