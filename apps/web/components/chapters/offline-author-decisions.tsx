"use client";

import { useEffect, useRef, useState } from "react";
import { Download, FileUp, Save } from "lucide-react";
import { SectionCard } from "../ui/primitives";
import {
  authorDecisionBackupMaxBytes,
  authorDecisionIssueIds,
  authorDecisionJsonMaxBytes,
  authorDecisionReplacementMaxBytes,
  authorDecisionResolutions,
  createOfflineAuthorDecisionDraft,
  createOfflineAuthorDecisionWorkspaceZip,
  loadOfflineAuthorReview,
  loadOfflineAuthorReviewFromCueIndex,
  offlineAuthorDecisionReviewQuestion,
  loadOfflineAuthorDecisionDraft,
  loadOfflineAuthorDecisionReviewCueIndex,
  loadOfflineAuthorDecisionSourceHash,
  parseOfflineAuthorDecisionReviewIndex,
  parseOfflineAuthorDecisionBackup,
  parseOfflineAuthorDecisionWorkspaceZip,
  saveOfflineAuthorDecisionDraft,
  saveOfflineAuthorDecisionReviewCueIndex,
  serializeOfflineAuthorDecisionBackup,
  serializeOfflineAuthorDecisionSummary,
  validateOfflineAuthorDecisionDraft,
  type AuthorDecisionIssueId,
  type AuthorDecisionResolution,
  type OfflineAuthorDecisionDraft,
  type OfflineAuthorReviewResult,
} from "../../app/offline-author-decisions";

const issueLabels: Record<AuthorDecisionIssueId, string> = {
  "C-01": "连续性事项 C-01",
  "C-02": "连续性事项 C-02",
  "C-03": "连续性事项 C-03",
  "C-04": "连续性事项 C-04",
  "C-05": "连续性事项 C-05",
};

const resolutionLabels: Record<AuthorDecisionResolution, string> = {
  UNDECIDED: "未决定 · 待作者处理",
  DEFER: "暂缓处理",
  KEEP: "维持现稿",
  REPLACE_CHAPTER: "替换章节",
};

function decodeUtf8(bytes: Uint8Array) {
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

function downloadText(filename: string, text: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const anchor = document.createElement("a");
  anchor.href = url; anchor.download = filename; anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function downloadWorkspace(bytes: Uint8Array) {
  const owned = new Uint8Array(bytes.byteLength);
  owned.set(bytes);
  const blob = new Blob([owned.buffer], { type: "application/zip" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "author-decision-workspace.zip";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function downloadDraftBackup(json: string) {
  const bytes = new TextEncoder().encode(json);
  const owned = new Uint8Array(bytes.byteLength);
  owned.set(bytes);
  const blob = new Blob([owned.buffer], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "author-decision-draft.json";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function OfflineAuthorDecisions() {
  const [draft, setDraft] = useState<OfflineAuthorDecisionDraft | null>(null);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [sourceName, setSourceName] = useState("");
  const [review, setReview] = useState<OfflineAuthorReviewResult | null>(null);
  const [reviewError, setReviewError] = useState("");
  const [selectedReviewLocation, setSelectedReviewLocation] = useState<{ chapter: number; paragraph: number } | null>(null);
  const sourceInput = useRef<HTMLInputElement>(null);
  const decisionsInput = useRef<HTMLInputElement>(null);
  const indexInput = useRef<HTMLInputElement>(null);
  const workspaceInput = useRef<HTMLInputElement>(null);
  const reviewInput = useRef<HTMLInputElement>(null);
  const decisionSelects = useRef<Record<string, HTMLSelectElement | null>>({});
  const replacementChapterSelects = useRef<Record<string, HTMLSelectElement | null>>({});
  const replacementBodies = useRef<Record<string, HTMLTextAreaElement | null>>({});
  const sourceBytesRef = useRef<Uint8Array | null>(null);
  const mounted = useRef(true);
  const operationSequence = useRef(0);
  const editSequence = useRef(0);
  const draftRef = useRef<OfflineAuthorDecisionDraft | null>(null);
  const savedSequence = useRef(0);
  const dirtyRef = useRef(false);
  const operationLock = useRef<{ kind: "load" | "import" | "save" | "export" | "backup"; token: symbol } | null>(null);

  function acquireOperation(kind: "load" | "import" | "save" | "export" | "backup") {
    if (operationLock.current) return null;
    const operation = { kind, token: Symbol(kind) };
    operationLock.current = operation;
    setBusy(kind !== "save" && kind !== "backup");
    setSaving(kind === "save");
    return operation;
  }

  function ownsOperation(operation: { token: symbol }) {
    return mounted.current && operationLock.current?.token === operation.token;
  }

  function releaseOperation(operation: { token: symbol }) {
    if (operationLock.current?.token !== operation.token) return;
    operationLock.current = null;
    if (!mounted.current) return;
    setBusy(false);
    setSaving(false);
  }

  function focusNextUndecided() {
    const current = draftRef.current;
    if (!current) return;
    const next = current.decisions.find((item) => item.resolution === "UNDECIDED");
    if (!next) { setMessage("C-01 至 C-05 均已填写决定；如需修改，请直接选择对应条目。"); return; }
    decisionSelects.current[next.issue_id]?.focus();
    decisionSelects.current[next.issue_id]?.scrollIntoView({ behavior: "smooth", block: "center" });
    setMessage(`已定位到 ${next.issue_id}，请填写作者决定。`);
  }

  function setDirtyState(value: boolean) {
    dirtyRef.current = value;
    setDirty(value);
  }

  function applyDraft(next: OfflineAuthorDecisionDraft, isSaved: boolean) {
    draftRef.current = next;
    setDraft(next);
    editSequence.current += 1;
    savedSequence.current = isSaved ? editSequence.current : editSequence.current - 1;
    setDirtyState(!isSaved);
  }

  function updateDraft(update: (current: OfflineAuthorDecisionDraft) => OfflineAuthorDecisionDraft) {
    const current = draftRef.current;
    if (!current) return;
    let next: OfflineAuthorDecisionDraft;
    try { next = validateOfflineAuthorDecisionDraft({ ...update(current), updated_at: new Date().toISOString() }); }
    catch { setError("此次修改无效，请检查章节选择；此前填写内容已保留。"); return; }
    draftRef.current = next;
    editSequence.current += 1;
    setDraft(next);
    setDirtyState(true);
    setError("");
    setMessage("");
  }

  useEffect(() => {
    mounted.current = true;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (!dirtyRef.current) return;
      event.preventDefault();
      event.returnValue = "";
    };
    const guardNavigation = (event: MouseEvent) => {
      if (!dirtyRef.current || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      const anchor = target.closest<HTMLAnchorElement>("a[href]");
      if (!anchor || anchor.hasAttribute("download") || (anchor.target && anchor.target !== "_self")) return;
      const destination = new URL(anchor.href, window.location.href);
      if (destination.origin !== window.location.origin) return;
      if (!window.confirm("作者决定表有未保存修改。离开此页将丢弃这些修改，仍要离开吗？")) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };
    window.addEventListener("beforeunload", beforeUnload);
    document.addEventListener("click", guardNavigation, true);
    return () => {
      mounted.current = false;
      operationSequence.current += 1;
      operationLock.current = null;
      window.removeEventListener("beforeunload", beforeUnload);
      document.removeEventListener("click", guardNavigation, true);
    };
  }, []);

  async function loadPreparedFiles() {
    const source = sourceInput.current?.files?.[0];
    const decisionsFile = decisionsInput.current?.files?.[0];
    const indexFile = indexInput.current?.files?.[0];
    if (busy || saving || operationLock.current) return;
    if (!source) {
      setError("请选择来源 ZIP。首次载入还需 author-decisions.json 与 source-index.json；恢复已保存草稿时可只选来源 ZIP。");
      return;
    }
    if (dirtyRef.current && !window.confirm("载入新工作区将放弃当前未保存的作者决定输入。继续吗？")) return;
    const activity = acquireOperation("load");
    if (!activity) return;
    const operation = ++operationSequence.current;
    const startingEditSequence = editSequence.current;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      if (source.size > 49 * 1024 * 1024 || decisionsFile && decisionsFile.size > authorDecisionJsonMaxBytes || indexFile && indexFile.size > authorDecisionJsonMaxBytes) throw new Error("invalid input");
      if (Boolean(decisionsFile) !== Boolean(indexFile)) throw new Error("incomplete metadata");
      const sourceBuffer = await source.arrayBuffer();
      if (!ownsOperation(activity) || operation !== operationSequence.current) return;
      if (editSequence.current !== startingEditSequence) throw new Error("changed while reading");
      const sourceBytes = new Uint8Array(sourceBuffer);
      const sourceArchiveSha256 = await loadOfflineAuthorDecisionSourceHash(sourceBytes);
      if (!ownsOperation(activity) || operation !== operationSequence.current) return;
      if (editSequence.current !== startingEditSequence) throw new Error("changed while reading");
      let stored: OfflineAuthorDecisionDraft | null = null;
      let storageReadFailed = false;
      try { stored = await loadOfflineAuthorDecisionDraft(sourceArchiveSha256); }
      catch { storageReadFailed = true; }
      if (!ownsOperation(activity) || operation !== operationSequence.current) return;
      if (editSequence.current !== startingEditSequence) throw new Error("changed while reading");
      let freshDraft: OfflineAuthorDecisionDraft | null = null;
      if (decisionsFile && indexFile) {
        const [decisionsBuffer, indexBuffer] = await Promise.all([decisionsFile.arrayBuffer(), indexFile.arrayBuffer()]);
        if (!ownsOperation(activity) || operation !== operationSequence.current) return;
        if (editSequence.current !== startingEditSequence) throw new Error("changed while reading");
        freshDraft = createOfflineAuthorDecisionDraft(sourceArchiveSha256, decodeUtf8(new Uint8Array(decisionsBuffer)), decodeUtf8(new Uint8Array(indexBuffer)));
      } else if (!stored) {
        throw new Error("no saved workspace");
      }
      const selected = stored ?? freshDraft!;
      sourceBytesRef.current = new Uint8Array(sourceBytes);
      setReview(null);
      setReviewError("");
      setSelectedReviewLocation(null);
      applyDraft(selected, Boolean(stored));
      setSourceName(source.name);
      try {
        const cueIndex = await loadOfflineAuthorDecisionReviewCueIndex(sourceArchiveSha256);
        if (ownsOperation(activity) && operation === operationSequence.current && cueIndex) {
          const restoredReview = await loadOfflineAuthorReviewFromCueIndex(cueIndex, sourceBytes, selected);
          if (ownsOperation(activity) && operation === operationSequence.current) setReview(restoredReview);
        }
      } catch {
        if (ownsOperation(activity) && operation === operationSequence.current) setReviewError("本机回看索引读取失败；作者决定草稿未受影响，可重新导入索引。");
      }
      setMessage(stored
        ? "已按来源 ZIP 哈希恢复此前保存的本机决定草稿。浏览器只核对文件哈希、决定结构与索引格式；CLI apply 会重新核对索引与来源正文。"
        : storageReadFailed
          ? "来源绑定已载入，但 IndexedDB 读取失败。当前表单输入仍可编辑；保存将显示持久化错误，未显示为已保存。CLI apply 会重新核对来源索引。"
          : "来源绑定已载入。决定工作区尚未保存；请填写后保存。CLI apply 会重新核对索引与来源正文。");
    } catch {
      if (ownsOperation(activity) && operation === operationSequence.current) setError("载入失败：请检查来源 ZIP、CLI 生成的决定文件与章节索引是否匹配。首次载入需同时选择决定 JSON 和索引；仅恢复时可只选同一来源 ZIP。本机现有工作区未更改。");
    } finally {
      releaseOperation(activity);
      if (sourceInput.current) sourceInput.current.value = "";
      if (decisionsInput.current) decisionsInput.current.value = "";
      if (indexInput.current) indexInput.current.value = "";
    }
  }

  async function importWorkspace() {
    const file = workspaceInput.current?.files?.[0];
    const current = draftRef.current;
    const source = sourceInput.current?.files?.[0];
    if (busy || saving || operationLock.current) return;
    if (!file || (!current && !source)) {
      setError("请先载入原始来源 ZIP，再选择决定工作区 ZIP 或填写草稿 JSON。");
      return;
    }
    if (dirtyRef.current && !window.confirm("导入备份将替换当前未保存的输入。继续吗？")) return;
    const activity = acquireOperation("import");
    if (!activity) return;
    const operation = ++operationSequence.current;
    const startingEditSequence = editSequence.current;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      if (file.size > authorDecisionBackupMaxBytes) throw new Error("invalid input");
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (!ownsOperation(activity) || operation !== operationSequence.current) return;
      if (editSequence.current !== startingEditSequence) throw new Error("changed while reading");
      let sourceHash = current?.source_archive_sha256;
      let importedSourceBytes = sourceBytesRef.current;
      if (source) {
        if (source.size > 49 * 1024 * 1024) throw new Error("invalid source");
        importedSourceBytes = new Uint8Array(await source.arrayBuffer());
        sourceHash = await loadOfflineAuthorDecisionSourceHash(importedSourceBytes);
      }
      if (!ownsOperation(activity) || operation !== operationSequence.current) return;
      if (!sourceHash) throw new Error("missing source");
      const imported = /\.json$/i.test(file.name)
        ? parseOfflineAuthorDecisionBackup(decodeUtf8(bytes), sourceHash)
        : /\.zip$/i.test(file.name)
          ? parseOfflineAuthorDecisionWorkspaceZip(bytes, sourceHash)
          : (() => { throw new Error("unsupported file"); })();
      if (!ownsOperation(activity) || operation !== operationSequence.current) return;
      if (editSequence.current !== startingEditSequence) throw new Error("changed while reading");
      applyDraft(imported, false);
      if (source) {
        setSourceName(source.name);
        sourceBytesRef.current = importedSourceBytes;
        setReview(null);
        setReviewError("");
        setSelectedReviewLocation(null);
        try {
          const cueIndex = await loadOfflineAuthorDecisionReviewCueIndex(sourceHash!);
          if (ownsOperation(activity) && operation === operationSequence.current && cueIndex && importedSourceBytes) {
            const restoredReview = await loadOfflineAuthorReviewFromCueIndex(cueIndex, importedSourceBytes, imported);
            if (ownsOperation(activity) && operation === operationSequence.current) setReview(restoredReview);
          }
        } catch {
          if (ownsOperation(activity) && operation === operationSequence.current) setReviewError("本机回看索引读取失败；作者决定草稿未受影响，可重新导入索引。");
        }
      }
      setMessage(/\.json$/i.test(file.name)
        ? "填写草稿 JSON 已恢复到当前页面，请显式保存到本机后继续。该文件不是 CLI apply 输入；来源 ZIP 本身未被更改。"
        : "CLI 决定工作区 ZIP 已读入当前页面，请保存到本机后继续。来源 ZIP 本身未被导入或更改。");
    } catch {
      if (ownsOperation(activity) && operation === operationSequence.current) setError("导入失败：备份格式无效、文件损坏或与当前来源哈希不匹配。当前工作区未被替换。");
    } finally {
      releaseOperation(activity);
      if (workspaceInput.current) workspaceInput.current.value = "";
      if (sourceInput.current) sourceInput.current.value = "";
    }
  }

  async function importReviewIndex(file?: File) {
    const current = draftRef.current;
    const sourceBytes = sourceBytesRef.current;
    if (!file || !current || !sourceBytes || busy || saving || operationLock.current) return;
    const activity = acquireOperation("import");
    if (!activity) return;
    const operation = ++operationSequence.current;
    const startingEditSequence = editSequence.current;
    setReviewError("");
    setMessage("");
    try {
      if (file.size > authorDecisionJsonMaxBytes) throw new Error("invalid input");
      const json = decodeUtf8(new Uint8Array(await file.arrayBuffer()));
      if (!ownsOperation(activity) || operation !== operationSequence.current || editSequence.current !== startingEditSequence) return;
      const cues = parseOfflineAuthorDecisionReviewIndex(json, current.source_archive_sha256);
      const loaded = await loadOfflineAuthorReview(json, sourceBytes, current);
      if (!ownsOperation(activity) || operation !== operationSequence.current || editSequence.current !== startingEditSequence) return;
      await saveOfflineAuthorDecisionReviewCueIndex(cues);
      if (!ownsOperation(activity) || operation !== operationSequence.current || editSequence.current !== startingEditSequence) return;
      setReview(loaded);
      setSelectedReviewLocation(null);
      setReviewError("");
      setMessage("审读定位索引已载入并按来源哈希保存在本机；位置仅供人工回看，不代表证据或已核实。决定草稿没有更改。");
    } catch {
      if (ownsOperation(activity) && operation === operationSequence.current) setReviewError("审读定位索引无效或本机保存失败；请确认它绑定当前来源 ZIP 后重试。作者决定与备注已保留。");
    } finally {
      releaseOperation(activity);
      if (reviewInput.current) reviewInput.current.value = "";
    }
  }

  async function saveDraft() {
    const current = draftRef.current;
    if (!current || saving) return;
    const snapshot = validateOfflineAuthorDecisionDraft(current);
    const activity = acquireOperation("save");
    if (!activity) return;
    const operation = ++operationSequence.current;
    const startingEditSequence = editSequence.current;
    setError("");
    setMessage("");
    try {
      await saveOfflineAuthorDecisionDraft(snapshot);
      if (!ownsOperation(activity) || operation !== operationSequence.current) return;
      if (editSequence.current !== startingEditSequence) {
        setError("保存的是开始保存时的版本；当前仍有较新的未保存输入，请再保存一次。");
        setDirtyState(true);
        return;
      }
      savedSequence.current = startingEditSequence;
      setDirtyState(false);
      setMessage("已保存到本机浏览器，可用同一来源 ZIP 再次载入恢复。替换章不完整内容也可暂存；只有导出时才执行完整校验。");
    } catch {
      if (ownsOperation(activity) && operation === operationSequence.current) setError("本机保存失败；页面中的输入仍保留，请检查浏览器存储空间或权限后重试。未显示为已保存。");
    } finally {
      releaseOperation(activity);
    }
  }

  async function exportWorkspace() {
    const current = draftRef.current;
    if (!current || busy || saving) return;
    const activity = acquireOperation("export");
    if (!activity) return;
    const startingEditSequence = editSequence.current;
    setError("");
    setMessage("");
    try {
      const snapshot = validateOfflineAuthorDecisionDraft(current);
      // Export only the last confirmed IndexedDB snapshot: unsaved text must not
      // accidentally look like a portable, recoverable decision workspace.
      if (dirtyRef.current) throw new Error("unsaved");
      const incomplete = snapshot.decisions.find((item) => item.resolution === "REPLACE_CHAPTER"
        && (item.chapter_number === null || !(snapshot.replacements[item.issue_id] ?? "").trim()));
      if (incomplete) {
        const missingChapter = incomplete.chapter_number === null;
        setError(missingChapter
          ? `${incomplete.issue_id} 尚未选择替换章节。已保存的填写仍保留，请补选章节后重新导出。`
          : `${incomplete.issue_id} 的替换正文为空。已保存的填写仍保留，请补充完整正文后重新导出。`);
        if (missingChapter) replacementChapterSelects.current[incomplete.issue_id]?.focus();
        else replacementBodies.current[incomplete.issue_id]?.focus();
        return;
      }
      const zip = await createOfflineAuthorDecisionWorkspaceZip(snapshot);
      if (!ownsOperation(activity)) return;
      if (editSequence.current !== startingEditSequence || dirtyRef.current) throw new Error("changed");
      downloadWorkspace(zip);
      const replacementCount = snapshot.decisions.filter((item) => item.resolution === "REPLACE_CHAPTER").length;
      setMessage(`已导出 CLI 工作区 ZIP（${3 + replacementCount} 个文件）。解压后与原来源 ZIP 一起交给 apply_author_decisions.py；网页不会生成或覆盖正式正文。`);
    } catch {
      if (ownsOperation(activity)) setError(dirtyRef.current
        ? "请先保存当前作者决定，再导出工作区 ZIP。未保存的输入没有进入导出文件。"
        : "导出失败：请检查替换章节是否完整、有效且与来源章不同；当前输入与本机保存仍保留。");
    } finally {
      releaseOperation(activity);
    }
  }

  function exportDraftSummary() {
    const current = draftRef.current;
    if (!current) return;
    downloadText("author-decision-summary.md", serializeOfflineAuthorDecisionSummary(current), "text/markdown;charset=utf-8");
  }

  function exportDraftBackup() {
    const current = draftRef.current;
    if (!current || busy || saving || operationLock.current) return;
    const activity = acquireOperation("backup");
    if (!activity) return;
    try {
      const json = serializeOfflineAuthorDecisionBackup(current);
      if (!ownsOperation(activity)) return;
      downloadDraftBackup(json);
      setError("");
      setMessage("已下载当前填写草稿 JSON（含未保存输入）；可在载入相同来源 ZIP 后导入并继续。该备份不会应用决定或生成候选。");
    } catch {
      if (ownsOperation(activity)) setError("填写草稿 JSON 下载失败；当前页面输入未更改，请重试或使用其他本机位置保存。");
    } finally {
      releaseOperation(activity);
    }
  }

  const usedChapters = new Set((draft?.decisions ?? []).filter((item) => item.resolution === "REPLACE_CHAPTER" && item.chapter_number !== null).map((item) => item.chapter_number!));
  const undecidedCount = draft?.decisions.filter((item) => item.resolution === "UNDECIDED").length ?? 0;

  return <SectionCard title="离线作者决定工作区" description="只在当前浏览器记录 C-01 至 C-05 作者决定。先用 CLI prepare 准备决定 JSON 与章节索引；网页以来源 ZIP 的 SHA-256 绑定，不修改来源稿或正式正文。"><p role="status">{draft ? `剩余未决定：${draft.decisions.filter((item) => item.resolution === "UNDECIDED").length} 项` : "尚未载入来源工作区"}</p>
    <div className="stack" style={{ minWidth: 0, gap: 14 }}>
      <p className="muted">选择原始来源 ZIP，以及 prepare 生成的 author-decisions.json 与 source-index.json。首次载入须三项齐全；相同来源的本机草稿恢复可只选来源 ZIP。浏览器只核对来源 ZIP 字节哈希、决定结构和索引形状；来源 ZIP 正文与索引哈希是否一致由 CLI apply 再次验证。</p>
      <div className="form-grid">
        <label className="field full"><span>来源 ZIP（四文件或十一文件）</span><input ref={sourceInput} type="file" accept=".zip,application/zip" aria-label="选择来源 ZIP" disabled={busy || saving} /></label>
        <label className="field"><span>author-decisions.json</span><input ref={decisionsInput} type="file" accept=".json,application/json" aria-label="选择作者决定 JSON" disabled={busy || saving} /></label>
        <label className="field"><span>source-index.json</span><input ref={indexInput} type="file" accept=".json,application/json" aria-label="选择来源章节哈希索引" disabled={busy || saving} /></label>
      </div>
      <div className="row" style={{ flexWrap: "wrap" }}>
        <button type="button" className="secondary" onClick={() => void loadPreparedFiles()} disabled={busy || saving} aria-busy={busy}><FileUp size={15} />{busy ? "正在验证本机文件…" : "载入并恢复此来源工作区"}</button>
        {sourceName && <span className="muted" role="status" style={{ minWidth: 0, overflowWrap: "anywhere" }}>当前来源文件：{sourceName}</span>}
      </div>
      {draft && <div className="stack" style={{ gap: 6 }}>
        <label className="field"><span>C-01–C-05 原稿回看索引（可选）</span><input ref={reviewInput} type="file" accept=".json,application/json" aria-label="导入审读定位索引" disabled={busy || saving} onChange={(event) => void importReviewIndex(event.currentTarget.files?.[0])} /></label>
        <small className="muted">索引只按来源 ZIP SHA-256 匹配，并独立保存在本机；定位仅供人工回看，不代表证据或已核实。它不进入决定草稿 JSON 或 CLI ZIP。</small>
      </div>}
      <div className="row" style={{ flexWrap: "wrap" }}>
        <input ref={workspaceInput} type="file" accept=".zip,application/zip,.json,application/json" aria-label="导入决定工作区或填写草稿备份" hidden disabled={busy || saving} onChange={() => void importWorkspace()} />
        <button type="button" className="secondary" disabled={busy || saving} onClick={() => workspaceInput.current?.click()}><FileUp size={15} />导入已导出的决定工作区</button>
        <small className="muted">可导入 CLI 决定工作区 ZIP，或“下载填写草稿 JSON”的备份；恢复均须绑定相同来源 ZIP，导入后请显式保存。</small>
      </div>

      {draft && <>
        <div className="row" style={{ flexWrap: "wrap", alignItems: "start" }}>
          <span className="muted">来源 SHA-256：</span><code style={{ minWidth: 0, overflowWrap: "anywhere" }}>{draft.source_archive_sha256}</code>
          <span className="muted" role="status">{dirty ? "有未保存修改" : "本机草稿已保存"}</span>
        </div>
        <p className="muted">作者说明只保存在本机决定工作区，不会写入候选正文。程序不会判断证据是否真实或充分。UNDECIDED 明确表示待作者处理。</p>
        <div className="stack" role="status" aria-label="成书待办" style={{ gap: 6 }}>
          <p className="muted">{undecidedCount > 0 ? `待作者填写：还有 ${undecidedCount} 项未决定，程序不会代为决定。可先保存未完成的填写，稍后继续。` : "未决定项：0。已填写的决定仍需作者核对，不代表文学评估或质量批准。"}</p>
          <p className="muted">费用对账待办：在真实模型续写或正式审核前，须按既有流程完成费用对账并确认费用闸门允许，再通过平台正常流程执行。本离线页不读取费用账本、不核实实时余额，也不调用模型。</p>
        </div>
        {undecidedCount > 0 && <div className="row" style={{ flexWrap: "wrap" }}><button type="button" className="secondary" onClick={focusNextUndecided} disabled={busy || saving}>定位下一项未决定</button></div>}
        <div className="stack" style={{ gap: 12 }}>
          {draft.decisions.map((item) => {
            const unavailable = new Set(Array.from(usedChapters).filter((number) => number !== item.chapter_number));
            return <fieldset key={item.issue_id} className="stack" style={{ minWidth: 0, border: "1px solid var(--border)", borderRadius: 8, padding: 12, gap: 10 }}>
              <legend style={{ padding: "0 6px", fontWeight: 650 }}>{issueLabels[item.issue_id]}</legend>
              <label className="field"><span>作者决定</span><select ref={(node) => { decisionSelects.current[item.issue_id] = node; }} aria-label={`${item.issue_id} 作者决定`} value={item.resolution} onChange={(event) => {
                const resolution = event.target.value as AuthorDecisionResolution;
                updateDraft((current) => ({ ...current, decisions: current.decisions.map((row) => row.issue_id === item.issue_id ? {
                  ...row, resolution,
                  chapter_number: resolution === "REPLACE_CHAPTER" ? row.chapter_number : null,
                  expected_body_sha256: resolution === "REPLACE_CHAPTER" ? row.expected_body_sha256 : null,
                  replacement_file: resolution === "REPLACE_CHAPTER" ? row.replacement_file : null,
                } : row) }));
              }}>{authorDecisionResolutions.map((resolution) => <option key={resolution} value={resolution}>{resolutionLabels[resolution]}</option>)}</select></label>
              {item.resolution === "REPLACE_CHAPTER" && <>
                <label className="field"><span>要替换的章节</span><select ref={(node) => { replacementChapterSelects.current[item.issue_id] = node; }} aria-label={`${item.issue_id} 替换章节`} aria-describedby={error.startsWith(`${item.issue_id} 尚未选择替换章节`) ? "offline-author-decision-error" : undefined} value={item.chapter_number ?? ""} onChange={(event) => {
                  const raw = event.target.value;
                  const chapterNumber = raw ? Number(raw) : null;
                  updateDraft((current) => ({ ...current, decisions: current.decisions.map((row) => row.issue_id === item.issue_id ? {
                    ...row, chapter_number: chapterNumber, expected_body_sha256: chapterNumber ? current.source_index[chapterNumber - 1]?.body_sha256 ?? null : null, replacement_file: null,
                  } : row) }));
                }}><option value="">选择章节</option>{Array.from({ length: 12 }, (_, index) => index + 1).map((number) => <option key={number} value={number} disabled={number === 3 || unavailable.has(number)}>{number === 3 ? "第3章（冻结）" : `第${number}章`}</option>)}</select><small className="muted">第 3 章冻结；每个章节最多被一项决定替换。</small></label>
                <label className="field"><span>完整替换章稿（UTF-8）</span><textarea ref={(node) => { replacementBodies.current[item.issue_id] = node; }} aria-label={`${item.issue_id} 替换章节正文`} aria-describedby={error.startsWith(`${item.issue_id} 的替换正文为空`) ? "offline-author-decision-error" : undefined} rows={8} value={draft.replacements[item.issue_id] ?? ""} onChange={(event) => {
                  const body = event.target.value;
                  updateDraft((current) => ({ ...current, replacements: { ...current.replacements, [item.issue_id]: body } }));
                }} /><small className="muted">草稿可不完整并先保存；导出时须非空、UTF-8、不超过 {(authorDecisionReplacementMaxBytes / (1024 * 1024)).toFixed(0)} MiB，且哈希必须不同于来源章。</small></label>
              </>}
              <label className="field"><span>作者判断、证据来源或备注</span><textarea aria-label={`${item.issue_id} 作者说明`} rows={3} value={item.author_note} onChange={(event) => {
                const authorNote = event.target.value;
                updateDraft((current) => ({ ...current, decisions: current.decisions.map((row) => row.issue_id === item.issue_id ? { ...row, author_note: authorNote } : row) }));
              }} /></label>
              {review?.issues[item.issue_id]?.length ? <div className="stack" style={{ gap: 6 }}>
                <small className="muted">原稿回看位置（仅供人工回看，不代表证据或已核实）</small>
                <details><summary>查看 {review.issues[item.issue_id].length} 个回看位置</summary><div className="row" style={{ flexWrap: "wrap", marginTop: 8 }}>{review.issues[item.issue_id].map((location) => <button key={`${location.chapter}:${location.paragraph}`} type="button" className="secondary" aria-label={`${item.issue_id} 第${location.chapter}章第${location.paragraph}段`} onClick={() => setSelectedReviewLocation(location)}>第{location.chapter}章第{location.paragraph}段</button>)}</div></details>
              </div> : null}
              {draft && <small className="muted">{review?.questions[item.issue_id] ?? offlineAuthorDecisionReviewQuestion(draft.source_archive_sha256, item.issue_id)}</small>}
            </fieldset>;
          })}
        </div>
        {review && selectedReviewLocation && <section className="stack" aria-label="原稿回看段落" style={{ minWidth: 0, border: "1px solid var(--border)", borderRadius: 8, padding: 12 }}>
          <strong>第{selectedReviewLocation.chapter}章第{selectedReviewLocation.paragraph}段</strong>
          <p className="muted">仅在当前页面内存显示；关闭或切换来源后清除。此位置不构成证据或核实结果。</p>
          <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{review.paragraphs[selectedReviewLocation.chapter]?.[selectedReviewLocation.paragraph - 1] ?? "该位置在当前来源中不存在。"}</p>
        </section>}
        <div className="row" style={{ flexWrap: "wrap" }}>
          <button type="button" className="secondary" onClick={() => void saveDraft()} disabled={saving || busy} aria-busy={saving}><Save size={15} />{saving ? "正在保存本机草稿…" : "保存作者决定到本机"}</button>
          <button type="button" className="secondary" onClick={exportDraftSummary} disabled={busy || saving}><Download size={15} />下载作者决定摘要</button>
          <button type="button" className="secondary" onClick={exportDraftBackup} disabled={busy || saving} aria-busy={false}><Download size={15} />下载填写草稿 JSON</button>
          <button type="button" className="secondary" onClick={() => void exportWorkspace()} disabled={busy || saving || dirty} aria-busy={busy}><Download size={15} />导出 CLI 决定工作区 ZIP</button>
        </div>
        <p className="muted" role="status">文学评估：NOT_ASSESSED · 质量批准：NOT_GRANTED。决定表保存或 ZIP 导出不会应用决定；候选只由作者在本机显式运行 apply_author_decisions.py 生成。</p>
      </>}
      {error && <p id="offline-author-decision-error" className="field-error" role="alert">{error}</p>}
      {reviewError && <p className="field-error" role="alert">{reviewError}</p>}
      {message && <p className="success-state" role="status">{message}</p>}
    </div>
  </SectionCard>;
}
