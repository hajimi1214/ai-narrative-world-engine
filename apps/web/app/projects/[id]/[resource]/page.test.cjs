const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "page.tsx"), "utf8");
const sourceFile = ts.createSourceFile("page.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

test("resource workspace remounts when its project or resource route segment changes", () => {
  let resourceWorkspace;
  const visit = (node) => {
    if ((ts.isJsxSelfClosingElement(node) || ts.isJsxElement(node))
      && node.tagName.getText(sourceFile) === "ResourceWorkspace") {
      resourceWorkspace = node;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  assert.ok(resourceWorkspace, "the route should render the shared ResourceWorkspace");
  const attributes = ts.isJsxElement(resourceWorkspace) ? resourceWorkspace.openingElement.attributes : resourceWorkspace.attributes;
  const key = attributes.properties.find((attribute) => ts.isJsxAttribute(attribute) && attribute.name.getText(sourceFile) === "key");
  assert.ok(key?.initializer && ts.isJsxExpression(key.initializer), "the workspace should have a route-derived React key");
  assert.equal(key.initializer.expression?.getText(sourceFile), "`${params.id}:${params.resource}`");
});
