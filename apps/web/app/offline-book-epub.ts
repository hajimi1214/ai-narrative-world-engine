import { offlineBookDeliveryFilename, createStoredZip } from "./offline-book-delivery";
import { offlineBookChapterCount, serializeOfflineBook, type OfflineBookBackup } from "./offline-book";

type StoredZipFile = { name: string; content: string };

const xhtmlStyle = "body{font-family:serif;line-height:1.7;margin:5%;} .prose{white-space:pre-wrap;}";

function escapeXml(value: string) {
  for (const character of value) {
    const codePoint = character.codePointAt(0)!;
    if (codePoint !== 0x9 && codePoint !== 0xa && codePoint !== 0xd
      && !(codePoint >= 0x20 && codePoint <= 0xd7ff)
      && !(codePoint >= 0xe000 && codePoint <= 0xfffd)
      && !(codePoint >= 0x10000 && codePoint <= 0x10ffff)) {
      throw new Error("书稿含有 XML 1.0 不支持的字符，无法生成 EPUB。");
    }
  }
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\"/g, "&quot;")
    .replace(/'/g, "&apos;")
    .replace(/\r/g, "&#13;");
}

function xhtml(title: string, content: string) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="zh-CN" lang="zh-CN">
<head><title>${title}</title><meta charset="utf-8"/><style>${xhtmlStyle}</style></head>
<body>${content}</body>
</html>`;
}

function chapterPath(number: number) {
  return `EPUB/chapter-${String(number).padStart(2, "0")}.xhtml`;
}

export function buildOfflineBookEpub(book: OfflineBookBackup, identifier: string): Uint8Array<ArrayBuffer> {
  if (typeof identifier !== "string" || identifier.trim().length === 0) {
    throw new Error("EPUB 标识符不能为空。");
  }
  const validatedBook = JSON.parse(serializeOfflineBook(book)) as OfflineBookBackup;
  const escapedIdentifier = escapeXml(identifier);
  const escapedBookTitle = escapeXml(validatedBook.title);
  const chapters = validatedBook.chapters.map((chapter) => ({
    ...chapter,
    escapedTitle: escapeXml(chapter.title),
    escapedBody: escapeXml(chapter.body),
  }));
  const modified = new Date(validatedBook.exported_at).toISOString().replace(/\.\d{3}Z$/, "Z");
  const missingChapters = chapters.filter((chapter) => !chapter.body.trim()).map((chapter) => chapter.number);
  const missingLabel = missingChapters.length ? missingChapters.map((number) => `第${number}章`).join("、") : "无";
  const files: StoredZipFile[] = [
    { name: "mimetype", content: "application/epub+zip" },
    {
      name: "META-INF/container.xml",
      content: `<?xml version="1.0" encoding="UTF-8"?>
<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="EPUB/package.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
    },
    {
      name: "EPUB/package.opf",
      content: `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book-id" xml:lang="zh-CN">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="book-id">${escapedIdentifier}</dc:identifier><dc:title>${escapedBookTitle}</dc:title><dc:language>zh-CN</dc:language><meta property="dcterms:modified">${modified}</meta></metadata>
<manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="title" href="title.xhtml" media-type="application/xhtml+xml"/>${chapters.map((chapter) => `<item id="chapter-${String(chapter.number).padStart(2, "0")}" href="chapter-${String(chapter.number).padStart(2, "0")}.xhtml" media-type="application/xhtml+xml"/>`).join("")}</manifest>
<spine><itemref idref="title"/>${chapters.map((chapter) => `<itemref idref="chapter-${String(chapter.number).padStart(2, "0")}"/>`).join("")}</spine>
</package>`,
    },
    {
      name: "EPUB/nav.xhtml",
      content: xhtml("目录", `<nav xmlns:epub="http://www.idpf.org/2007/ops" epub:type="toc"><h1>目录</h1><ol><li><a href="title.xhtml">${escapedBookTitle}</a></li>${chapters.map((chapter) => `<li><a href="chapter-${String(chapter.number).padStart(2, "0")}.xhtml">${chapter.escapedTitle || `第${chapter.number}章`}</a></li>`).join("")}</ol></nav>`),
    },
    {
      name: "EPUB/title.xhtml",
      content: xhtml(escapedBookTitle, `<main><h1>${escapedBookTitle}</h1><p>本文件为离线修订候选，不代表正式成稿。</p><p>文学质量状态：NOT_ASSESSED</p><p>质量批准：NOT_GRANTED</p><p>未保存正文的章节：${missingLabel}</p><p>本页仅标记保存与评估状态，不补写缺失正文，也不授予质量批准。</p></main>`),
    },
    ...chapters.map((chapter) => ({
      name: chapterPath(chapter.number),
      content: xhtml(chapter.escapedTitle || `第${chapter.number}章`, `<main><h1>${chapter.escapedTitle || `第${chapter.number}章`}</h1><div class="prose">${chapter.escapedBody}</div></main>`),
    })),
  ];

  if (chapters.length !== offlineBookChapterCount) throw new Error("本机书稿章节数量无效，无法生成 EPUB。");
  return createStoredZip(files);
}

export function offlineBookEpubFilename(title: string) {
  return offlineBookDeliveryFilename(title).replace(/-local-saved-manuscript-package\.zip$/, "-local-saved-manuscript.epub");
}
