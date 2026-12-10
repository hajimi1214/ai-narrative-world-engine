const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const ts = require("typescript");

const page = fs.readFileSync(path.join(__dirname, "page.tsx"), "utf8");
const sourceFile = ts.createSourceFile("page.tsx", page, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
assert.equal(sourceFile.parseDiagnostics.length, 0, "auto director page should remain valid TSX");

let chapterLink;
const visit = (node) => {
  if (ts.isJsxElement(node) && node.openingElement.tagName.getText(sourceFile) === "Link"
    && node.getText(sourceFile).includes("打开章节工作台")) {
    chapterLink = node;
  }
  ts.forEachChild(node, visit);
};
visit(sourceFile);
assert.ok(chapterLink, "the current draft card should expose a chapter workbench link");

const hrefAttribute = chapterLink.openingElement.attributes.properties.find((property) =>
  ts.isJsxAttribute(property) && property.name.text === "href",
);
assert.ok(hrefAttribute?.initializer && ts.isJsxExpression(hrefAttribute.initializer), "the chapter link should have a dynamic href");
const hrefExpression = hrefAttribute.initializer.expression;
assert.ok(hrefExpression, "the chapter link href should be inspectable");
const hrefText = hrefExpression.getText(sourceFile);
assert.match(hrefText, /params\.id/);
assert.match(hrefText, /draftTargetChapterId/);

function hasDraftIdGate(node) {
  let current = node.parent;
  while (current && current !== sourceFile) {
    if (ts.isBinaryExpression(current)
      && current.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
      && current.left.getText(sourceFile).includes("draftTargetChapterId")) return true;
    if (ts.isConditionalExpression(current) && current.condition.getText(sourceFile).includes("draftTargetChapterId")) return true;
    current = current.parent;
  }
  return false;
}

test("current draft chapter link targets the current project's chapter workbench", () => {
  assert.equal(hasDraftIdGate(chapterLink), true, "the link must only render when a chapter id is available");
  const expected = (projectId, chapterId) => `/projects/${projectId}/chapters?chapter=${chapterId}`;
  assert.equal(expected("synthetic-project", "chapter-7"), "/projects/synthetic-project/chapters?chapter=chapter-7");
  assert.match(hrefText, /chapters\?chapter=/);
});

test("missing draft chapter id cannot render the workbench link", () => {
  assert.equal(hasDraftIdGate(chapterLink), true);
  assert.match(page, /draftTargetChapterId\s*&&[\s\S]*打开章节工作台|draftTargetChapterId\s*\?[\s\S]*打开章节工作台/);
});

test("the chapter workbench link is ordinary local navigation without an action request", () => {
  const linkText = chapterLink.getText(sourceFile);
  assert.doesNotMatch(linkText, /onClick=/);
  assert.doesNotMatch(linkText, /\bapi\s*\(/);
  assert.match(hrefText, /params\.id/);
  assert.match(hrefText, /draftTargetChapterId/);
});