const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

function loadTypeScript(filename, imports = {}) {
  const source = fs.readFileSync(path.join(__dirname, filename), "utf8");
  const exports = {};
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  vm.runInNewContext(compiled, {
    exports,
    require(name) {
      assert.ok(name in imports, `unexpected dependency ${name}`);
      return imports[name];
    },
    TextDecoder,
    TextEncoder,
    Date,
  });
  return exports;
}

const notes = loadTypeScript("offline-notes.ts");
const api = loadTypeScript("offline-book.ts", { "./offline-notes": notes });
const savedAt = "2026-12-11T12:34:56.789Z";
const plain = (value) => JSON.parse(JSON.stringify(value));

function memoryStorage(initial = {}, failWrite = () => false) {
  const values = new Map(Object.entries(initial));
  const writes = [];
  return {
    getItem(key) { return values.get(key) ?? null; },
    setItem(key, value) {
      writes.push({ key, value });
      if (failWrite(key, value, writes.length)) throw new Error("synthetic storage quota failure");
      values.set(key, value);
    },
    removeItem(key) { values.delete(key); },
    snapshot() { return Object.fromEntries(values); },
    writes,
  };
}

function backupFixture() {
  return {
    schema_version: "offline-book.v1",
    title: "合成十二章工作稿",
    exported_at: savedAt,
    chapters: Array.from({ length: 12 }, (_, index) => ({
      number: index + 1,
      title: `合成第${index + 1}章`,
      body: index === 0 ? "合成中文段落。\n\n下一段🌊e\u0301。" : index === 11 ? "合成结尾。" : "",
      saved_at: index === 0 || index === 11 ? savedAt : null,
    })),
  };
}

test("chapter keys isolate books and all twelve chapter slots", () => {
  const chapterIds = Array.from({ length: 12 }, (_, index) => api.offlineBookChapterId("local", index + 1));
  assert.equal(new Set(chapterIds).size, 12);
  assert.notEqual(api.offlineBookChapterId("local", 1), api.offlineBookChapterId("restored-copy", 1));
  assert.equal(api.offlineBookChapterId("local", 1), chapterIds[0]);
  for (const chapter of [0, -1, 13, 1.5, NaN, Infinity, "1", null]) {
    assert.throws(() => api.offlineBookChapterId("local", chapter), `invalid slot ${String(chapter)} must not alias a chapter`);
  }
  for (const id of ["", "../local", "local:chapter-2", "book/other", "书名", " local "]) {
    assert.throws(() => api.offlineBookChapterId(id, 1), `unsafe book id ${JSON.stringify(id)} must not be a storage namespace`);
  }
});

test("a new local book exposes twelve empty chapters without writing storage", () => {
  const storage = memoryStorage();
  const { chapters } = api.readOfflineBook(storage, "local");
  assert.equal(chapters.length, 12);
  assert.deepEqual(plain(chapters.map((chapter) => chapter.number)), Array.from({ length: 12 }, (_, index) => index + 1));
  for (const chapter of chapters) {
    assert.equal(chapter.body, "");
    assert.equal(chapter.saved_at, null);
  }
  assert.equal(storage.writes.length, 0, "opening an empty book must not manufacture saved manuscripts");
});

test("existing malformed chapter data blocks book export instead of silently turning into an empty chapter", () => {
  const key = notes.offlineNoteKey(api.offlineBookChapterId("local", 4));
  for (const raw of ["{", "[]", "{}", JSON.stringify({ schema_version: "offline-note.v1", title: "合成稿", body: 42, saved_at: savedAt })]) {
    const storage = memoryStorage({ [key]: raw });
    assert.throws(() => api.readOfflineBook(storage, "local"));
    assert.equal(storage.getItem(key), raw, "reading a damaged chapter must retain the original value");
    assert.equal(storage.writes.length, 0);
  }
});

test("a saved chapter survives whole-book backup and recovery into an independent copy", () => {
  const storage = memoryStorage();
  const first = { title: "合成第一章", body: "中文🌊正文。\n\n重复词、空行和e\u0301保留。" };
  const last = { title: "合成第十二章", body: "末章合成正文。" };
  const firstKey = notes.offlineNoteKey(api.offlineBookChapterId("local", 1));
  const lastKey = notes.offlineNoteKey(api.offlineBookChapterId("local", 12));
  storage.setItem(firstKey, notes.serializeOfflineNote(first, savedAt));
  storage.setItem(lastKey, notes.serializeOfflineNote(last, savedAt));
  const originals = storage.snapshot();
  const originalBook = api.readOfflineBook(storage, "local", "合成书稿");
  const backup = api.parseOfflineBook(api.serializeOfflineBook(originalBook));
  assert.equal(api.restoreOfflineBook(storage, backup, "restored-copy"), "restored-copy");
  const restoredBook = api.readOfflineBook(storage, "restored-copy");
  const { chapters: restored } = restoredBook;
  assert.equal(restoredBook.title, backup.title, "the restored book must keep its whole-book title, not fall back to the local default");
  assert.deepEqual(plain(restored), plain(originalBook.chapters));
  for (const [key, value] of Object.entries(originals)) assert.equal(storage.getItem(key), value, "recovery must preserve the source book byte for byte");
  assert.equal(restored[0].body, first.body);
  assert.equal(restored[11].body, last.body);
});

test("whole-book import rejects malformed or ambiguous chapter sets before any write", () => {
  const invalid = ["{", "null", "[]", "{}", "", JSON.stringify({ ...backupFixture(), schema_version: "offline-book.v2" })];
  for (const raw of invalid) assert.throws(() => api.parseOfflineBook(raw));
  for (const mutate of [
    (book) => { book.chapters.pop(); },
    (book) => { book.chapters.push({ ...book.chapters[0], number: 13 }); },
    (book) => { book.chapters[1].number = 1; },
    (book) => { book.chapters[0].number = 0; },
    (book) => { book.chapters[0].number = 1.5; },
    (book) => { book.chapters[0].title = null; },
    (book) => { book.chapters[0].body = 42; },
    (book) => { book.chapters[0].saved_at = "not-a-date"; },
    (book) => { book.chapters[0].saved_at = 0; },
    (book) => { book.title = "   "; },
    (book) => { book.exported_at = "not-a-date"; },
  ]) {
    const book = backupFixture();
    mutate(book);
    assert.throws(() => api.parseOfflineBook(JSON.stringify(book)));
  }
});

test("book backup normalizes chapter order while preserving Unicode, empty chapters and saved timestamps", () => {
  const book = backupFixture();
  book.chapters.reverse();
  const parsed = api.parseOfflineBook(JSON.stringify(book));
  assert.deepEqual(plain(parsed.chapters.map((chapter) => chapter.number)), Array.from({ length: 12 }, (_, index) => index + 1));
  assert.equal(parsed.chapters[0].body, backupFixture().chapters[0].body);
  assert.equal(parsed.chapters[0].saved_at, savedAt);
  assert.equal(parsed.chapters[1].body, "");
  assert.equal(parsed.chapters[1].saved_at, null);
  assert.deepEqual(plain(api.parseOfflineBook(api.serializeOfflineBook(parsed))), plain(parsed));
});

test("book TXT and Markdown exports preserve all chapter prose in order and label it as working prose", () => {
  const book = backupFixture();
  for (const [format, result] of [["txt", api.offlineBookText(book)], ["md", api.offlineBookMarkdown(book)]]) {
    assert.ok(result.includes(book.title), `${format} must include the book title`);
    assert.match(result, /本机工作稿/);
    let previousPosition = -1;
    for (const chapter of book.chapters) {
      const position = result.indexOf(chapter.title);
      assert.ok(position > previousPosition, `${format}: chapter ${chapter.number} must appear once in chapter order`);
      assert.ok(result.includes(chapter.body), `${format} must preserve chapter ${chapter.number} body`);
      previousPosition = position;
    }
  }
  assert.match(api.offlineBookMarkdown(book), /^# 合成十二章工作稿\n/);
});

test("oversized or non-string imports fail before parsing or restoration", () => {
  for (const value of [null, undefined, {}, [], 1]) assert.throws(() => api.parseOfflineBook(value));
  assert.throws(() => api.parseOfflineBook("a".repeat(api.offlineBookMaxBytes + 1)), /16 MiB/);
});

test("restoring into an occupied namespace refuses before changing any chapter", () => {
  const key = notes.offlineNoteKey(api.offlineBookChapterId("restored-copy", 12));
  const original = notes.serializeOfflineNote({ title: "不可覆盖", body: "此为合成既有稿。" }, savedAt);
  const storage = memoryStorage({ [key]: original });
  assert.throws(() => api.restoreOfflineBook(storage, api.parseOfflineBook(JSON.stringify(backupFixture())), "restored-copy"));
  assert.deepEqual(storage.snapshot(), { [key]: original });
  assert.equal(storage.writes.length, 0, "collision detection must finish before the first chapter is written");
});

test("restoring refuses an occupied book metadata key before writing any chapter", () => {
  const metadataKey = api.offlineBookMetadataKey("restored-copy");
  const existingMetadata = JSON.stringify({ schema_version: "offline-book-metadata.v1", title: "不可覆盖的合成副本" });
  const storage = memoryStorage({ [metadataKey]: existingMetadata });

  assert.throws(() => api.restoreOfflineBook(storage, api.parseOfflineBook(JSON.stringify(backupFixture())), "restored-copy"));
  assert.deepEqual(storage.snapshot(), { [metadataKey]: existingMetadata });
  assert.equal(storage.writes.length, 0, "metadata collision must be found before writing chapter data");
});

test("a failed metadata write rolls back the partial copy and preserves the source book", () => {
  const sourceKey = notes.offlineNoteKey(api.offlineBookChapterId("local", 1));
  const sourceRaw = notes.serializeOfflineNote({ title: "原书合成稿", body: "必须完整保留。" }, savedAt);
  const sourceStorage = memoryStorage({ [sourceKey]: sourceRaw });
  const sourceBook = api.parseOfflineBook(api.serializeOfflineBook(api.readOfflineBook(sourceStorage, "local", "原书标题")));
  const metadataKey = api.offlineBookMetadataKey("partial-copy");
  const storage = memoryStorage({ [sourceKey]: sourceRaw }, (key) => key === metadataKey);

  assert.throws(() => api.restoreOfflineBook(storage, sourceBook, "partial-copy"));
  assert.equal(storage.getItem(sourceKey), sourceRaw, "a failed copy must not alter the source chapter");
  assert.equal(storage.getItem(metadataKey), null, "failed metadata must not be left behind");
  for (let number = 1; number <= 12; number += 1) {
    assert.equal(storage.getItem(notes.offlineNoteKey(api.offlineBookChapterId("partial-copy", number))), null, `partial copy chapter ${number} must be removed`);
  }
  assert.deepEqual(storage.snapshot(), { [sourceKey]: sourceRaw });
});

test("storage failure during recovery leaves the original book untouched", () => {
  const key = notes.offlineNoteKey(api.offlineBookChapterId("local", 3));
  const original = notes.serializeOfflineNote({ title: "原本机合成稿", body: "不可丢失。" }, savedAt);
  const storage = memoryStorage({ [key]: original }, (_key, _value, count) => count === 3);
  assert.throws(() => api.restoreOfflineBook(storage, api.parseOfflineBook(JSON.stringify(backupFixture())), "failed-copy"));
  assert.equal(storage.getItem(key), original);
  assert.deepEqual(storage.snapshot(), { [key]: original }, "a failed new copy should be cleaned without modifying the source book");
  assert.ok(storage.writes.every((write) => write.key !== key));
});

test("storage read failures cannot be mistaken for an empty readable book", () => {
  assert.throws(() => api.readOfflineBook({ getItem() { throw new Error("synthetic denied storage"); } }, "local"));
});

test("a saved book title is trimmed and remains visible in reads and all whole-book exports", () => {
  const chapterKey = notes.offlineNoteKey(api.offlineBookChapterId("local", 1));
  const chapterRaw = notes.serializeOfflineNote({ title: "合成第一章", body: "书名保存不能改动章节。" }, savedAt);
  const storage = memoryStorage({ [chapterKey]: chapterRaw });
  assert.equal(api.readOfflineBookTitle(storage, "local"), "十二章本机写作稿");

  assert.equal(api.saveOfflineBookTitle(storage, "local", "  合成整书标题🌊  "), "合成整书标题🌊");
  assert.equal(JSON.parse(storage.getItem(api.offlineBookMetadataKey("local"))).title, "合成整书标题🌊");
  const savedBook = api.readOfflineBook(storage, "local");
  assert.equal(savedBook.title, "合成整书标题🌊");
  assert.equal(api.parseOfflineBook(api.serializeOfflineBook(savedBook)).title, "合成整书标题🌊");
  assert.ok(api.offlineBookText(savedBook).startsWith("合成整书标题🌊\n"));
  assert.ok(api.offlineBookMarkdown(savedBook).startsWith("# 合成整书标题🌊\n"));
  assert.equal(storage.getItem(chapterKey), chapterRaw);
});

test("invalid book titles never overwrite metadata or chapter contents", () => {
  const metadataKey = api.offlineBookMetadataKey("local");
  const metadataRaw = JSON.stringify({ schema_version: "offline-book-metadata.v1", title: "已保存的合成书名" });
  for (const invalidTitle of ["", " \t\n　", "字".repeat(121), "🌊".repeat(121)]) {
    const storage = memoryStorage({ [metadataKey]: metadataRaw });
    assert.throws(() => api.saveOfflineBookTitle(storage, "local", invalidTitle), /书名/);
    assert.deepEqual(storage.snapshot(), { [metadataKey]: metadataRaw });
    assert.equal(storage.writes.length, 0, "invalid input must be rejected before a metadata write");
  }
});

test("the book title limit counts 120 Unicode code points rather than UTF-16 code units", () => {
  const storage = memoryStorage();
  const title = "🌊".repeat(120);
  assert.equal(api.saveOfflineBookTitle(storage, "local", `  ${title}\n`), title);
  assert.equal(api.readOfflineBookTitle(storage, "local"), title);
});

test("corrupt metadata and storage failure preserve the prior book title byte for byte", () => {
  const metadataKey = api.offlineBookMetadataKey("local");
  for (const raw of ["{broken", "null", "[]", "{}", JSON.stringify({ schema_version: "offline-book-metadata.v1", title: "   " })]) {
    const storage = memoryStorage({ [metadataKey]: raw });
    assert.throws(() => api.saveOfflineBookTitle(storage, "local", "新合成书名"));
    assert.equal(storage.getItem(metadataKey), raw);
    assert.equal(storage.writes.length, 0, "corrupt data must be retained rather than replaced by a title save");
  }
  const prior = JSON.stringify({ schema_version: "offline-book-metadata.v1", title: "写入前书名" });
  const storage = memoryStorage({ [metadataKey]: prior }, () => true);
  assert.throws(() => api.saveOfflineBookTitle(storage, "local", "写入失败的书名"), (error) => {
    assert.match(error.message, /书名保存失败/);
    assert.doesNotMatch(error.message, /synthetic storage quota failure/);
    return true;
  });
  assert.equal(storage.getItem(metadataKey), prior);
});

test("a stale expected title refuses to overwrite metadata changed by another local editor", () => {
  const metadataKey = api.offlineBookMetadataKey("local");
  const external = JSON.stringify({ schema_version: "offline-book-metadata.v1", title: "另一个合成窗口的新书名" });
  const storage = memoryStorage({ [metadataKey]: external });
  assert.throws(() => api.saveOfflineBookTitle(storage, "local", "本页旧副本", "已过期的旧书名"), /书名|冲突/);
  assert.equal(storage.getItem(metadataKey), external);
  assert.equal(storage.writes.length, 0, "baseline mismatch must be detected before writing");
});
