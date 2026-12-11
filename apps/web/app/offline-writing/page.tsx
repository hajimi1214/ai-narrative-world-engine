import { OfflineBookWorkspace } from "../../components/chapters/offline-book-workspace";

export default function OfflineWritingPage({ searchParams }: { searchParams: { book?: string | string[]; chapter?: string | string[] } }) {
  const bookId = searchParams.book === undefined ? "local" : typeof searchParams.book === "string" ? searchParams.book : "";
  const chapterValue = searchParams.chapter === undefined ? "1" : typeof searchParams.chapter === "string" ? searchParams.chapter : "invalid";
  const chapterNumber = Number(chapterValue);
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(bookId) || !Number.isInteger(chapterNumber) || chapterNumber < 1 || chapterNumber > 12) {
    return <main className="home-shell stack"><h1>本机写作工作台</h1><p role="alert">这份本机稿的地址无效。已有本机数据未更改。</p><a className="button" href="/offline-writing">打开默认工作台</a></main>;
  }
  return <OfflineBookWorkspace key={`${bookId}:${chapterNumber}`} bookId={bookId} chapterNumber={chapterNumber} />;
}
