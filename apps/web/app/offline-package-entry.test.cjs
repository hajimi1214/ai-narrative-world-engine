const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "../offline-package/entry.tsx"), "utf8");
const moduleExports = {};
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
vm.runInNewContext(compiled, {
  exports: moduleExports,
  URLSearchParams,
  require(name) {
    if (name === "react") return { useEffect() {}, useState() {} };
    if (name === "react/jsx-runtime") return {};
    if (name === "../components/chapters/offline-book-workspace") return { OfflineBookWorkspace() {} };
    assert.fail(`unexpected dependency ${name}`);
  },
});

const select = moduleExports.offlineWorkspaceSelection;
const plain = (value) => JSON.parse(JSON.stringify(value));

test("standalone entry defaults to the local book and first chapter", () => {
  assert.deepEqual(plain(select("")), { bookId: "local", chapterNumber: 1 });
  assert.deepEqual(plain(select("?from=package")), { bookId: "local", chapterNumber: 1 });
});

test("standalone entry accepts a valid book ID and chapter in the twelve-slot range", () => {
  assert.deepEqual(plain(select("?book=restored-copy_2&chapter=12")), {
    bookId: "restored-copy_2",
    chapterNumber: 12,
  });
  assert.deepEqual(plain(select("?book=A&chapter=1")), { bookId: "A", chapterNumber: 1 });
  assert.deepEqual(plain(select(`?book=${"a".repeat(80)}&chapter=01`)), {
    bookId: "a".repeat(80),
    chapterNumber: 1,
  });
});

test("standalone entry rejects unsafe and overlong book IDs without selecting storage", () => {
  for (const bookId of ["", "../local", "book/other", "中文", "local:chapter-2", "a".repeat(81)]) {
    assert.equal(select(`?book=${encodeURIComponent(bookId)}`), null, `book ID ${JSON.stringify(bookId)} must be rejected`);
  }
});

test("standalone entry rejects duplicate query parameters", () => {
  assert.equal(select("?book=first&book=second"), null, "duplicate book IDs must not select an ambiguous storage key");
  assert.equal(select("?chapter=1&chapter=2"), null, "duplicate chapter numbers must not select an ambiguous slot");
});

test("standalone entry rejects invalid chapter bounds and non-integer values", () => {
  for (const chapter of ["", "0", "13", "1.5", "NaN", "Infinity", "chapter-2"]) {
    assert.equal(select(`?chapter=${encodeURIComponent(chapter)}`), null, `chapter ${JSON.stringify(chapter)} must be rejected`);
  }
});
