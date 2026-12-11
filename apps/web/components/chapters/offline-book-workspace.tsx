"use client";

import { useEffect, useRef, useState } from "react";
import { Download, FileUp, RefreshCw } from "lucide-react";
import OfflineNotesPage from "./offline-note-editor";
import { offlineNoteCharacterCount } from "../../app/offline-notes";
import { offlineBookChapterId, offlineBookMarkdown, offlineBookText, parseOfflineBook, readOfflineBook, restoreOfflineBook, serializeOfflineBook } from "../../app/offline-book";
import { SectionCard } from "../ui/primitives";

function createRestoredBookId() {
  try {
    if (typeof crypto.randomUUID === "function") return `restored-${crypto.randomUUID()}`;
    if (typeof crypto.getRandomValues === "function") return `restored-${crypto.getRandomValues(new Uint32Array(4)).join("-")}`;
  } catch {
    // The storage collision check below still prevents replacing another local copy.
  }
  return `restored-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}

export function OfflineBookWorkspace({ bookId, chapterNumber }: { bookId: string; chapterNumber: number }) {
  const [summary, setSummary] = useState<{ written: number; characters: number } | null>(null);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [restoredBookId, setRestoredBookId] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const importInput = useRef<HTMLInputElement>(null);
  const importInFlight = useRef(false);
  const mounted = useRef(true);
  const chapterId = offlineBookChapterId(bookId, chapterNumber);
  const href = (number: number, id = bookId) => `/offline-writing?book=${encodeURIComponent(id)}&chapter=${number}`;

  function refreshSummary() {
    try {
      const book = readOfflineBook(window.localStorage, bookId);
      setSummary({ written: book.chapters.filter((chapter) => chapter.body.trim()).length, characters: book.chapters.reduce((total, chapter) => total + offlineNoteCharacterCount(chapter.body), 0) });
      setError("");
    } catch {
      setSummary(null);
      setError("无法完整读取本机稿。请先在对应章节恢复存储或下载原始备份；整书导出未执行。");
    }
  }

  useEffect(() => {
    mounted.current = true;
    refreshSummary();
    const refresh = () => refreshSummary();
    window.addEventListener("storage", refresh);
    return () => { mounted.current = false; window.removeEventListener("storage", refresh); };
  }, [bookId]);

  function downloadBook(format: "json" | "md" | "txt") {
    try {
      const book = readOfflineBook(window.localStorage, bookId);
      const content = format === "json" ? serializeOfflineBook(book) : format === "md" ? offlineBookMarkdown(book) : offlineBookText(book);
      const blob = new Blob([content], { type: format === "json" ? "application/json;charset=utf-8" : format === "md" ? "text/markdown;charset=utf-8" : "text/plain;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `local-book-${bookId}-${new Date().toISOString().replace(/\D/g, "")}.${format}`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      refreshSummary();
      setMessage("已导出十二章本机保存稿；未保存的编辑内容未包含在文件中。");
    } catch {
      setError("整书导出失败，已有内容未更改。请检查本机存储，并先保存当前章节再重试。");
      setMessage("");
    }
  }

  async function importBook(file: File, input: HTMLInputElement) {
    if (importInFlight.current) return;
    importInFlight.current = true;
    setImporting(true);
    setError("");
    setMessage("");
    try {
      if (!file.name.toLowerCase().endsWith(".json") || file.size > 16 * 1024 * 1024) throw new Error("invalid backup");
      const raw = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
      if (!mounted.current) return;
      const book = parseOfflineBook(raw);
      const newBookId = createRestoredBookId();
      restoreOfflineBook(window.localStorage, book, newBookId);
      setRestoredBookId(newBookId);
      setMessage("十二章备份已恢复为独立本机副本。原稿和当前编辑内容保留；点击下方链接打开副本。");
    } catch {
      if (mounted.current) { setError("恢复失败：请选择有效的十二章 JSON 备份并确认本机存储可用。原稿未被替换。"); setMessage(""); }
    } finally {
      importInFlight.current = false;
      if (mounted.current) { input.value = ""; setImporting(false); }
    }
  }

  return <div className="home-shell stack" style={{ maxWidth: 1120, minWidth: 0 }}>
    <header className="page-header"><div><a href="/">返回项目库</a><h1>本机十二章写作工作台</h1><p>从选章、写作、保存到整书备份；内容保留在此浏览器，不发送给 AI 或项目服务器。</p></div></header>
    <SectionCard title={`第 ${chapterNumber} 章 · 本机工作稿`} description="在下方编辑本章；自动保存或按 Ctrl/⌘+S 后再切章。刷新页面会恢复此章保存稿。">
      <nav aria-label="本机稿章节" className="row" style={{ flexWrap: "wrap" }}>
        {Array.from({ length: 12 }, (_, index) => index + 1).map((number) => <a key={number} className={`button${number === chapterNumber ? "" : " secondary"}`} style={{ minWidth: 64 }} href={href(number)} aria-current={number === chapterNumber ? "page" : undefined}>第{number}章</a>)}
      </nav>
      <div className="row" style={{ flexWrap: "wrap", marginTop: 16 }}>
        <p className="muted" role="status">{summary ? `已保存正文 ${summary.written} / 12 章 · 共 ${summary.characters.toLocaleString("zh-CN")} 字符` : "正在读取本机稿进度…"}</p>
        <button className="secondary" type="button" onClick={refreshSummary}><RefreshCw size={15} />刷新保存进度</button>
      </div>
      <p className="muted">这里只表示已有本机正文，不代表审校通过或正式章节。当前副本：<span style={{ overflowWrap: "anywhere" }}>{bookId}</span>。请收藏当前地址以便继续。</p>
    </SectionCard>
    <section aria-label={`第${chapterNumber}章编辑器`}>
      <OfflineNotesPage params={{ id: chapterId, chapterNumber }} defaultTitle={`第${chapterNumber}章`} onSaved={refreshSummary} />
    </section>
    <SectionCard title="整书备份与恢复" description="先用上方“立即保存到本机”保存当前章节，再导出整书。整书文件只包含已保存稿，空章会明确标记。">
      <div className="row" style={{ flexWrap: "wrap" }}>
        <button type="button" className="secondary" onClick={() => downloadBook("json")}><Download size={15} />整书 JSON 备份</button>
        <button type="button" className="secondary" onClick={() => downloadBook("md")}><Download size={15} />整书 Markdown</button>
        <button type="button" className="secondary" onClick={() => downloadBook("txt")}><Download size={15} />整书 TXT</button>
        <input ref={importInput} type="file" accept=".json,application/json" aria-label="恢复整书 JSON 备份" hidden disabled={importing} onChange={(event) => { const input = event.currentTarget; const file = input.files?.[0]; if (file) void importBook(file, input); }} />
        <button type="button" className="secondary" onClick={() => importInput.current?.click()} disabled={importing} aria-busy={importing}><FileUp size={15} />{importing ? "正在恢复副本…" : "从 JSON 恢复独立副本"}</button>
      </div>
      {error && <p className="field-error" role="alert">{error}</p>}
      {message && <p className="success-state" role="status">{message}</p>}
      {restoredBookId && <a className="button" href={href(1, restoredBookId)}>打开恢复副本</a>}
      <p className="muted">浏览器清理数据或更换设备会失去本机稿；下载 JSON 后可恢复全部十二章。它与项目正式正文各自独立。</p>
    </SectionCard>
  </div>;
}
