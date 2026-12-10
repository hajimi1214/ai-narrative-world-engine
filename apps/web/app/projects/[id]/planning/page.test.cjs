const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "page.tsx"), "utf8");
const sourceFile = ts.createSourceFile("page.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

test("planning volume tree exposes expanded state and controls a stable subtree", () => {
  assert.equal(sourceFile.parseDiagnostics.length, 0, "planning page TSX should parse");
  assert.match(source, /const isOpen = Boolean\(open\[item\.number\]\)/);
  assert.match(source, /const childrenId = `plan-volume-\$\{plan\.id\}-\$\{item\.number\}-children`/);
  assert.match(source, /aria-expanded=\{isOpen\} aria-controls=\{childrenId\}/);
  assert.match(source, /<div id=\{childrenId\} className="tree-children" style=\{\{ display: isOpen \? undefined : "none" \}\}/);
  assert.match(source, /if \(selectNode\("volume", item\)\) setOpen\(\(current\) => \(\{ \.\.\.current, \[item\.number\]: !current\[item\.number\] \}\)\)/);
});

test("selected chapter task links to its workbench only in chapter view", () => {
  assert.match(source, /action=\{view === "chapter" && chapter \? <Link className="button secondary" href=\{`\/projects\/\$\{params\.id\}\/chapters\?chapter_number=\$\{chapter\.number\}`\}>打开章节工作台<\/Link> : undefined\}/);
});
