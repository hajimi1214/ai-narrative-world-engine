const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "project-shell.tsx"), "utf8");
const sourceFile = ts.createSourceFile("project-shell.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const declarations = sourceFile.statements.filter((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "activeNavigationHref");
assert.equal(declarations.length, 1, "sidebar route matching should stay testable");
const compiled = ts.transpileModule(`export ${declarations[0].getText(sourceFile)}`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(compiled, { exports: helper });

test("nested routes select only the longest matching sidebar destination", () => {
  const hrefs = ["/projects/book", "/projects/book/director", "/projects/book/director/auto"];
  assert.equal(helper.activeNavigationHref("/projects/book/director/auto/runs/42", hrefs), "/projects/book/director/auto");
  assert.equal(helper.activeNavigationHref("/projects/book/director/volume", hrefs), "/projects/book/director");
  assert.equal(helper.activeNavigationHref("/projects/book/characters/42", ["/projects/book/characters"]), "/projects/book/characters");
});

test("route matching respects segment boundaries and active links expose current-page state", () => {
  assert.equal(helper.activeNavigationHref("/projects/book/director-old", ["/projects/book/director"]), null);
  assert.match(source, /const active = href === activeHref/);
  assert.match(source, /aria-current=\{active \? "page" : undefined\}/);
});
