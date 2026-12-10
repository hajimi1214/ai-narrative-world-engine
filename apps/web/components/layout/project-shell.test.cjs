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

const projectStatusDeclarations = sourceFile.statements.filter((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "projectStatusLabel");
assert.equal(projectStatusDeclarations.length, 1, "project status labeling should stay testable");
const projectStatusCompiled = ts.transpileModule(`${projectStatusDeclarations[0].getText(sourceFile)}\nexports.projectStatusLabel = projectStatusLabel;`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const projectStatusHelper = {};
const displayStatusCalls = [];
vm.runInNewContext(projectStatusCompiled, {
  exports: projectStatusHelper,
  displayStatus: (status) => { displayStatusCalls.push(status); return `mapped:${status}`; },
});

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

test("the project topbar labels ACTIVE as enabled and delegates other statuses", () => {
  displayStatusCalls.length = 0;
  assert.equal(projectStatusHelper.projectStatusLabel("ACTIVE"), "已启用");
  assert.deepEqual(displayStatusCalls, [], "ACTIVE has a project-specific label");
  assert.equal(projectStatusHelper.projectStatusLabel("DRAFT"), "mapped:DRAFT");
  assert.deepEqual(displayStatusCalls, ["DRAFT"], "non-ACTIVE statuses keep the shared displayStatus mapping");
});
