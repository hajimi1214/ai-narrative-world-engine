const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "entity-detail.tsx"), "utf8");
const routeSource = fs.readFileSync(path.join(__dirname, "../../app/projects/[id]/world-entities/[entityId]/page.tsx"), "utf8");
const sourceFile = ts.createSourceFile("entity-detail.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const helperDeclarations = sourceFile.statements.filter((statement) =>
  ts.isFunctionDeclaration(statement) && ["entityProfilePresentation", "formatEntityProfileValue", "isEntityInProject"].includes(statement.name?.text || ""),
);
assert.equal(helperDeclarations.length, 3, "entity ownership and profile helpers should stay independently testable");
const compiled = ts.transpileModule(`${helperDeclarations.map((declaration) => declaration.getText(sourceFile)).join("\n")}\nexports.entityProfilePresentation = entityProfilePresentation; exports.formatEntityProfileValue = formatEntityProfileValue; exports.isEntityInProject = isEntityInProject;`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(compiled, { exports: helper, Object, Array });

function variableInitializer(name) {
  let initializer;
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) {
      initializer = node.initializer;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  assert.ok(initializer, `${name} should remain available for focused tests`);
  return initializer;
}

const copyEntityIdInitializer = variableInitializer("copyEntityId");
const compiledCopyEntityId = ts.transpileModule(
  `exports.copyEntityId = ${copyEntityIdInitializer.getText(sourceFile)};`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;

function createCopyHarness(navigatorValue) {
  const feedback = [];
  const request = { current: 0 };
  const currentCopyScope = { current: { projectId: "project-a", entityId: "entity-7c4a" } };
  const input = {
    focusCalls: 0,
    selectCalls: 0,
    focus() { this.focusCalls += 1; },
    select() { this.selectCalls += 1; },
  };
  const exports = {};
  vm.runInNewContext(compiledCopyEntityId, {
    exports,
    navigator: navigatorValue,
    copyRequest: request,
    currentCopyScope,
    entityIdInput: { current: input },
    projectId: "project-a",
    entityId: "entity-7c4a",
    setCopyFeedback(value) { feedback.push(JSON.parse(JSON.stringify(value))); },
  });
  return { copyEntityId: exports.copyEntityId, feedback, request, currentCopyScope, input };
}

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

test("nested profile values render as readable JSON while scalars, null and missing values stay clear", () => {
  const nested = { gate: { direction: "东侧", open: true }, routes: ["堤顶", { level: 2 }], note: null };
  assert.equal(helper.formatEntityProfileValue(nested).structured, true);
  assert.equal(helper.formatEntityProfileValue(nested).text, JSON.stringify(nested, null, 2));
  assert.deepEqual(JSON.parse(JSON.stringify(helper.formatEntityProfileValue("东堤"))), { text: "东堤", structured: false });
  assert.deepEqual(JSON.parse(JSON.stringify(helper.formatEntityProfileValue(12))), { text: "12", structured: false });
  assert.deepEqual(JSON.parse(JSON.stringify(helper.formatEntityProfileValue(null))), { text: "空值（null）", structured: false });
  assert.deepEqual(JSON.parse(JSON.stringify(helper.formatEntityProfileValue(undefined))), { text: "未提供", structured: false });
});

test("entity details route profiles through the renderer", () => {
  assert.match(source, /const profile = entityProfilePresentation\(item\.profile\)/);
  assert.match(source, /profile\.description\.trim\(\)[\s\S]*?\?\s*<p style=\{\{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" \}\}>\{profile\.description\}<\/p>/,
    "nonblank descriptions should retain entered line breaks and wrap long unbroken text");
  assert.match(source, /profile\.entries\.map\(\(\[key,\s*value\]\)/);
  assert.match(source, /const presentation = formatEntityProfileValue\(value\)/);
  assert.match(source, /<pre style=\{\{ margin: 0, maxWidth: "100%", whiteSpace: "pre-wrap", overflowWrap: "anywhere"/);
  assert.match(source, /presentation\.structured\s*\?\s*<pre/);
  assert.doesNotMatch(source, /Object\.entries\(item\.profile\s*\|\|\s*\{\}\)/);
});

test("empty entity profiles show an accessible empty state while populated profiles keep their existing paths", () => {
  assert.match(source, /profile\.description\.trim\(\)[\s\S]*?\?\s*<p style=\{\{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" \}\}>\{profile\.description\}<\/p>[\s\S]*?:\s*profile\.entries\.length[\s\S]*?\?\s*<div className="key-value-grid">/);
  assert.match(source, /<p className="muted" role="status">暂无实体资料。<\/p>/);
  assert.match(source, /profile\.entries\.map\(\(\[key,\s*value\]\)/, "object profile entries should remain rendered");
  assert.equal(helper.entityProfilePresentation(" \n\t").description, " \n\t", "the source description should remain unchanged for any populated text");
  assert.match(source, /profile\.description\.trim\(\)[\s\S]*?\?\s*<p style=\{\{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" \}\}>\{profile\.description\}<\/p>/,
    "whitespace-only descriptions should use the empty state while nonblank text stays untrimmed for display");
});

test("a valid owned entity exposes its exact ID and an accessible copy action", () => {
  const guardPosition = source.indexOf("if (!isEntityInProject(item, projectId, entityId))");
  const loadedMarkup = source.slice(guardPosition);
  assert.ok(guardPosition >= 0, "the project ownership guard should remain in place");
  assert.match(loadedMarkup, /<input ref=\{entityIdInput\} aria-label="实体 ID" type="text" readOnly value=\{item\.id\}/,
    "the visible, selectable entity ID input should be the target of the manual-copy fallback");
  assert.match(loadedMarkup, /<button type="button" className="secondary" onClick=\{\(\) => void copyEntityId\(item\.id\)\}[^>]*>[\s\S]*?visibleCopyStatus === "copying" \? "正在复制…" : "复制实体 ID"[\s\S]*?<\/button>/,
    "the action should copy only the currently validated entity ID");
  assert.match(loadedMarkup, /visibleCopyStatus === "copied" && <p[^>]*role="status"[^>]*>实体 ID 已复制。/,
    "copy success should be announced as a status");

  const item = { id: "entity-7c4a", project_id: "project-a" };
  assert.equal(helper.isEntityInProject(item, "project-a", item.id), true);
});

test("copy writes the exact entity ID and reports an accessible success", async () => {
  const writes = [];
  const harness = createCopyHarness({ clipboard: { writeText: async (value) => writes.push(value) } });
  await harness.copyEntityId("entity-7c4a");

  assert.deepEqual(writes, ["entity-7c4a"]);
  assert.deepEqual(harness.feedback.map((entry) => entry.status), ["copying", "copied"]);
  assert.deepEqual(harness.feedback.at(-1), { projectId: "project-a", entityId: "entity-7c4a", status: "copied" });
  assert.equal(harness.input.focusCalls, 0, "successful clipboard writes should not move focus");
  assert.equal(harness.input.selectCalls, 0, "successful clipboard writes should not select the ID input");
});

test("unavailable or rejecting clipboard reports failure while the ID stays selectable", async () => {
  const unavailable = createCopyHarness({});
  await unavailable.copyEntityId("entity-7c4a");
  const rejected = createCopyHarness({ clipboard: { writeText: async () => { throw new Error("synthetic denied"); } } });
  await rejected.copyEntityId("entity-7c4a");

  assert.equal(unavailable.feedback.at(-1).status, "failed", "missing clipboard support should report failure");
  assert.equal(rejected.feedback.at(-1).status, "failed", "rejected writes should report failure");
  assert.deepEqual([unavailable.input.focusCalls, unavailable.input.selectCalls], [1, 1],
    "unavailable clipboard support should focus and select the visible ID");
  assert.deepEqual([rejected.input.focusCalls, rejected.input.selectCalls], [1, 1],
    "a rejected clipboard write should focus and select the visible ID");
  assert.match(source, /visibleCopyStatus === "failed" && <p className="field-error" role="alert">复制失败，请手动选择实体 ID 后复制。/);
  assert.match(source, /aria-label="实体 ID" type="text" readOnly value=\{item\.id\}/,
    "the read-only ID control should remain visible after either failure path");
});

test("a clipboard completion from an obsolete entity scope cannot overwrite current feedback", async () => {
  let resolveWrite;
  const harness = createCopyHarness({ clipboard: { writeText: () => new Promise((resolve) => { resolveWrite = resolve; }) } });
  const pending = harness.copyEntityId("entity-7c4a");

  harness.request.current += 1;
  resolveWrite();
  await pending;

  assert.deepEqual(harness.feedback.map((entry) => entry.status), ["copying"],
    "a late completion after entity change or unmount must not publish success or failure feedback");
  assert.match(source, /copyFeedback\?\.projectId === projectId && copyFeedback\.entityId === entityId/,
    "rendered feedback must stay scoped to the current project and entity");
});

test("a late clipboard rejection from another entity cannot focus or select the current entity ID", async () => {
  let rejectWrite;
  const harness = createCopyHarness({ clipboard: { writeText: () => new Promise((_, reject) => { rejectWrite = reject; }) } });
  const pending = harness.copyEntityId("entity-7c4a");

  harness.request.current += 1;
  harness.currentCopyScope.current = { projectId: "project-b", entityId: "entity-other" };
  rejectWrite(new Error("synthetic denied"));
  await pending;

  assert.deepEqual(harness.feedback.map((entry) => entry.status), ["copying"],
    "an obsolete rejection must not publish failure for the current entity");
  assert.equal(harness.input.focusCalls, 0, "an obsolete rejection must not move focus to the new entity");
  assert.equal(harness.input.selectCalls, 0, "an obsolete rejection must not select the new entity ID");
});

test("the project entity route passes both route identifiers to the detail component", () => {
  assert.match(routeSource, /<EntityDetail projectId=\{params\.id\} entityId=\{params\.entityId\} \/>/);
});

test("entity detail cache identity includes both project and entity identifiers", () => {
  assert.match(source, /queryKey:\s*\["entity",\s*projectId,\s*entityId\]/);
});

test("entity ownership guard rejects missing or mismatched project ownership before rendering details", () => {
  assert.equal(helper.isEntityInProject({ id: "entity-1", project_id: "project-a" }, "project-a", "entity-1"), true,
    "an entity belonging to the route project may render");
  assert.equal(helper.isEntityInProject({ id: "entity-1", project_id: "project-a" }, "project-b", "entity-1"), false,
    "an entity belonging to another project must not render");
  assert.equal(helper.isEntityInProject({ id: "entity-1" }, "project-a", "entity-1"), false,
    "missing ownership metadata must fail closed");
  assert.equal(helper.isEntityInProject({ project_id: "project-a" }, "project-a", "entity-1"), false,
    "missing entity IDs must fail closed");
  assert.equal(helper.isEntityInProject({ id: "entity-2", project_id: "project-a" }, "project-a", "entity-1"), false,
    "the fetched entity must match the route entity ID");
  assert.equal(helper.isEntityInProject(undefined, "project-a", "entity-1"), false,
    "missing query data must fail closed");
  assert.equal(helper.isEntityInProject({ id: "entity-1", project_id: "project-a" }, "", "entity-1"), false,
    "missing project identifiers must fail closed");

  const guardPosition = source.indexOf("if (!isEntityInProject(item, projectId, entityId))");
  const profilePosition = source.indexOf("const profile = entityProfilePresentation(item.profile)");
  assert.ok(guardPosition >= 0 && guardPosition < profilePosition,
    "the ownership check must return before any entity details are read for rendering");
  assert.match(source.slice(guardPosition, profilePosition), /return <main className="stack">\{backLink\}<ErrorState message="暂时无法读取世界实体。" retry=\{\(\) => void query\.refetch\(\)\} \/><\/main>/,
    "mismatched or missing ownership should retain a safe retry path");
});

test("entity query failures keep the generic error and retry path", () => {
  assert.match(source, /if \(query\.isError\) return <main className="stack">\{backLink\}<ErrorState message="暂时无法读取世界实体。" retry=\{\(\) => void query\.refetch\(\)\} \/><\/main>/);
});

test("entity details link back to the current project's world encyclopedia in every page state", () => {
  const component = sourceFile.statements.find((statement) =>
    ts.isFunctionDeclaration(statement) && statement.name?.text === "EntityDetail");
  assert.ok(component, "the entity detail component should remain identifiable");

  let backLink;
  const pageReturns = [];
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "backLink") {
      backLink = node.initializer;
    }
    const expression = node.expression && ts.isParenthesizedExpression(node.expression)
      ? node.expression.expression
      : node.expression;
    if (ts.isReturnStatement(node) && expression && ts.isJsxElement(expression)
      && expression.openingElement.tagName.getText(sourceFile) === "main") {
      pageReturns.push(expression);
    }
    ts.forEachChild(node, visit);
  };
  visit(component);

  assert.ok(backLink && ts.isJsxElement(backLink), "the detail view should define a reusable return link");
  assert.equal(backLink.openingElement.tagName.getText(sourceFile), "Link", "the return control should use Next.js navigation");
  const href = backLink.openingElement.attributes.properties.find((attribute) =>
    ts.isJsxAttribute(attribute) && attribute.name.getText(sourceFile) === "href");
  assert.ok(href?.initializer && ts.isJsxExpression(href.initializer), "the return link should expose a route expression");
  assert.equal(href.initializer.expression?.getText(sourceFile), "`/projects/${projectId}/world-entities`");
  assert.ok(backLink.getText(sourceFile).includes("返回世界百科"), "the return link should be clearly labeled");

  assert.equal(pageReturns.length, 4, "loading, query failure, ownership failure, and loaded states should return page content");
  for (const [index, page] of pageReturns.slice(0, 3).entries()) {
    assert.doesNotMatch(page.getText(sourceFile), /实体 ID|复制实体 ID/,
      `loading, query failure, and ownership failure state ${index + 1} must not expose ID controls`);
  }
  assert.match(pageReturns[3].getText(sourceFile), /实体 ID|复制实体 ID/,
    "only the validated loaded entity state should expose ID controls");
  for (const [index, page] of pageReturns.entries()) {
    let includesBackLink = false;
    const findBackLinkUse = (node) => {
      if (ts.isIdentifier(node) && node.text === "backLink") includesBackLink = true;
      if (!includesBackLink) ts.forEachChild(node, findBackLinkUse);
    };
    findBackLinkUse(page);
    assert.equal(includesBackLink, true, `entity page state ${index + 1} should include the world encyclopedia link`);
  }
});
