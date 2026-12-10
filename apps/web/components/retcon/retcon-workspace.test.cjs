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

test("impact application confirmation is disabled and labels the pending request", () => {
  const applyButton = sourceFile.statements.length
    ? (() => {
      let found;
      const visit = (node) => {
        if (found || !ts.isJsxElement(node) || node.openingElement.tagName.getText(sourceFile) !== "button") {
          ts.forEachChild(node, visit);
          return;
        }
        if (node.getText(sourceFile).includes("apply.mutate()")) found = node;
      };
      visit(sourceFile);
      return found;
    })()
    : null;

  assert.ok(applyButton, "the impact confirmation button should remain identifiable");
  const buttonText = applyButton.getText(sourceFile);
  const disabled = applyButton.openingElement.attributes.properties.find((property) =>
    ts.isJsxAttribute(property) && property.name.text === "disabled",
  );
  assert.ok(disabled, "the confirmation button must expose a disabled condition");
  assert.match(disabled.getText(sourceFile), /apply\.isPending/);
  assert.match(buttonText, /正在应用…/);
  assert.match(buttonText, /确认应用历史修改/);
  assert.match(buttonText, /apply\.mutate\(\)/);
});

test("impact application keeps its existing success refresh and failure recovery callbacks", () => {
  let applyInitializer;
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "apply") {
      applyInitializer = node.initializer;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  assert.ok(applyInitializer, "the impact application mutation should remain declared in the page");
  const mutation = applyInitializer.getText(sourceFile);
  assert.match(mutation, /onSuccess/);
  assert.match(mutation, /setConfirmOpen\(false\)/);
  assert.match(mutation, /\["retcon-plan",planId\]/);
  assert.match(mutation, /\["retcon-applications",projectId\]/);
  assert.match(mutation, /onError/);
  assert.match(mutation, /应用失败/);
});
