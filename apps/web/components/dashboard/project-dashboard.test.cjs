const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "project-dashboard.tsx"), "utf8");
const sourceFile = ts.createSourceFile("project-dashboard.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

test("chapter progress meter exposes its current value to assistive technology", () => {
  assert.equal(sourceFile.parseDiagnostics.length, 0, "dashboard TSX should parse");
  assert.match(source, /className="meter-track" role="progressbar" aria-label="正文推进" aria-valuemin=\{0\} aria-valuemax=\{100\} aria-valuenow=\{chaptersProgress\}/);
  assert.match(source, /<i style=\{\{ width: `\$\{chaptersProgress\}%` \}\} \/>/);
});
