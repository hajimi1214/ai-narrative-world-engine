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
    TextEncoder,
    TextDecoder,
    Date,
    Uint8Array,
  });
  return exports;
}

const notes = loadTypeScript("offline-notes.ts");
const bookModule = loadTypeScript("offline-book.ts", { "./offline-notes": notes });
const delivery = loadTypeScript("offline-book-delivery.ts", {
  "./offline-book": bookModule,
  "./offline-notes": notes,
});
const epub = loadTypeScript("offline-book-epub.ts", {
  "./offline-book": bookModule,
  "./offline-book-delivery": delivery,
});
const timestamp = "2026-12-11T12:00:00.000Z";
const expectedEntries = [
  "mimetype",
  "META-INF/container.xml",
  "EPUB/package.opf",
  "EPUB/nav.xhtml",
  "EPUB/title.xhtml",
  ...Array.from({ length: 12 }, (_, index) => `EPUB/chapter-${String(index + 1).padStart(2, "0")}.xhtml`),
];

function backupFixture() {
  return {
    schema_version: "offline-book.v1",
    title: "合成 & <潮汐> 书名",
    exported_at: timestamp,
    chapters: Array.from({ length: 12 }, (_, index) => ({
      number: 12 - index,
      title: index === 11 ? "第一章 & <门>" : `合成第${12 - index}章`,
      body: index === 11 ? "第一行 & <回声>\n第二行\n" : index === 10 ? "" : "",
      saved_at: timestamp,
    })),
  };
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function readStoreZip(bytes) {
  const source = Buffer.from(bytes);
  const view = new DataView(source.buffer, source.byteOffset, source.byteLength);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const entries = [];
  let offset = 0;
  while (offset + 4 <= source.length && view.getUint32(offset, true) === 0x04034b50) {
    const flags = view.getUint16(offset + 6, true);
    const method = view.getUint16(offset + 8, true);
    const checksum = view.getUint32(offset + 14, true);
    const compressedSize = view.getUint32(offset + 18, true);
    const uncompressedSize = view.getUint32(offset + 22, true);
    const nameLength = view.getUint16(offset + 26, true);
    const extraLength = view.getUint16(offset + 28, true);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLength + extraLength;
    const name = decoder.decode(source.subarray(nameStart, nameStart + nameLength));
    const data = Buffer.from(source.subarray(dataStart, dataStart + compressedSize));
    assert.equal(flags & 0x0800, 0x0800, `${name} must use UTF-8`);
    assert.equal(method, 0, `${name} must be stored without compression`);
    assert.equal(compressedSize, uncompressedSize, `${name} stored size must match`);
    assert.equal(data.length, uncompressedSize, `${name} data must be complete`);
    assert.equal(checksum, crc32(data), `${name} CRC32 must match`);
    entries.push({ name, data, text: data.toString("utf8"), method, extraLength, offset, checksum });
    offset = dataStart + compressedSize;
  }

  const centralOffset = offset;
  const centralEntries = [];
  while (offset + 4 <= source.length && view.getUint32(offset, true) === 0x02014b50) {
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const localOffset = view.getUint32(offset + 42, true);
    const nameStart = offset + 46;
    const name = decoder.decode(source.subarray(nameStart, nameStart + nameLength));
    centralEntries.push({ name, localOffset });
    offset = nameStart + nameLength + extraLength + commentLength;
  }
  assert.equal(view.getUint32(offset, true), 0x06054b50, "ZIP must end with EOCD");
  assert.equal(view.getUint16(offset + 8, true), entries.length, "EOCD entry count must match");
  assert.equal(view.getUint16(offset + 10, true), centralEntries.length, "central-directory entry count must match");
  assert.equal(view.getUint32(offset + 12, true), offset - centralOffset, "central-directory size must match");
  assert.equal(view.getUint32(offset + 16, true), centralOffset, "central-directory offset must match");
  assert.equal(offset + 22, source.length, "EOCD must be the final record");
  assert.deepEqual(centralEntries.map((entry) => entry.name), entries.map((entry) => entry.name));
  for (const [index, entry] of centralEntries.entries()) {
    assert.equal(entry.localOffset, entries[index].offset, `${entry.name} central offset must match`);
  }
  return entries;
}

function makeEpub(book = backupFixture(), identifier = "urn:uuid:synthetic&<book>") {
  return readStoreZip(epub.buildOfflineBookEpub(book, identifier));
}

test("EPUB is a complete Store ZIP with the required first mimetype entry and safe internal paths", () => {
  const entries = makeEpub();
  assert.deepEqual(entries.map((entry) => entry.name), expectedEntries);
  assert.equal(entries[0].text, "application/epub+zip");
  assert.equal(entries[0].method, 0);
  assert.equal(entries[0].extraLength, 0, "mimetype must not have an extra field");
  assert.ok(entries.every((entry) => !entry.name.startsWith("/") && !entry.name.split("/").includes("..")));
});

test("container, package manifest, navigation, and spine agree on twelve numbered chapters", () => {
  const entries = makeEpub();
  const content = new Map(entries.map((entry) => [entry.name, entry.text]));
  assert.match(content.get("META-INF/container.xml"), /full-path="EPUB\/package\.opf"/);
  const opf = content.get("EPUB/package.opf");
  assert.match(opf, /unique-identifier="book-id"/);
  assert.match(opf, /<dc:language>zh-CN<\/dc:language>/);
  assert.match(opf, /<dc:identifier id="book-id">urn:uuid:synthetic&amp;&lt;book&gt;<\/dc:identifier>/);
  assert.match(opf, /<meta property="dcterms:modified">2026-12-11T12:00:00Z<\/meta>/);

  const nav = content.get("EPUB/nav.xhtml");
  const navHrefs = [...nav.matchAll(/href="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(navHrefs, ["title.xhtml", ...Array.from({ length: 12 }, (_, index) => `chapter-${String(index + 1).padStart(2, "0")}.xhtml`)]);
  assert.match(nav, /第一章 &amp; &lt;门&gt;/);

  const manifestHrefs = [...opf.matchAll(/<item\b[^>]*href="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(manifestHrefs, [
    "nav.xhtml",
    "title.xhtml",
    ...Array.from({ length: 12 }, (_, index) => `chapter-${String(index + 1).padStart(2, "0")}.xhtml`),
  ]);
  const spineRefs = [...opf.matchAll(/<itemref\b[^>]*idref="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(spineRefs, ["title", ...Array.from({ length: 12 }, (_, index) => `chapter-${String(index + 1).padStart(2, "0")}`)]);
});

test("book text is XML escaped, chapter order is normalized, and original line breaks are preserved", () => {
  const source = backupFixture();
  const original = JSON.stringify(source);
  const entries = makeEpub(source);
  const content = new Map(entries.map((entry) => [entry.name, entry.text]));
  const firstChapter = content.get("EPUB/chapter-01.xhtml");
  assert.match(firstChapter, /<title>第一章 &amp; &lt;门&gt;<\/title>/);
  assert.match(firstChapter, /第一行 &amp; &lt;回声&gt;\n第二行\n/);
  assert.match(firstChapter, /white-space:\s*pre-wrap/);
  assert.equal(content.get("EPUB/chapter-02.xhtml").includes("第一行"), false);
  assert.equal(JSON.stringify(source), original, "EPUB generation must not mutate the saved candidate");
});

test("title page labels the file as an unassessed candidate and reports missing chapters without adding prose", () => {
  const source = backupFixture();
  const original = JSON.stringify(source);
  const titlePage = makeEpub(source).find((entry) => entry.name === "EPUB/title.xhtml").text;
  assert.match(titlePage, /NOT_ASSESSED/);
  assert.match(titlePage, /NOT_GRANTED/);
  assert.match(titlePage, /缺少|缺章|空章|未保存/);
  assert.match(titlePage, /未获|未批准|质量批准/);
  assert.equal(JSON.stringify(source), original);
  assert.equal(source.chapters.find((chapter) => chapter.number === 2).body, "", "an empty chapter must remain empty");
});

test("invalid XML characters are rejected without copying the offending content into the error", () => {
  for (const [field, mutate] of [
    ["title", (source) => { source.title = "private-invalid-xml-\u0001"; }],
    ["chapter title", (source) => { source.chapters[0].title = "private-invalid-xml-\ud800"; }],
    ["chapter body", (source) => { source.chapters[0].body = "private-invalid-xml-\u0002"; }],
    ["identifier", (source) => { source.identifier = "private-invalid-xml-\u0003"; }],
  ]) {
    const source = backupFixture();
    mutate(source);
    const identifier = source.identifier ?? "urn:uuid:synthetic";
    assert.throws(
      () => epub.buildOfflineBookEpub(source, identifier),
      (error) => {
        assert.equal(typeof error?.message, "string", `${field} must fail with a sanitized Error`);
        assert.equal(error.message.includes("private-invalid-xml"), false, "error must not disclose text");
        return true;
      },
    );
  }
  assert.throws(() => epub.buildOfflineBookEpub(backupFixture(), ""));
  assert.throws(() => epub.buildOfflineBookEpub(backupFixture(), "   "));
});

test("EPUB download filename is a safe basename with an EPUB extension", () => {
  assert.equal(epub.offlineBookEpubFilename("Synthetic Book 12"), "Synthetic-Book-12-local-saved-manuscript.epub");
  for (const title of ["../潮汐/回声", "..\\/:*?\"<>|\n", ""]) {
    const filename = epub.offlineBookEpubFilename(title);
    assert.equal(path.basename(filename), filename);
    assert.match(filename, /^[a-zA-Z0-9_-]+-local-saved-manuscript\.epub$/);
  }
});
