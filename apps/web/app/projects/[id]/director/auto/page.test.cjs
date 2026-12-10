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

function findNodes(root, predicate, matches = []) {
  if (predicate(root)) matches.push(root);
  ts.forEachChild(root, (child) => {
    findNodes(child, predicate, matches);
  });
  return matches;
}

const chapterDetailEffect = findNodes(sourceFile, (node) =>
  ts.isCallExpression(node)
  && ts.isIdentifier(node.expression)
  && node.expression.text === "useEffect"
  && node.arguments[0]
  && node.arguments[0].getText(sourceFile).includes("planning-task"),
)[0]?.arguments[0];

function jsxButtonText(button) {
  return button.getText(sourceFile).replace(/<[^>]*>/g, " ");
}

function retryButtonFor(kind) {
  const aliases = kind === "task" ? ["task", "planning"] : [kind];
  return findNodes(sourceFile, (node) => {
    if (!ts.isJsxElement(node) || node.openingElement.tagName.getText(sourceFile) !== "button") return false;
    const text = jsxButtonText(node);
    const onClick = node.openingElement.attributes.properties.find((property) =>
      ts.isJsxAttribute(property) && property.name.text === "onClick",
    );
    return /重试/.test(text)
      && aliases.some((alias) => new RegExp(alias, "i").test(text) || new RegExp(alias, "i").test(onClick?.getText(sourceFile) || ""));
  })[0];
}

test("chapter quality and task requests keep separate loading and error state", () => {
  assert.ok(chapterDetailEffect, "chapter detail loading effect should remain identifiable");
  const identifiers = new Set(findNodes(sourceFile, ts.isIdentifier).map((node) => node.text));
  for (const [kind, aliases] of [["quality", ["quality"]], ["task", ["task", "planning"]]]) {
    for (const status of ["loading", "error"]) {
      assert.ok(
        [...identifiers].some((name) => aliases.some((alias) => name.toLowerCase().includes(alias)) && name.toLowerCase().includes(status)),
        `${kind} should have its own ${status} state`,
      );
    }
  }
});

test("chapter quality and task requests are launched together and handled independently", () => {
  assert.ok(chapterDetailEffect, "chapter detail loading effect should remain identifiable");
  const effectText = chapterDetailEffect.getText(sourceFile);
  assert.match(effectText, /Promise\.allSettled\s*\(/, "one failed detail request must not discard the other result");
  assert.match(effectText, /chapters\/\$\{chapterId\}\/quality/);
  assert.match(effectText, /chapters\/\$\{chapterId\}\/planning-task/);
  assert.match(effectText, /signal:\s*controller\.signal/);
});

test("retrying one chapter detail does not clear or request the other detail", () => {
  for (const [kind, sibling, aliases] of [
    ["quality", "task", ["quality"]],
    ["task", "quality", ["task", "planning"]],
  ]) {
    const button = retryButtonFor(kind);
    assert.ok(button, `${kind} should expose its own retry action`);
    const handler = button.openingElement.attributes.properties.find((property) =>
      ts.isJsxAttribute(property) && property.name.text === "onClick",
    );
    const handlerText = handler?.getText(sourceFile) || "";
    assert.ok(aliases.some((alias) => new RegExp(alias, "i").test(handlerText)), `${kind} retry should target the matching detail`);
    assert.doesNotMatch(handlerText, new RegExp(`set${sibling}\\s*\\(\\s*(?:undefined|null)`, "i"));
    assert.doesNotMatch(handlerText, new RegExp(`planning-task|/quality`, "i"));
  }
});

test("chapter detail errors remain visible before a draft step exists", () => {
  assert.match(page, /\{\(run\.current_chapter_id \|\| draftStep\) && <section/);
  assert.match(page, /\{draftStep && <p>草稿引用：\{draftStep\.output_artifact_id\}<\/p>\}/);
});

test("each retry requests and updates only its own chapter detail", () => {
  const retry = findNodes(sourceFile, (node) =>
    ts.isFunctionDeclaration(node) && node.name?.text === "retryChapterDetail",
  )[0];
  assert.ok(retry, "the targeted retry handler should remain identifiable");
  const retryText = retry.getText(sourceFile);
  assert.match(retryText, /chapters\/\$\{chapterId\}\/\$\{isQuality \? "quality" : "planning-task"\}/);
  assert.match(retryText, /if \(isQuality\) setQuality\(/);
  assert.match(retryText, /else setTask\(/);
  assert.match(retryText, /if \(isQuality\) \{ setQualityLoading\(true\); setQualityError\(""\); \}/);
  assert.match(retryText, /else \{ setTaskLoading\(true\); setTaskError\(""\); \}/);
});

test("chapter changes and unmounts invalidate old detail responses", () => {
  assert.ok(chapterDetailEffect, "chapter detail loading effect should remain identifiable");
  const effectText = chapterDetailEffect.getText(sourceFile);
  assert.match(effectText, /generation\s*!==\s*chapterDetailGeneration\.current/);
  assert.match(effectText, /run\?\.current_chapter_id\s*!==\s*chapterId/);
  assert.match(effectText, /return\s*\(\)\s*=>\s*\{\s*controller\.abort\(\)/);
});

test("current checkpoint title uses the shared safe run-stage label", () => {
  const labelImport = sourceFile.statements.find((statement) =>
    ts.isImportDeclaration(statement)
    && statement.moduleSpecifier.text.endsWith("components/live/run-recovery-panel"),
  );
  assert.ok(labelImport, "the auto director should import the shared run-stage label");
  assert.match(labelImport.getText(sourceFile), /runStageLabel/);

  const stageHeadings = findNodes(sourceFile, (node) =>
    ts.isJsxElement(node)
    && node.openingElement.tagName.getText(sourceFile) === "h2"
    && node.getText(sourceFile).includes("run.current_stage"),
  );
  assert.equal(stageHeadings.length, 1, "the current-stage heading should remain identifiable");
  const heading = stageHeadings[0].getText(sourceFile);
  assert.match(heading, /\{runStageLabel\(run\.current_stage,\s*labels\)\}/);
  assert.doesNotMatch(heading, /labels\[run\.current_stage\]\s*\|\|\s*run\.current_stage/);
  assert.match(page, /IDEA:\s*"灵感"/);
  assert.match(page, /CHAPTER_EXECUTION:\s*"章节正文"/);
});
