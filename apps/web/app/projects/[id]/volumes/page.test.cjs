const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "page.tsx"), "utf8");
const sourceFile = ts.createSourceFile("page.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const declaration = sourceFile.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "volumeActionSubmittedMessage");
assert.ok(declaration, "volume action feedback should stay testable");
const compiled = ts.transpileModule(`exports.volumeActionSubmittedMessage = ${declaration.getText(sourceFile)}`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(compiled, { exports: helper });

test("volume actions report distinct submitted feedback", () => {
  assert.equal(helper.volumeActionSubmittedMessage(2, "start"), "第 2 卷已提交开始请求。");
  assert.equal(helper.volumeActionSubmittedMessage(2, "continue"), "第 2 卷已提交继续请求。");
  assert.equal(helper.volumeActionSubmittedMessage(2, "extend"), "第 2 卷已提交扩展请求。");
  assert.equal(helper.volumeActionSubmittedMessage(2, "seal"), "第 2 卷已提交封存请求。");
});

test("volume action clears stale feedback and reports success before refreshing", () => {
  const start = source.indexOf("async function action(");
  const end = source.indexOf("async function startNextVolume", start);
  const action = source.slice(start, end);
  assert.ok(start >= 0 && end > start, "volume action should remain easy to identify");
  assert.ok(action.indexOf('setError("")') < action.indexOf("try {"));
  assert.ok(action.indexOf('setMessage("")') < action.indexOf("try {"));
  assert.ok(action.indexOf("await api(") < action.indexOf("setMessage(volumeActionSubmittedMessage(volume.volume_number, path))"));
  assert.ok(action.indexOf("setMessage(volumeActionSubmittedMessage(volume.volume_number, path))") < action.indexOf("pollerRef.current?.refresh()"));
  assert.match(action, /catch \(reason: unknown\):?\s*\{\s*showActionError\(reason, "卷操作失败"\);/);
  assert.doesNotMatch(action, /catch \(reason: unknown\)[\s\S]*?setMessage\(/);
});
