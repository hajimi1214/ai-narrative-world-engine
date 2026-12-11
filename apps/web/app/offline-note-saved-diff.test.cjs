const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const pagePath = path.join(__dirname, "projects", "[id]", "offline-notes", "page.tsx");
const source = fs.readFileSync(pagePath, "utf8");
const page = ts.createSourceFile(pagePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

function compile(sourceText, bindings = {}) {
  const exports = {};
  const code = ts.transpileModule(sourceText, {
    fileName: "saved-diff.tsx",
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.React },
  }).outputText;
  vm.runInNewContext(code, { exports, ...bindings });
  return exports;
}

function findNode(predicate, root = page) {
  let found;
  const visit = (node) => {
    if (found) return;
    if (predicate(node)) { found = node; return; }
    ts.forEachChild(node, visit);
  };
  visit(root);
  assert.ok(found, "expected page source node was not found");
  return found;
}

function functionSource(name) {
  return findNode((node) => ts.isFunctionDeclaration(node) && node.name?.text === name).getText(page);
}

function expressionValue(name, bindings) {
  const declaration = findNode((node) => ts.isVariableDeclaration(node) && node.name.getText(page) === name);
  return compile(`exports.value = (${declaration.initializer.getText(page)});`, bindings).value;
}

function capture(bindings = {}) {
  const calls = [];
  const context = {
    params: { id: "A" }, projectGeneration: { current: 3 },
    projectLoaded: true, fieldsDisabled: false, projectIdChanged: () => false,
    title: "当前标题", body: "当前正文", pendingAutosave: { current: null },
    setComparisonBaseline: (value) => calls.push(["baseline", value]),
    setRevisionDiffOpen: (value) => calls.push(["open", value]),
    window: { get localStorage() { throw new Error("comparison must not read storage"); } },
    api() { throw new Error("comparison must not call the API"); },
    ...bindings,
  };
  compile(`${functionSource("captureRevisionBaseline")}\nexports.capture = captureRevisionBaseline;`, context).capture();
  return JSON.parse(JSON.stringify(calls));
}

const panel = findNode((node) => ts.isJsxElement(node)
  && node.openingElement.tagName.getText(page) === "div"
  && node.children.some((child) => ts.isJsxElement(child)
    && child.children.some((nested) => ts.isJsxElement(nested)
      && nested.openingElement.attributes.getText(page).includes("onClick={captureRevisionBaseline}"))));

function renderPanel(bindings = {}) {
  const context = {
    React: { Fragment: "fragment", createElement: (type, props, ...children) => ({ type, props: props || {}, children }) },
    fieldsDisabled: false, revisionBaseline: null, revisionDiffOpen: false,
    title: "当前标题", body: "当前正文",
    captureRevisionBaseline() {}, setComparisonBaseline() {}, setRevisionDiffOpen() {},
    compareDraftLines() { throw new Error("hidden comparison must not calculate a diff"); },
    ...bindings,
  };
  return compile(`exports.render = () => (${panel.getText(page)});`, context).render();
}

function elements(tree) {
  if (Array.isArray(tree)) return tree.flatMap(elements);
  if (!tree || typeof tree !== "object") return [];
  return [tree, ...tree.children.flatMap(elements)];
}

function text(tree) {
  if (Array.isArray(tree)) return tree.map(text).join("");
  if (tree && typeof tree === "object") return text(tree.children);
  return typeof tree === "string" || typeof tree === "number" ? String(tree) : "";
}

test("capturing a revision baseline snapshots the latest current-project edits without storage or API access", () => {
  const pending = { title: "尚未自动保存的标题", body: "开头\n最新输入🌊" };
  assert.deepEqual(capture({ pendingAutosave: { current: { projectId: "A", note: pending } } }), [
    ["baseline", { projectId: "A", generation: 3, ...pending }], ["open", false],
  ]);
  assert.deepEqual(capture({ pendingAutosave: { current: { projectId: "B", note: pending } } })[0],
    ["baseline", { projectId: "A", generation: 3, title: "当前标题", body: "当前正文" }]);
  assert.deepEqual(capture({ title: "", body: "" })[0],
    ["baseline", { projectId: "A", generation: 3, title: "", body: "" }]);
});

test("unloaded, importing, unavailable and corrupt notes cannot replace the revision baseline", () => {
  for (const state of [
    { projectLoaded: false }, { importing: true }, { loadState: "loading" },
    { loadState: "unavailable" }, { loadState: "corrupt" },
  ]) {
    const fields = { projectLoaded: true, importing: false, loadState: "ready", replaceCorrupt: false, ...state };
    const fieldsDisabled = expressionValue("fieldsDisabled", fields);
    assert.equal(fieldsDisabled, true);
    assert.deepEqual(capture({ projectLoaded: fields.projectLoaded, fieldsDisabled }), []);
  }
  assert.deepEqual(capture({ projectIdChanged: () => true }), []);
});

test("only the loaded project and current generation can reveal a session baseline", () => {
  const baseline = { projectId: "A", generation: 3, title: "基准标题", body: "原稿" };
  const context = { params: { id: "A" }, projectGeneration: { current: 3 }, projectLoaded: true, comparisonBaseline: baseline };
  assert.equal(expressionValue("revisionBaseline", context), baseline);
  for (const changed of [
    { projectLoaded: false }, { comparisonBaseline: null }, { params: { id: "B" } },
    { projectGeneration: { current: 5 } },
  ]) assert.equal(expressionValue("revisionBaseline", { ...context, ...changed }), null);
});

test("revision preview compares baseline to current text and renders titles and diff blocks as plain text", () => {
  const baseline = { projectId: "A", generation: 3, title: "基准<标题>", body: "原稿\n旧句" };
  const changes = [
    { kind: "same", text: "<b>共同段</b>" },
    { kind: "removed", text: "<script>旧句</script>" },
    { kind: "added", text: "<img src=x onerror=alert(1)>" },
  ];
  const comparisons = [];
  const tree = renderPanel({ revisionBaseline: baseline, revisionDiffOpen: true, title: "当前&标题", body: "原稿\n新句",
    compareDraftLines: (...args) => { comparisons.push(args); return changes; } });
  const nodes = elements(tree);
  assert.deepEqual(comparisons, [[baseline.body, "原稿\n新句"]]);
  const region = nodes.find((node) => node.props.role === "region");
  assert.match(region.props["aria-label"], /本机便笺.*差异/);
  assert.match(text(region), /− 基准标题：基准<标题>/);
  assert.match(text(region), /\+ 当前标题：当前&标题/);
  assert.deepEqual(nodes.filter((node) => node.type === "pre").map(text), changes.map((change) => change.text));
  assert.equal(nodes.some((node) => "dangerouslySetInnerHTML" in node.props || ["script", "img", "b"].includes(node.type)), false);
  assert.match(text(region), /− 修订基准/);
  assert.match(text(region), /\+ 当前便笺/);
  const unchangedTitle = renderPanel({ revisionBaseline: baseline, revisionDiffOpen: true, title: baseline.title,
    compareDraftLines: () => [] });
  assert.doesNotMatch(text(unchangedTitle), /基准标题：|当前标题：/);
});

test("comparison controls toggle and clear session state without changing the note", () => {
  const baseline = { projectId: "A", generation: 3, title: "旧标题", body: "旧正文" };
  let open = false;
  let captured = baseline;
  const bindings = { revisionBaseline: baseline, revisionDiffOpen: false,
    setRevisionDiffOpen: (value) => { open = typeof value === "function" ? value(open) : value; },
    setComparisonBaseline: (value) => { captured = value; } };
  const nodes = elements(renderPanel(bindings));
  const toggle = nodes.find((node) => node.type === "button" && node.props["aria-controls"]);
  assert.equal(toggle.props["aria-expanded"], false);
  assert.match(text(toggle), /查看修订差异/);
  toggle.props.onClick();
  assert.equal(open, true);
  const expanded = elements(renderPanel({ ...bindings, revisionDiffOpen: true, compareDraftLines: () => [] }));
  assert.equal(expanded.find((node) => node.props.role === "region").props.id, toggle.props["aria-controls"]);
  expanded.find((node) => node.type === "button" && text(node) === "清除对比基准").props.onClick();
  assert.equal(captured, null);
  assert.equal(open, false);
  assert.equal(elements(renderPanel()).filter((node) => node.type === "button").length, 1);
  assert.equal(elements(renderPanel({ fieldsDisabled: true })).find((node) => node.type === "button").props.disabled, true);
});

test("reload and project changes discard the baseline while autosave, edits and imports preserve it", () => {
  const loader = functionSource("loadLocalNote");
  assert.match(loader, /setComparisonBaseline\(null\)/);
  assert.match(loader, /setRevisionDiffOpen\(false\)/);
  assert.ok(loader.indexOf("setComparisonBaseline(null)") < loader.indexOf("localStorage.getItem"));
  const projectEffect = findNode((node) => ts.isCallExpression(node) && node.expression.getText(page) === "useEffect"
    && node.arguments[1]?.getText(page) === "[params.id]" && node.arguments[0].getText(page).includes("loadLocalNote(projectId)"));
  assert.ok(projectEffect);
  for (const name of ["persist", "scheduleAutosave", "editTitle", "editBody", "importTextFile"]) {
    assert.doesNotMatch(functionSource(name), /setComparisonBaseline|setRevisionDiffOpen/, `${name} must preserve the session baseline`);
  }
  assert.doesNotMatch(functionSource("captureRevisionBaseline") + panel.getText(page), /localStorage|storageBaseline|parseOfflineNote|\bapi\s*\(|\bfetch\s*\(/);
});
