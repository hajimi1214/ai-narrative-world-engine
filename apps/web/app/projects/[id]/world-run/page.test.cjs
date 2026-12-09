const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "page.tsx"), "utf8");
const sourceFile = ts.createSourceFile("page.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const declaration = sourceFile.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "advanceRequestPayload");
assert.ok(declaration, "advance request payload should stay testable");
const compiled = ts.transpileModule(`exports.advanceRequestPayload = ${declaration.getText(sourceFile)}`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(compiled, { exports: helper });

test("advance retries keep the run key while committed scenes advance the request offset", () => {
  const first = JSON.parse(JSON.stringify(helper.advanceRequestPayload({ id: "run-1", committed_scene_count: 0 })));
  const retry = JSON.parse(JSON.stringify(helper.advanceRequestPayload({ id: "run-1", committed_scene_count: 0 })));
  const next = JSON.parse(JSON.stringify(helper.advanceRequestPayload({ id: "run-1", committed_scene_count: 1 })));

  assert.deepEqual(first, { max_scenes: 1, idempotency_key: "ui-run-1", request_offset: 0 });
  assert.deepEqual(retry, first);
  assert.deepEqual(next, { max_scenes: 1, idempotency_key: "ui-run-1", request_offset: 1 });
  assert.deepEqual(JSON.parse(JSON.stringify(helper.advanceRequestPayload({ id: "run-1" }))), first);
  assert.match(source, /body: JSON\.stringify\(advanceRequestPayload\(run\)\)/);
});

test("a failed run lookup is shown as an error instead of an empty run list", () => {
  assert.match(source, /const \[loading, setLoading\] = useState\(true\)/);
  assert.match(source, /setLoadFailed\(true\); setError\(/);
  assert.match(source, /loadedProjectId !== params\.id \|\| loading && !run/);
  assert.match(source, /\{!run && !loadFailed \?/);
});

test("run reloads discard stale project responses and clear the previous run before retrying", () => {
  assert.match(source, /const loadRequest = useRef\(0\)/);
  assert.match(source, /const run = runProjectId === params\.id \? storedRun : undefined/);
  assert.match(source, /const requestId = \+\+loadRequest\.current/);
  assert.match(source, /requestId !== loadRequest\.current \|\| projectId !== currentProjectId\.current/);
  assert.match(source, /setMessage\(""\); setRun\(undefined\); setRunProjectId\(projectId\)/);
  assert.match(source, /setRun\(undefined\); setLoadFailed\(true\); setError\(/);
  assert.match(source, /loadedProjectId !== params\.id \|\| loading && !run/);
});
