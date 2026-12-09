const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "retcon-workspace.tsx"), "utf8");
const sourceFile = ts.createSourceFile("retcon-workspace.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const declaration = sourceFile.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "replaySessionHref");
assert.ok(declaration, "replay session navigation should remain testable");
const compiled = ts.transpileModule(`exports.replaySessionHref = ${declaration.getText(sourceFile)}`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(compiled, { exports: helper });

test("replay session navigation accepts a returned session id", () => {
  assert.equal(helper.replaySessionHref("book", "session-1"), "/projects/book/retcon/replay/session-1");
  assert.equal(helper.replaySessionHref("book", "  "), null);
  assert.equal(helper.replaySessionHref("book", null), null);
  assert.equal(helper.replaySessionHref("book", 42), null);
});

test("pending applications expose replay action and route to its created session", () => {
  assert.match(source, /item\.status==="APPLIED_PENDING_REPLAY"&&<button onClick=\{\(\)=>replay\.mutate\(item\.id\)\} disabled=\{replay\.isPending\}/);
  assert.match(source, /replaySessionHref\(projectId,session\?\.id\);if\(href\)router\.push\(href\)/);
});
