"use client";

import { useEffect, useState } from "react";
import { OfflineBookWorkspace } from "../components/chapters/offline-book-workspace";

export function offlineWorkspaceSelection(search: string) {
  const query = new URLSearchParams(search);
  const book = query.getAll("book");
  const chapter = query.getAll("chapter");
  const bookId = book.length === 0 ? "local" : book.length === 1 ? book[0] : "";
  const chapterNumber = chapter.length === 0 ? 1 : chapter.length === 1 ? Number(chapter[0]) : NaN;
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(bookId) || !Number.isInteger(chapterNumber) || chapterNumber < 1 || chapterNumber > 12) return null;
  return { bookId, chapterNumber };
}

export default function OfflinePackageEntry() {
  const [selection, setSelection] = useState<ReturnType<typeof offlineWorkspaceSelection> | undefined>(undefined);
  useEffect(() => { setSelection(offlineWorkspaceSelection(window.location.search)); }, []);
  if (selection === undefined) return <main className="home-shell stack"><h1>本机写作工作台</h1><p role="status">正在读取本机工作台…</p></main>;
  if (selection === null) return <main className="home-shell stack"><h1>本机写作工作台</h1><p role="alert">这份本机稿的地址无效。已有本机数据未更改。</p><a className="button" href="/offline-writing">打开默认工作台</a></main>;
  return <OfflineBookWorkspace key={`${selection.bookId}:${selection.chapterNumber}`} {...selection} />;
}
