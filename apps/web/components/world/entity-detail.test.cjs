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
  assert.match(source, /profile\.description \? <p>\{profile\.description\}<\/p>/);
  assert.match(source, /profile\.entries\.map\(\(\[key,value\]\)/);
  assert.match(source, /const presentation = formatEntityProfileValue\(value\)/);
  assert.match(source, /<pre style=\{\{ margin: 0, maxWidth: "100%", whiteSpace: "pre-wrap", overflowWrap: "anywhere"/);
  assert.match(source, /presentation\.structured \? <pre/);
  assert.doesNotMatch(source, /Object\.entries\(item\.profile\s*\|\|\s*\{\}\)/);
});

test("empty entity profiles show an accessible empty state while populated profiles keep their existing paths", () => {
  assert.match(source, /profile\.description\s*\?\s*<p>\{profile\.description\}<\/p>\s*:\s*profile\.entries\.length\s*\?\s*<div className="key-value-grid">/);
  assert.match(source, /<p className="muted" role="status">暂无实体资料。<\/p>/);
  assert.match(source, /profile\.entries\.map\(\(\[key,value\]\)/, "object profile entries should remain rendered");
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
    if (ts.isReturnStatement(node) && node.expression && ts.isJsxElement(node.expression)
      && node.expression.openingElement.tagName.getText(sourceFile) === "main") {
      pageReturns.push(node.expression);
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
