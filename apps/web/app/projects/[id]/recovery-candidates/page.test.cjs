const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const ts = require("typescript");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "page.tsx"), "utf8");
const sourceFile = ts.createSourceFile("page.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

function findVariable(name) {
  let found;
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) found = node;
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

function findStateInitializer(name) {
  let initializer;
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isArrayBindingPattern(node.name)
      && ts.isCallExpression(node.initializer)
      && node.initializer.expression.getText(sourceFile) === "useState"
      && ts.isIdentifier(node.name.elements[0]?.name)
      && node.name.elements[0].name.text === name) {
      initializer = node.initializer.arguments[0];
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return initializer;
}

const visibleItemsDeclaration = findVariable("visibleItems");
assert.ok(visibleItemsDeclaration?.initializer, "the selected recovery candidate list should be derived as visibleItems");
const visibleItemsCompiled = ts.transpileModule(
  `exports.selectVisibleItems = (items, filter) => (${visibleItemsDeclaration.initializer.getText(sourceFile)});`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;
const visibleItemsHelper = {};
vm.runInNewContext(visibleItemsCompiled, { exports: visibleItemsHelper, Array });

test("recovery candidates distinguish loading, read failure, empty results, and available results", () => {
  assert.match(source, /status: "loading" \| "failed" \| "ready"/);
  assert.match(source, /setLoadState\(\{ projectId, status: "failed", error:/);
  assert.match(source, /state\.status === "loading" \? <LoadingState \/> : state\.status === "failed" \? <ErrorState[^>]+retry=\{\(\) => void load\(\)\} \/> : items\.length \?/);
  assert.match(source, /<EmptyState title="当前没有待处理的恢复候选"/);
});

test("project changes and later responses cannot publish stale recovery candidates", () => {
  assert.match(source, /const requestId = \+\+requestSequence\.current/);
  assert.match(source, /if \(requestId !== requestSequence\.current\) return;[\s\S]*setItems\(nextItems\)/);
  assert.match(source, /if \(requestId !== requestSequence\.current\) return;[\s\S]*status: "failed"/);
  assert.match(source, /return \(\) => \{ requestSequence\.current \+= 1; \};/);
  assert.match(source, /loadState\.projectId === params\.id \? loadState : \{ projectId: params\.id, status: "loading" as const \}/);
});

test("the heading exposes a manual refresh that is disabled while loading", () => {
  assert.match(source, /import \{ RefreshCw \} from "lucide-react"/);
  assert.match(source, /<button className="secondary" onClick=\{\(\) => void load\(\)\} disabled=\{state\.status === "loading"\}><RefreshCw size=\{15\} \/>刷新<\/button>/);
  assert.match(source, /state\.status === "failed" \? <ErrorState[^>]+retry=\{\(\) => void load\(\)\} \/>/);
});

test("recovery candidate filtering defaults to all and keeps the full list in all mode", () => {
  const defaultFilter = findStateInitializer("filter");
  assert.equal(defaultFilter?.getText(sourceFile), '"all"', "the filter should default to all candidates");

  const actionable = { candidate: { id: "actionable" }, available_actions: ["retry"] };
  const noActions = { candidate: { id: "no-actions" }, available_actions: [] };
  const candidates = [actionable, noActions];
  assert.deepEqual(Array.from(visibleItemsHelper.selectVisibleItems(candidates, "all")), candidates);
});

test("actionable recovery candidate filtering excludes candidates without available actions", () => {
  const candidates = [
    { candidate: { id: "actionable" }, available_actions: ["retry"] },
    { candidate: { id: "no-actions" }, available_actions: [] },
    { candidate: { id: "missing-actions" } },
    { candidate: { id: "invalid-actions" }, available_actions: null },
  ];

  assert.deepEqual(
    Array.from(visibleItemsHelper.selectVisibleItems(candidates, "actionable"), (item) => item.candidate.id),
    ["actionable"],
  );
});
