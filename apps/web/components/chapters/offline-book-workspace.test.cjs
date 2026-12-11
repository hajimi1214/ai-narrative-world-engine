const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const componentPath = path.join(__dirname, "offline-book-workspace.tsx");
const pagePath = path.join(__dirname, "../../app/offline-writing/page.tsx");
const componentSource = fs.readFileSync(componentPath, "utf8");
const pageSource = fs.readFileSync(pagePath, "utf8");
const notesSource = fs.readFileSync(path.join(__dirname, "../../app/offline-notes.ts"), "utf8");
const bookSource = fs.readFileSync(path.join(__dirname, "../../app/offline-book.ts"), "utf8");

function compileModule(source, filename, imports = {}, globals = {}) {
  const exports = {};
  const outputText = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      jsx: ts.JsxEmit.ReactJSX,
    },
    fileName: filename,
  }).outputText;
  vm.runInNewContext(outputText, {
    exports,
    require(name) {
      assert.ok(name in imports, `unexpected module import ${name}; this author workflow must stay local`);
      return imports[name];
    },
    TextDecoder,
    TextEncoder,
    Date,
    ...globals,
  });
  return exports;
}

function compilePlainModule(source, filename) {
  const exports = {};
  vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: filename,
  }).outputText, { exports, TextDecoder, TextEncoder, Date });
  return exports;
}

const notes = compilePlainModule(notesSource, "offline-notes.ts");
const book = compileModule(bookSource, "offline-book.ts", { "./offline-notes": notes });
const localChapterId = book.offlineBookChapterId("local", 1);
const workingCopy = {
  schema_version: "offline-book.v1",
  title: "合成整书",
  exported_at: "2026-12-11T12:00:00.000Z",
  chapters: Array.from({ length: 12 }, (_, index) => ({
    number: index + 1,
    title: `合成第${index + 1}章`,
    body: index === 0 ? "只用于离线合成测试。" : "",
    saved_at: index === 0 ? "2026-12-11T11:00:00.000Z" : null,
  })),
};

function createWorkspaceHarness(initialStorage = {}, cryptoSource = { randomUUID: () => "synthetic-copy-id" }) {
  const storage = new Map(Object.entries(initialStorage));
  const downloads = [];
  const listeners = new Map();
  const hookSlots = [];
  let hookIndex = 0;
  let effects = [];
  let pendingEffects = [];
  let nextId = 0;
  let component;
  let tree;

  const localStorage = {
    getItem(key) { return storage.get(key) ?? null; },
    setItem(key, value) { storage.set(key, value); },
    removeItem(key) { storage.delete(key); },
  };
  const window = {
    localStorage,
    addEventListener(name, callback) { listeners.set(name, callback); },
    removeEventListener(name, callback) { if (listeners.get(name) === callback) listeners.delete(name); },
    setTimeout() { return ++nextId; },
  };

  function useState(initial) {
    const index = hookIndex++;
    if (!(index in hookSlots)) hookSlots[index] = typeof initial === "function" ? initial() : initial;
    return [hookSlots[index], (value) => { hookSlots[index] = typeof value === "function" ? value(hookSlots[index]) : value; }];
  }
  function useRef(initial) {
    const index = hookIndex++;
    if (!(index in hookSlots)) hookSlots[index] = { current: initial };
    return hookSlots[index];
  }
  function useEffect(create, dependencies) {
    const index = hookIndex++;
    const previous = effects[index];
    const changed = !previous || !dependencies || !previous.dependencies
      || dependencies.length !== previous.dependencies.length
      || dependencies.some((value, dependencyIndex) => !Object.is(value, previous.dependencies[dependencyIndex]));
    if (changed) pendingEffects.push({ index, create, dependencies, previous });
  }

  const jsx = (type, props) => typeof type === "function" ? type(props || {}) : ({ type, props: props || {} });
  const OfflineNotesPage = (props) => ({ type: "OfflineNotesPage", props: { ...props, simulatedUnsavedText: "编辑器尚未保存的合成正文。" } });
  const icons = { Download() {}, FileUp() {}, RefreshCw() {} };
  const imports = {
    react: { useEffect, useRef, useState },
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "lucide-react": icons,
    "./offline-note-editor": { default: OfflineNotesPage },
    "../../app/offline-notes": { offlineNoteCharacterCount: notes.offlineNoteCharacterCount },
    "../../app/offline-book": book,
    "../ui/primitives": { SectionCard: "SectionCard" },
  };
  function walk(node, callback) {
    if (Array.isArray(node)) return node.forEach((child) => walk(child, callback));
    if (!node || typeof node !== "object") return;
    callback(node);
    walk(node.props?.children, callback);
  }
  function text(node) {
    if (Array.isArray(node)) return node.map(text).join("");
    if (node && typeof node === "object") return text(node.props?.children);
    return typeof node === "string" || typeof node === "number" ? String(node) : "";
  }
  function find(node, predicate) {
    let found = null;
    walk(node, (candidate) => { if (!found && predicate(candidate)) found = candidate; });
    return found;
  }
  const anchors = [];
  const document = {
    createElement(tag) {
      assert.equal(tag, "a");
      const anchor = {
        click() { downloads.push({ filename: this.download, blob: this.blob }); },
        remove() {},
      };
      anchors.push(anchor);
      return anchor;
    },
    body: { appendChild(anchor) { anchor.blob = currentBlob; } },
  };
  let currentBlob;
  class TestBlob {
    constructor(parts, options) { this.parts = parts; this.type = options.type; currentBlob = this; }
    async text() { return this.parts.join(""); }
  }

  const compiled = compileModule(componentSource, componentPath, imports, {
    window,
    document,
    Blob: TestBlob,
    URL: {
      createObjectURL() { return "blob:synthetic"; },
      revokeObjectURL() {},
    },
    crypto: cryptoSource,
  });
  component = compiled.OfflineBookWorkspace;

  function render(props = { bookId: "local", chapterNumber: 1 }) {
    hookIndex = 0;
    pendingEffects = [];
    tree = component(props);
    for (const effect of pendingEffects) {
      effect.previous?.cleanup?.();
      effects[effect.index] = { dependencies: effect.dependencies, cleanup: effect.create() };
    }
    return tree;
  }

  const pageImports = {
    "../../components/chapters/offline-book-workspace": { OfflineBookWorkspace: component },
  };
  const route = compileModule(pageSource, pagePath, {
    ...pageImports,
    "react/jsx-runtime": { jsx, jsxs: jsx },
  }).default;
  return {
    anchors,
    downloads,
    listeners,
    localStorage,
    render,
    storage,
    tree: () => tree,
    find,
    collect(node, predicate) {
      const found = [];
      walk(node, (candidate) => { if (predicate(candidate)) found.push(candidate); });
      return found;
    },
    text,
    route,
    TestBlob,
    document,
    window,
    urls: {
      createObjectURL() { return "blob:synthetic"; },
      revokeObjectURL() {},
    },
    crypto: { randomUUID: () => "synthetic-copy-id" },
    cleanup() { for (const effect of effects) effect?.cleanup?.(); },
  };
}

test("local route validates book/chapter and is independent of project-shell and API modules", () => {
  const harness = createWorkspaceHarness();
  const routeElement = harness.route({ searchParams: { book: "local", chapter: "12" } });
  const routeEditor = harness.find(routeElement, (node) => node.type === "OfflineNotesPage");
  assert.equal(routeEditor.props.params.id, book.offlineBookChapterId("local", 12));
  assert.equal(routeEditor.props.params.chapterNumber, 12);
  const invalid = harness.route({ searchParams: { book: "../private", chapter: "13" } });
  assert.equal(invalid.type, "main");
  assert.equal(harness.find(invalid, (node) => node.props?.role === "alert") !== null, true);
  for (const searchParams of [
    { book: ["local", "other"], chapter: "1" },
    { book: "local", chapter: ["1", "2"] },
  ]) {
    const duplicateParameter = harness.route({ searchParams });
    assert.equal(duplicateParameter.type, "main", "duplicate query values must not alias a different book or chapter");
    assert.ok(harness.find(duplicateParameter, (node) => node.props?.role === "alert"));
  }
  assert.equal(harness.find(harness.tree(), (node) => node.type === "OfflineNotesPage"), null);
});

test("the workbench presents twelve stable chapter links and gives the reused editor its chapter-local key", () => {
  const harness = createWorkspaceHarness();
  const tree = harness.render({ bookId: "local", chapterNumber: 5 });
  const links = [];
  // Restrict to the labeled chapter nav rather than the restore/book navigation links.
  const chapterNav = harness.find(tree, (node) => node.type === "nav" && node.props["aria-label"] === "本机稿章节");
  assert.ok(chapterNav);
  links.push(...harness.collect(chapterNav, (node) => node.type === "a"));
  assert.equal(links.length, 12);
  assert.equal(links[4].props["aria-current"], "page");
  assert.match(links[0].props.href, /^\/offline-writing\?book=local&chapter=1$/);
  const editor = harness.find(tree, (node) => node.type === "OfflineNotesPage");
  assert.ok(editor);
  assert.equal(editor.props.params.id, book.offlineBookChapterId("local", 5));
  assert.equal(editor.props.params.chapterNumber, 5);
  assert.equal(editor.props.defaultTitle, "第5章");
  assert.equal(typeof editor.props.onSaved, "function", "the reused editor must notify the book summary after a save");
  harness.localStorage.setItem(notes.offlineNoteKey(localChapterId), notes.serializeOfflineNote({ title: "第5章", body: "刚才保存的合成章节正文。" }));
  editor.props.onSaved();
  const refreshed = harness.render({ bookId: "local", chapterNumber: 5 });
  const progress = harness.find(refreshed, (node) => node.type === "p" && node.props.role === "status");
  assert.match(harness.text(progress), /已保存正文 1 \/ 12 章/);
});

test("whole-book export uses the saved local snapshot and labels it as working prose", async () => {
  const existing = notes.serializeOfflineNote({ title: "保存过的合成第一章", body: "明确保存后的合成正文。" }, workingCopy.chapters[0].saved_at);
  const harness = createWorkspaceHarness({ [notes.offlineNoteKey(localChapterId)]: existing });
  const tree = harness.render();
  const exportButton = harness.find(tree, (node) => node.type === "button" && harness.text(node).includes("整书 JSON 备份"));
  assert.ok(exportButton);
  const backupSection = harness.find(tree, (node) => node.type === "SectionCard" && node.props.title === "整书备份与恢复");
  assert.match(backupSection.props.description, /只包含已保存稿/);
  exportButton.props.onClick();
  assert.equal(harness.downloads.length, 1);
  const exported = JSON.parse(await harness.downloads[0].blob.text());
  assert.equal(exported.chapters[0].body, "明确保存后的合成正文。");
  assert.notEqual(exported.chapters[0].body, "编辑器尚未保存的合成正文。");
  assert.equal(exported.chapters.length, 12);
  assert.equal(exported.schema_version, "offline-book.v1");
  assert.match(harness.downloads[0].filename, /^local-book-local-\d{17}\.json$/);
});

test("backup import writes a new copy and offers an explicit link without replacing the source book", async () => {
  const sourceKey = notes.offlineNoteKey(localChapterId);
  const sourceRaw = notes.serializeOfflineNote({ title: "原书合成稿", body: "保持不变。" }, workingCopy.chapters[0].saved_at);
  const harness = createWorkspaceHarness({ [sourceKey]: sourceRaw });
  const tree = harness.render();
  const input = harness.find(tree, (node) => node.type === "input" && node.props["aria-label"] === "恢复整书 JSON 备份");
  assert.ok(input);
  await input.props.onChange({
    currentTarget: {
      files: [{ name: "synthetic-book.json", size: 1024, async arrayBuffer() { return new TextEncoder().encode(JSON.stringify(workingCopy)).buffer; } }],
      value: "synthetic-book.json",
    },
  });
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
  assert.equal(harness.storage.get(sourceKey), sourceRaw);
  const restoredKey = notes.offlineNoteKey(book.offlineBookChapterId("restored-synthetic-copy-id", 1));
  const restored = notes.parseOfflineNote(harness.storage.get(restoredKey));
  assert.equal(restored.body, workingCopy.chapters[0].body);
  const updated = harness.render();
  const openCopy = harness.find(updated, (node) => node.type === "a" && harness.text(node).includes("打开恢复副本"));
  assert.ok(openCopy);
  assert.equal(openCopy.props.href, "/offline-writing?book=restored-synthetic-copy-id&chapter=1");
  assert.match(harness.text(updated), /原稿和当前编辑内容保留/);
  harness.cleanup();
});

test("backup import can open a restored copy when randomUUID is unavailable", async () => {
  const harness = createWorkspaceHarness({}, {
    getRandomValues(bytes) { bytes.set([1, 2, 3, 4]); return bytes; },
  });
  const tree = harness.render();
  const input = harness.find(tree, (node) => node.type === "input" && node.props["aria-label"] === "恢复整书 JSON 备份");
  assert.ok(input);
  input.props.onChange({
    currentTarget: {
      files: [{ name: "synthetic-book.json", size: 1024, async arrayBuffer() { return new TextEncoder().encode(JSON.stringify(workingCopy)).buffer; } }],
      value: "synthetic-book.json",
    },
  });
  for (let index = 0; index < 8; index += 1) await Promise.resolve();

  const updated = harness.render();
  const openCopy = harness.find(updated, (node) => node.type === "a" && harness.text(node).includes("打开恢复副本"));
  assert.ok(openCopy);
  const search = new URL(`https://local.test${openCopy.props.href}`).searchParams;
  const bookId = search.get("book");
  assert.match(bookId, /^restored-/);
  assert.equal(search.get("chapter"), "1");
  const reopened = harness.route({ searchParams: { book: bookId, chapter: "1" } });
  const reopenedEditor = harness.find(reopened, (node) => node.type === "OfflineNotesPage");
  assert.equal(reopenedEditor.props.params.id, book.offlineBookChapterId(bookId, 1));
  assert.equal(notes.parseOfflineNote(harness.localStorage.getItem(notes.offlineNoteKey(reopenedEditor.props.params.id))).body, workingCopy.chapters[0].body);
  harness.cleanup();
});
