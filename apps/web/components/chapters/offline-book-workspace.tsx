"use client";

import { useEffect, useRef, useState } from "react";
import { Download, FileUp, RefreshCw, Save } from "lucide-react";
import OfflineNotesPage from "./offline-note-editor";
import { OfflineAuthorDecisions } from "./offline-author-decisions";
import { offlineNoteCharacterCount } from "../../app/offline-notes";
import { offlineBookChapterId, offlineBookMarkdown, offlineBookMaxBytes, offlineBookText, parseOfflineBook, readOfflineBook, readOfflineBookCandidateProvenance, readOfflineBookTitle, restoreOfflineBook, saveOfflineBookTitle, serializeOfflineBook, type OfflineBookCandidateProvenance } from "../../app/offline-book";
import { buildOfflineBookDelivery, createOfflineBookDeliveryZip, createOfflineCandidateProvenanceReceipt, offlineBookCandidateHandoffMaxBytes, offlineBookDeliveryFilename, offlineBookDeliveryMaxBytes, offlineCandidateProvenanceReceiptMaxBytes, parseOfflineBookDeliveryZip, parseOfflineCandidateHandoffZip, parseOfflineCandidateProvenanceReceipt, type OfflineCandidateHandoff } from "../../app/offline-book-delivery";
import { buildOfflineBookEpub, offlineBookEpubFilename } from "../../app/offline-book-epub";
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

function shortHash(value: string) {
  return `${value.slice(0, 8)}…${value.slice(-8)}`;
}

function companionFreshnessLabel(status: OfflineCandidateHandoff["companionFreshnessStatus"]) {
  return status === "NOT_REASSESSED"
    ? "来源配套资料尚未随候选重新核对"
    : "来源包没有随候选包含配套资料";
}

type CandidateProvenance = Pick<OfflineCandidateHandoff, "sourceArchiveSha256" | "candidateArchiveSha256" | "companionFreshnessStatus" | "candidateStatus">;

function storedCandidateProvenance(handoff: CandidateProvenance): OfflineBookCandidateProvenance {
  return {
    source_archive_sha256: handoff.sourceArchiveSha256,
    candidate_archive_sha256: handoff.candidateArchiveSha256,
    companion_freshness_status: handoff.companionFreshnessStatus,
    candidate_status: handoff.candidateStatus,
  };
}

function displayedCandidateProvenance(stored: OfflineBookCandidateProvenance): CandidateProvenance {
  return {
    sourceArchiveSha256: stored.source_archive_sha256,
    candidateArchiveSha256: stored.candidate_archive_sha256,
    companionFreshnessStatus: stored.companion_freshness_status,
    candidateStatus: stored.candidate_status,
  };
}

export function OfflineBookWorkspace({ bookId, chapterNumber }: { bookId: string; chapterNumber: number }) {
  const [summary, setSummary] = useState<{ written: number; characters: number } | null>(null);
  const [bookTitle, setBookTitle] = useState("");
  const [savedBookTitle, setSavedBookTitle] = useState<string | null>(null);
  const [titleError, setTitleError] = useState("");
  const [titleMessage, setTitleMessage] = useState("");
  const [titleConflict, setTitleConflict] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [restoredBookId, setRestoredBookId] = useState<string | null>(null);
  const [restoredBookIdOwner, setRestoredBookIdOwner] = useState<string | null>(null);
  const [handoffMetadata, setHandoffMetadata] = useState<CandidateProvenance | null>(null);
  const [handoffMetadataOwner, setHandoffMetadataOwner] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [receiptFile, setReceiptFile] = useState<File | null>(null);
  const [receiptBookId, setReceiptBookId] = useState<string | null>(null);
  const [receiptExporting, setReceiptExporting] = useState(false);
  const importInput = useRef<HTMLInputElement>(null);
  const receiptInput = useRef<HTMLInputElement>(null);
  const importRequest = useRef<object | null>(null);
  const receiptDownloadRequest = useRef<object | null>(null);
  const importGeneration = useRef(0);
  const activeBookId = useRef(bookId);
  activeBookId.current = bookId;
  const mounted = useRef(true);
  const savedBookTitleRef = useRef<string | null>(null);
  const workspaceRef = useRef<HTMLDivElement>(null);
  const chapterId = offlineBookChapterId(bookId, chapterNumber);
  const href = (number: number, id = bookId) => `/offline-writing?book=${encodeURIComponent(id)}&chapter=${number}`;

  function loadBookTitle() {
    try {
      const savedTitle = readOfflineBookTitle(window.localStorage, bookId);
      setBookTitle(savedTitle);
      setSavedBookTitle(savedTitle);
      savedBookTitleRef.current = savedTitle;
      setTitleError("");
      setTitleMessage("");
      setTitleConflict(false);
    } catch {
      setSavedBookTitle(null);
      savedBookTitleRef.current = null;
      setTitleMessage("");
      setTitleConflict(false);
      setTitleError("无法读取本机书名。原始数据已保留；请检查本机存储后重试。");
    }
  }

  function saveBookTitle() {
    const baseline = savedBookTitleRef.current;
    if (baseline === null || importing) return false;
    if (bookTitle.trim() === baseline) {
      setBookTitle(baseline);
      setTitleError("");
      return true;
    }
    try {
      const savedTitle = saveOfflineBookTitle(window.localStorage, bookId, bookTitle, baseline);
      setBookTitle(savedTitle);
      setSavedBookTitle(savedTitle);
      savedBookTitleRef.current = savedTitle;
      setTitleError("");
      setTitleMessage("书名已保存到本机；整书备份将使用此书名。");
      setTitleConflict(false);
      return true;
    } catch (reason) {
      setTitleMessage("");
      setTitleError(reason instanceof Error ? reason.message : "书名保存失败；当前输入与已有本机书名均已保留。");
      setTitleConflict(reason instanceof Error && reason.message.startsWith("书名已在其他标签页更改"));
      return false;
    }
  }

  function reloadBookTitle() {
    if (titleDirty && !window.confirm("重新读取将放弃当前未保存的书名。确定读取本机最新书名吗？")) return;
    loadBookTitle();
  }

  const titleDirty = savedBookTitle !== null && bookTitle !== savedBookTitle;

  useEffect(() => {
    if (!titleDirty) return;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    const guardLink = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      const link = target.closest<HTMLAnchorElement>("a[href]");
      if (!link || !workspaceRef.current?.contains(link) || link.hasAttribute("download") || (link.target && link.target !== "_self")) return;
      const destination = new URL(link.href, window.location.href);
      if (destination.origin !== window.location.origin) return;
      if (!saveBookTitle()) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };
    window.addEventListener("beforeunload", beforeUnload);
    document.addEventListener("click", guardLink, true);
    return () => {
      window.removeEventListener("beforeunload", beforeUnload);
      document.removeEventListener("click", guardLink, true);
    };
  }, [titleDirty, bookId, importing, bookTitle, savedBookTitle]);

  function updateSummary(book: ReturnType<typeof readOfflineBook>) {
    setSummary({ written: book.chapters.filter((chapter) => chapter.body.trim()).length, characters: book.chapters.reduce((total, chapter) => total + offlineNoteCharacterCount(chapter.body), 0) });
    setError("");
  }

  function refreshSummary() {
    try {
      const book = readOfflineBook(window.localStorage, bookId);
      updateSummary(book);
    } catch {
      setSummary(null);
      setError("无法完整读取本机稿。请先在对应章节恢复存储或下载原始备份；整书导出未执行。");
    }
  }

  useEffect(() => {
    mounted.current = true;
    const generation = ++importGeneration.current;
    importRequest.current = null;
    receiptDownloadRequest.current = null;
    setImporting(false);
    setReceiptExporting(false);
    setReceiptFile(null);
    if (receiptInput.current) receiptInput.current.value = "";
    setRestoredBookId(null);
    setRestoredBookIdOwner(null);
    try {
      const provenance = readOfflineBookCandidateProvenance(window.localStorage, bookId);
      setHandoffMetadata(provenance ? displayedCandidateProvenance(provenance) : null);
      setHandoffMetadataOwner(provenance ? bookId : null);
      setReceiptBookId(provenance ? bookId : null);
    } catch {
      setHandoffMetadata(null);
      setHandoffMetadataOwner(null);
      setReceiptBookId(null);
    }
    loadBookTitle();
    refreshSummary();
    const refresh = () => refreshSummary();
    window.addEventListener("storage", refresh);
    return () => {
      mounted.current = false;
      if (importGeneration.current === generation) importGeneration.current += 1;
      importRequest.current = null;
      receiptDownloadRequest.current = null;
      window.removeEventListener("storage", refresh);
    };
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
      updateSummary(book);
      setMessage("已导出十二章本机保存稿；未保存的编辑内容未包含在文件中。");
    } catch {
      setError("整书导出失败，已有内容未更改。请检查本机存储，并先保存当前章节再重试。");
      setMessage("");
    }
  }

  function downloadDeliveryPackage() {
    try {
      const book = readOfflineBook(window.localStorage, bookId);
      const delivery = buildOfflineBookDelivery(book);
      const zip = createOfflineBookDeliveryZip(delivery.files);
      const blob = new Blob([zip], { type: "application/zip" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = offlineBookDeliveryFilename(book.title);
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      updateSummary(book);
      setMessage(delivery.deliveryCheck.status === "INCOMPLETE"
        ? `已下载本机保存稿 ZIP；结构检查发现缺少第 ${delivery.deliveryCheck.missing_chapters.join("、")} 章，未保存的编辑内容未包含。`
        : "已下载本机保存稿 ZIP；结构检查已覆盖十二章，未保存的编辑内容未包含。此包不代表文学审校或正式质量批准。");
    } catch {
      setError("本机保存稿 ZIP 导出失败，已有内容未更改。请检查本机存储，并先保存当前章节再重试。");
      setMessage("");
    }
  }

  function downloadEpub() {
    try {
      const book = readOfflineBook(window.localStorage, bookId);
      const epub = buildOfflineBookEpub(book, `urn:nwe:offline-book:${bookId}`);
      const blob = new Blob([epub], { type: "application/epub+zip" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = offlineBookEpubFilename(book.title);
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setError("");
      setMessage("已下载本机保存稿 EPUB 阅读候选；仅包含已保存内容，尚未进行文学审校或质量批准。");
    } catch {
      setError("EPUB 阅读版导出失败；本机原稿未更改。请检查本机存储后重试。");
      setMessage("");
    }
  }

  async function downloadProvenanceReceipt() {
    if (importRequest.current || receiptDownloadRequest.current) return;
    const requestToken = {};
    const requestBookId = bookId;
    const requestGeneration = importGeneration.current;
    receiptDownloadRequest.current = requestToken;
    const isCurrentRequest = () => mounted.current
      && activeBookId.current === requestBookId
      && importGeneration.current === requestGeneration
      && receiptDownloadRequest.current === requestToken;
    setReceiptExporting(true);
    setError("");
    setMessage("");
    try {
      const storage = window.localStorage;
      const book = readOfflineBook(storage, requestBookId);
      const provenance = readOfflineBookCandidateProvenance(storage, requestBookId);
      if (!provenance) throw new Error("missing provenance");
      const receipt = await createOfflineCandidateProvenanceReceipt(book, provenance);
      if (!isCurrentRequest()) return;
      const latestBook = readOfflineBook(storage, requestBookId);
      const latestProvenance = readOfflineBookCandidateProvenance(storage, requestBookId);
      if (!latestProvenance) throw new Error("missing provenance");
      const latestReceipt = await createOfflineCandidateProvenanceReceipt(latestBook, latestProvenance);
      if (!isCurrentRequest()) return;
      // Hashing is asynchronous. Check one last synchronous read before the
      // click so a save during either digest cannot pair a new ZIP with this receipt.
      const finalBook = readOfflineBook(storage, requestBookId);
      const finalProvenance = readOfflineBookCandidateProvenance(storage, requestBookId);
      const savedSnapshot = (value: typeof book) => serializeOfflineBook({ ...value, exported_at: book.exported_at });
      if (JSON.stringify(receipt) !== JSON.stringify(latestReceipt)
        || savedSnapshot(latestBook) !== savedSnapshot(finalBook)
        || JSON.stringify(latestProvenance) !== JSON.stringify(finalProvenance)) throw new Error("snapshot changed");
      const blob = new Blob([JSON.stringify(receipt, null, 2)], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = "candidate-provenance-receipt.json";
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setMessage("来源追踪收据已下载，绑定下载时的已保存内容快照。后续修改并保存后，旧收据将失效；请重新下载与书稿配对的收据。");
    } catch {
      if (isCurrentRequest()) {
        setError("来源追踪收据下载失败或保存稿已变化；请检查本机存储，重新导出已保存书稿和配对收据。原稿与来源记录未更改。");
        setMessage("");
      }
    } finally {
      if (receiptDownloadRequest.current === requestToken) {
        const stillCurrent = isCurrentRequest();
        receiptDownloadRequest.current = null;
        if (stillCurrent) setReceiptExporting(false);
      }
    }
  }

  async function importBook(file: File, input: HTMLInputElement) {
    if (importRequest.current || receiptDownloadRequest.current) return;
    const requestToken = {};
    const requestBookId = bookId;
    const requestGeneration = importGeneration.current;
    const selectedReceipt = receiptFile;
    importRequest.current = requestToken;
    const isCurrentRequest = () => mounted.current
      && activeBookId.current === requestBookId
      && importGeneration.current === requestGeneration
      && importRequest.current === requestToken;
    setImporting(true);
    setError("");
    setMessage("");
    try {
      if (selectedReceipt && (!selectedReceipt.name.toLowerCase().endsWith(".json")
        || selectedReceipt.size > offlineCandidateProvenanceReceiptMaxBytes)) throw new Error("invalid receipt");
      const name = file.name.toLowerCase();
      const isZip = name.endsWith(".zip");
      if ((!isZip && !name.endsWith(".json")) || file.size > (isZip ? offlineBookCandidateHandoffMaxBytes : offlineBookMaxBytes)) throw new Error("invalid backup");
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (!isCurrentRequest()) return;
      let book: ReturnType<typeof parseOfflineBook>;
      let handoffMessage = "";
      let importedHandoffMetadata: CandidateProvenance | null = null;
      if (isZip) {
        try {
          const handoff = await parseOfflineCandidateHandoffZip(bytes);
          book = handoff.book;
          importedHandoffMetadata = {
            sourceArchiveSha256: handoff.sourceArchiveSha256,
            candidateArchiveSha256: handoff.candidateArchiveSha256,
            companionFreshnessStatus: handoff.companionFreshnessStatus,
            candidateStatus: handoff.candidateStatus,
          };
          handoffMessage = handoff.sourceCompanionFilesNotInCandidate.length
            ? `来源包中的配套资料未随候选更新，需人工复核：${handoff.sourceCompanionFilesNotInCandidate.join("、")}。文学评估仍为 NOT_ASSESSED，质量批准仍为 NOT_GRANTED。`
            : "此交接包没有附带来源配套资料。候选尚未经过文学审校或质量批准。";
        } catch {
          if (!isCurrentRequest()) return;
          book = parseOfflineBookDeliveryZip(bytes);
        }
      } else {
        book = parseOfflineBook(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      }
      if (!isCurrentRequest()) return;
      if (selectedReceipt) {
        const receiptJson = new TextDecoder("utf-8", { fatal: true }).decode(await selectedReceipt.arrayBuffer());
        if (!isCurrentRequest()) return;
        const receiptProvenance = await parseOfflineCandidateProvenanceReceipt(receiptJson, book);
        if (!isCurrentRequest()) return;
        if (importedHandoffMetadata
          && JSON.stringify(storedCandidateProvenance(importedHandoffMetadata)) !== JSON.stringify(receiptProvenance)) throw new Error("provenance mismatch");
        importedHandoffMetadata = displayedCandidateProvenance(receiptProvenance);
        if (!handoffMessage) handoffMessage = "已附加与保存内容快照匹配的本机来源追踪收据。这是可编辑记录，不是签名或来源认证。文学评估仍为 NOT_ASSESSED，质量批准仍为 NOT_GRANTED。";
      }
      const newBookId = createRestoredBookId();
      restoreOfflineBook(window.localStorage, book, newBookId, importedHandoffMetadata ? storedCandidateProvenance(importedHandoffMetadata) : undefined);
      setRestoredBookId(newBookId);
      setRestoredBookIdOwner(bookId);
      setHandoffMetadata(importedHandoffMetadata);
      setHandoffMetadataOwner(importedHandoffMetadata ? bookId : null);
      setMessage(handoffMessage
        ? `作者候选已恢复为独立本机副本。原稿和当前编辑内容保留。${handoffMessage}点击下方链接打开副本。`
        : "十二章备份已恢复为独立本机副本。原稿和当前编辑内容保留；点击下方链接打开副本。");
    } catch {
      if (isCurrentRequest()) { setError(selectedReceipt
        ? "恢复失败：来源追踪收据无效、与书稿快照或候选来源不匹配，或本机存储不可用。请重新选择配对文件；原稿和已有来源记录未更改。"
        : "恢复失败：请选择有效的整书 JSON 备份或本工作台导出的本机保存稿 ZIP，并确认本机存储可用。原稿未被替换。"); setMessage(""); }
    } finally {
      if (importRequest.current === requestToken) {
        const stillCurrent = isCurrentRequest();
        importRequest.current = null;
        if (stillCurrent) {
          input.value = "";
          setReceiptFile(null);
          if (receiptInput.current) receiptInput.current.value = "";
          setImporting(false);
        }
      }
    }
  }

  return <div ref={workspaceRef} className="home-shell stack" style={{ maxWidth: 1120, minWidth: 0 }}>
    <header className="page-header"><div><a href="/">返回项目库</a><h1>本机十二章写作工作台</h1><p>从选章、写作、保存到整书备份；内容保留在此浏览器，不发送给 AI 或项目服务器。</p></div></header>
    <SectionCard title={`第 ${chapterNumber} 章 · 本机工作稿`} description="在下方编辑本章；自动保存或按 Ctrl/⌘+S 后再切章。刷新页面会恢复此章保存稿。">
      <div className="stack" data-no-page-draft style={{ marginBottom: 16 }}>
        <label className="field">
          <span>整书书名</span>
          <input aria-label="整书书名" aria-describedby="offline-book-title-help" aria-invalid={Boolean(titleError)} value={bookTitle} onChange={(event) => { setBookTitle(event.target.value); setTitleError(""); setTitleMessage(""); }} onBlur={() => { if (bookTitle.trim() !== savedBookTitleRef.current) saveBookTitle(); }} disabled={savedBookTitle === null || importing} />
          <small id="offline-book-title-help" className="muted">最多 120 个字符。点击“保存书名”后生效；导出使用已保存书名。</small>
        </label>
        <div className="row">
          <button type="button" className="secondary" onClick={saveBookTitle} disabled={savedBookTitle === null || importing}><Save size={15} />保存书名</button>
          {savedBookTitle === null && <button type="button" className="secondary" onClick={loadBookTitle}><RefreshCw size={15} />重试读取书名</button>}
          {titleConflict && <button type="button" className="secondary" onClick={reloadBookTitle}><RefreshCw size={15} />重新读取本机最新书名</button>}
          {savedBookTitle !== null && bookTitle !== savedBookTitle && <span className="muted" role="status">书名有未保存修改</span>}
        </div>
        {titleError && <p className="field-error" role="alert">{titleError}</p>}
        {titleMessage && <p className="success-state" role="status">{titleMessage}</p>}
      </div>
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
        <button type="button" className="secondary" onClick={downloadDeliveryPackage}><Download size={15} />下载本机保存稿 ZIP</button>
        <button type="button" className="secondary" onClick={downloadEpub}><Download size={15} />下载 EPUB 阅读版</button>
        {receiptBookId === bookId && <button type="button" className="secondary" onClick={() => void downloadProvenanceReceipt()} disabled={importing || receiptExporting} aria-busy={receiptExporting}><Download size={15} />{receiptExporting ? "正在生成来源收据…" : "下载来源追踪收据"}</button>}
        <input ref={importInput} type="file" accept=".json,application/json,.zip,application/zip" aria-label="恢复整书 JSON 或本机保存稿 ZIP" hidden disabled={importing || receiptExporting} onChange={(event) => { const input = event.currentTarget; const file = input.files?.[0]; if (file) void importBook(file, input); }} />
        <button type="button" className="secondary" onClick={() => importInput.current?.click()} disabled={importing || receiptExporting} aria-busy={importing}><FileUp size={15} />{importing ? "正在恢复副本…" : "从 JSON / ZIP 恢复独立副本"}</button>
      </div>
      <label className="field" style={{ marginTop: 16, minWidth: 0 }}>
        <span>恢复来源追踪收据（可选）</span>
        <input ref={receiptInput} type="file" accept=".json,application/json" aria-label="恢复来源追踪收据（可选）" aria-describedby="offline-receipt-help" style={{ maxWidth: "100%", minWidth: 0 }} disabled={importing || receiptExporting} onChange={(event) => setReceiptFile(event.currentTarget.files?.[0] ?? null)} />
        <small id="offline-receipt-help" className="muted">先选择收据，再恢复配对的整书 JSON 或 ZIP。收据上限 16 KiB，仅在已保存内容快照匹配时附加来源；未选择收据时按原格式恢复。</small>
      </label>
      <p className="muted">来源追踪收据是本机可编辑的来源记录，不是数字签名、来源认证或质量批准。它不含正文；保存内容或书名变化后，请重新下载书稿和配对收据。未保存编辑不进入收据。</p>
      {error && <p className="field-error" role="alert">{error}</p>}
      {message && <p className="success-state" role="status">{message}</p>}
      {handoffMetadata && handoffMetadataOwner === bookId && <div className="muted" role="status" aria-label="候选交接来源信息">
        <strong>候选交接完整性与来源声明</strong>：状态为“{handoffMetadata.candidateStatus === "CANDIDATE_FOR_AUTHOR_REVIEW" ? "待作者审阅候选" : "候选状态未知"}”；包内声明的来源指纹 {shortHash(handoffMetadata.sourceArchiveSha256)}，导入时核验的候选指纹 {shortHash(handoffMetadata.candidateArchiveSha256)}；{companionFreshnessLabel(handoffMetadata.companionFreshnessStatus)}。未提供原始来源 ZIP，来源声明未经独立核验；这些指纹也不核验后续本机编辑。文学评估仍为 NOT_ASSESSED，质量批准仍为 NOT_GRANTED。
      </div>}
      {restoredBookId && restoredBookIdOwner === bookId && <a className="button" href={href(1, restoredBookId)}>打开恢复副本</a>}
      <p className="muted">浏览器清理数据或更换设备会失去本机稿；整书 JSON、本工作台保存稿 ZIP 或作者候选交接 ZIP 均可恢复为新副本，不覆盖原稿或项目正式正文。JSON 上限 16 MiB，交接 ZIP 上限 51 MiB。</p>
      <p className="muted">ZIP 仅支持本工作台保存稿 ZIP 或作者候选交接 ZIP。其他压缩包请先解压，再选择其中的整书 JSON 备份。</p>
    </SectionCard>
    <OfflineAuthorDecisions />
  </div>;
}
