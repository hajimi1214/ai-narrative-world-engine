"use client";

import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Download, FileUp, RefreshCw, Save } from "lucide-react";
import { offlineNoteCharacterCount, offlineNoteKey, offlineNoteMarkdown, offlineNoteText, parseOfflineNote, readOfflineNoteFile, serializeOfflineNote } from "../../app/offline-notes";
import { compareDraftLines } from "../../app/draft-diff";
import { PageHeader, SectionCard } from "../ui/primitives";

type LoadState = "loading" | "ready" | "corrupt" | "unavailable";
type OfflineNoteReplacementUndo = { projectId: string; generation: number; before: string; after: string };
type OfflineNoteSearchSelection = { projectId: string; generation: number; query: string; body: string; index: number; start: number; end: number };
type OfflineNoteRevisionBaseline = { projectId: string; generation: number; title: string; body: string };

let lastOfflineNoteExportTimestamp = "";
let offlineNoteExportSequence = 0;

function safeOfflineNoteProjectId(projectId: string) {
  return projectId.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "project";
}

function offlineNoteExportFilename(projectId: string, extension: "txt" | "json" | "md", now = new Date()) {
  const safeProjectId = safeOfflineNoteProjectId(projectId);
  const timestamp = now.toISOString().replace(/\D/g, "").slice(0, 17);
  offlineNoteExportSequence = timestamp === lastOfflineNoteExportTimestamp ? offlineNoteExportSequence + 1 : 0;
  lastOfflineNoteExportTimestamp = timestamp;
  return `offline-writing-note-${safeProjectId}-${timestamp}-${String(offlineNoteExportSequence).padStart(3, "0")}.${extension}`;
}

function offlineNoteMatches(body: string, query: string): { start: number; end: number }[] {
  if (!query) return [];
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
  return Array.from(body.matchAll(pattern), (match) => ({ start: match.index!, end: match.index! + match[0].length }));
}

export default function OfflineNotesPage({ params, defaultTitle = "写作便笺", onSaved }: { params: { id: string; chapterNumber?: number }; defaultTitle?: string; onSaved?: () => void }) {
  const [title, setTitle] = useState(defaultTitle);
  const [body, setBody] = useState("");
  const [savedAt, setSavedAt] = useState<string | null>(null);
  const [loadState, setLoadState] = useState<LoadState>("loading");
  const [loadedProjectId, setLoadedProjectId] = useState<string | null>(null);
  const [corruptRaw, setCorruptRaw] = useState<string | null>(null);
  const [replaceCorrupt, setReplaceCorrupt] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [conflictProjectId, setConflictProjectId] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchIndex, setSearchIndex] = useState(-1);
  const [replacementText, setReplacementText] = useState("");
  const [undoReplacement, setUndoReplacement] = useState<OfflineNoteReplacementUndo | null>(null);
  const [comparisonBaseline, setComparisonBaseline] = useState<OfflineNoteRevisionBaseline | null>(null);
  const [revisionDiffOpen, setRevisionDiffOpen] = useState(false);
  const bodyInput = useRef<HTMLTextAreaElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const importInput = useRef<HTMLInputElement>(null);
  const importRequestSequence = useRef(0);
  const autosaveTimer = useRef<number | null>(null);
  const autosaveSequence = useRef(0);
  const pendingAutosave = useRef<{ projectId: string; note: { title: string; body: string } } | null>(null);
  const selectedSearch = useRef<OfflineNoteSearchSelection | null>(null);
  const storageBaseline = useRef<{ projectId: string; raw: string | null } | null>(null);
  const externalConflictProject = useRef<string | null>(null);
  const currentProjectId = useRef(params.id);
  const projectGeneration = useRef(0);
  if (currentProjectId.current !== params.id) {
    currentProjectId.current = params.id;
    projectGeneration.current += 1;
    selectedSearch.current = null;
    autosaveSequence.current += 1;
    pendingAutosave.current = null;
    storageBaseline.current = null;
    externalConflictProject.current = null;
  }

  function clearPendingAutosave() {
    autosaveSequence.current += 1;
    if (autosaveTimer.current !== null) window.clearTimeout(autosaveTimer.current);
    autosaveTimer.current = null;
    pendingAutosave.current = null;
  }

  function scheduleAutosave(note: { title: string; body: string }) {
    clearPendingAutosave();
    const projectId = params.id;
    if (externalConflictProject.current === projectId) return;
    const requestId = autosaveSequence.current;
    pendingAutosave.current = { projectId, note };
    autosaveTimer.current = window.setTimeout(() => {
      if (requestId !== autosaveSequence.current || projectId !== currentProjectId.current) return;
      autosaveTimer.current = null;
      pendingAutosave.current = null;
      persist(note, false, projectId);
    }, 300);
  }

  function loadLocalNote(projectId: string) {
    if (projectId !== currentProjectId.current) return;
    setComparisonBaseline(null);
    setRevisionDiffOpen(false);
    setUndoReplacement(null);
    selectedSearch.current = null;
    clearPendingAutosave();
    setLoadedProjectId(null);
    setTitle(defaultTitle);
    setBody("");
    setSavedAt(null);
    setDirty(false);
    setCorruptRaw(null);
    setReplaceCorrupt(false);
    setMessage("");
    setError("");
    setConflictProjectId(null);
    storageBaseline.current = null;
    externalConflictProject.current = null;
    setImporting(false);
    setLoadState("loading");

    try {
      const raw = window.localStorage.getItem(offlineNoteKey(projectId));
      storageBaseline.current = { projectId, raw };
      const parsed = parseOfflineNote(raw);
      if (raw === null) {
        setLoadState("ready");
        setLoadedProjectId(projectId);
        return;
      }

      if (!parsed) {
        setCorruptRaw(raw);
        setError("本机便笺数据无法解析或字段无效；原始数据已保留。");
        setLoadState("corrupt");
        setLoadedProjectId(projectId);
        return;
      }

      setTitle(parsed.title);
      setBody(parsed.body);
      setSavedAt(parsed.saved_at);
      setLoadState("ready");
      setLoadedProjectId(projectId);
    } catch {
      setError("无法读取本机存储。请检查浏览器存储权限后重试。");
      setLoadState("unavailable");
      setLoadedProjectId(projectId);
    }
  }

  useEffect(() => {
    const projectId = params.id;
    setSearchQuery("");
    setReplacementText("");
    setUndoReplacement(null);
    selectedSearch.current = null;
    loadLocalNote(projectId);
    const handleStorageChange = (event: StorageEvent) => {
      if (projectId !== currentProjectId.current || storageBaseline.current?.projectId !== projectId) return;
      if (event.key !== null && event.key !== offlineNoteKey(projectId)) return;
      try {
        if (event.storageArea && event.storageArea !== window.localStorage) return;
      } catch {
        clearPendingAutosave();
        setDirty(true);
        setError("无法读取本机存储。请检查浏览器存储权限后重试。");
        return;
      }
      if (event.key === null || event.newValue !== storageBaseline.current.raw) markStorageConflict(projectId);
    };
    window.addEventListener("storage", handleStorageChange);
    return () => {
      importRequestSequence.current += 1;
      clearPendingAutosave();
      window.removeEventListener("storage", handleStorageChange);
    };
  }, [params.id]);

  useEffect(() => {
    setSearchIndex(-1);
    selectedSearch.current = null;
  }, [params.id, body, searchQuery]);

  useEffect(() => {
    if (!dirty) return;

    let currentLocation = window.location.href;
    let currentHistoryState = window.history.state;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    const guardHistoryNavigation = (event: PopStateEvent) => {
      if (window.confirm("本机便笺有未保存修改，确定离开并放弃吗？")) {
        currentLocation = window.location.href;
        currentHistoryState = window.history.state;
        return;
      }

      event.stopImmediatePropagation();
      window.history.pushState(currentHistoryState, "", currentLocation);
      currentLocation = window.location.href;
      currentHistoryState = window.history.state;
    };
    const guardInternalNavigation = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      const link = target.closest<HTMLAnchorElement>("a[href]");
      if (!link || link.hasAttribute("download") || (link.target && link.target !== "_self")) return;

      const destination = new URL(link.href, window.location.href);
      const currentPathAndSearch = `${window.location.pathname}${window.location.search}`;
      const destinationLocation = `${destination.pathname}${destination.search}`;
      if (destination.origin !== window.location.origin || destinationLocation === currentPathAndSearch) return;
      if (window.confirm("本机便笺有未保存修改，确定离开并放弃吗？")) return;

      event.preventDefault();
      event.stopImmediatePropagation();
    };

    window.addEventListener("beforeunload", beforeUnload);
    window.addEventListener("popstate", guardHistoryNavigation, true);
    document.addEventListener("click", guardInternalNavigation, true);
    return () => {
      window.removeEventListener("beforeunload", beforeUnload);
      window.removeEventListener("popstate", guardHistoryNavigation, true);
      document.removeEventListener("click", guardInternalNavigation, true);
    };
  }, [dirty]);

  const projectLoaded = loadedProjectId === params.id;
  const hasStorageConflict = projectLoaded && conflictProjectId === params.id;
  const fieldsDisabled = !projectLoaded || importing || loadState === "loading" || loadState === "unavailable" || (loadState === "corrupt" && !replaceCorrupt);
  const searchMatches = offlineNoteMatches(projectLoaded ? body : "", projectLoaded ? searchQuery : "");
  const revisionBaseline = projectLoaded && comparisonBaseline?.projectId === params.id
    && comparisonBaseline.generation === projectGeneration.current
    ? comparisonBaseline
    : null;

  function captureRevisionBaseline() {
    if (!projectLoaded || projectIdChanged() || fieldsDisabled) return;
    const note = pendingAutosave.current?.projectId === params.id ? pendingAutosave.current.note : { title, body };
    setComparisonBaseline({ projectId: params.id, generation: projectGeneration.current, ...note });
    setRevisionDiffOpen(false);
  }

  function latestBody() {
    const pending = pendingAutosave.current;
    return pending?.projectId === params.id ? pending.note.body : body;
  }

  function navigateSearch(direction: 1 | -1, options: { keepSearchFocus?: boolean } = {}) {
    if (fieldsDisabled || projectIdChanged() || searchMatches.length === 0 || !bodyInput.current) return;
    const index = searchIndex < 0
      ? (direction === 1 ? 0 : searchMatches.length - 1)
      : (searchIndex + direction + searchMatches.length) % searchMatches.length;
    const match = searchMatches[index];
    setSearchIndex(index);
    selectedSearch.current = {
      projectId: params.id,
      generation: projectGeneration.current,
      query: searchQuery,
      body,
      index,
      start: match.start,
      end: match.end,
    };
    bodyInput.current.focus();
    bodyInput.current.setSelectionRange(match.start, match.end);
    if (options.keepSearchFocus) searchInput.current?.focus({ preventScroll: true });
  }

  function replaceCurrentMatch() {
    if (!projectLoaded || projectIdChanged() || fieldsDisabled || hasStorageConflict || searchIndex < 0) return;
    const selection = selectedSearch.current;
    const selectedMatch = searchMatches[searchIndex];
    const sourceBody = latestBody();
    if (!selection || !selectedMatch
      || selection.projectId !== params.id
      || selection.generation !== projectGeneration.current
      || selection.query !== searchQuery
      || selection.body !== sourceBody
      || selection.index !== searchIndex
      || selection.start !== selectedMatch.start
      || selection.end !== selectedMatch.end) return;
    const currentMatch = offlineNoteMatches(sourceBody, searchQuery)[searchIndex];
    if (!currentMatch || currentMatch.start !== selectedMatch.start || currentMatch.end !== selectedMatch.end) return;

    const nextBody = `${sourceBody.slice(0, currentMatch.start)}${replacementText}${sourceBody.slice(currentMatch.end)}`;
    if (nextBody === sourceBody) return;
    editBody(nextBody);
    setSearchIndex(-1);
    setUndoReplacement({ projectId: params.id, generation: projectGeneration.current, before: sourceBody, after: nextBody });
  }

  function undoCurrentReplacement() {
    if (!undoAvailable || !projectLoaded || projectIdChanged() || fieldsDisabled || hasStorageConflict || importing) return;
    setUndoReplacement(null);
    setSearchIndex(-1);
    editBody(undoReplacement!.before);
  }

  const selectedMatch = searchIndex >= 0 ? searchMatches[searchIndex] : undefined;
  const currentSelection = selectedSearch.current;
  const canReplaceCurrentMatch = Boolean(!fieldsDisabled && !hasStorageConflict && selectedMatch && currentSelection
    && currentSelection.projectId === params.id
    && currentSelection.generation === projectGeneration.current
    && currentSelection.query === searchQuery
    && currentSelection.body === latestBody()
    && currentSelection.index === searchIndex
    && currentSelection.start === selectedMatch.start
    && currentSelection.end === selectedMatch.end);
  const undoAvailable = Boolean(undoReplacement
    && undoReplacement.projectId === params.id
    && undoReplacement.generation === projectGeneration.current
    && latestBody() === undoReplacement.after);

  function handleSearchKeyDown(event: ReactKeyboardEvent<HTMLInputElement>) {
    if (event.key !== "Enter" || event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey) return;
    if (fieldsDisabled || projectIdChanged() || searchMatches.length === 0 || !bodyInput.current) return;
    event.preventDefault();
    if (!event.repeat) navigateSearch(event.shiftKey ? -1 : 1, { keepSearchFocus: true });
  }

  function downloadText() {
    if (!projectLoaded || projectIdChanged()) return;
    const blob = new Blob([offlineNoteText({ title, body })], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = offlineNoteExportFilename(params.id, "txt");
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function downloadJson() {
    if (!projectLoaded || projectIdChanged()) return;
    const blob = new Blob([serializeOfflineNote({ title, body }, dirty ? undefined : (savedAt || undefined))], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = offlineNoteExportFilename(params.id, "json");
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function downloadMarkdown() {
    if (!projectLoaded || projectIdChanged()) return;
    const savedTimestamp = dirty ? undefined : (savedAt || undefined);
    const blob = new Blob([offlineNoteMarkdown({ title, body }, savedTimestamp)], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = offlineNoteExportFilename(params.id, "md");
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function downloadCorruptBackup() {
    if (!projectLoaded || projectIdChanged() || corruptRaw === null) return;
    const blob = new Blob([corruptRaw], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `offline-writing-note-${safeOfflineNoteProjectId(params.id)}-original-backup.json`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function startReplacement() {
    if (!projectLoaded || projectIdChanged() || externalConflictProject.current === params.id || loadState !== "corrupt" || replaceCorrupt) return;
    if (!window.confirm("本机便笺无法解析。请先下载原始备份；继续后，只有再次点击保存才会替换这条本机数据。")) return;
    setTitle(defaultTitle);
    setBody("");
    setSavedAt(null);
    setReplaceCorrupt(true);
    setDirty(true);
    setMessage("已开始空白便笺；损坏的原始数据仍保留在本机，点击保存后才会替换。");
    setError("");
  }

  function markStorageConflict(projectId: string) {
    if (projectId !== currentProjectId.current) return;
    clearPendingAutosave();
    externalConflictProject.current = projectId;
    setConflictProjectId(projectId);
    setDirty(true);
    setMessage("");
    setError("");
  }

  function reloadLocalNote() {
    if (!projectLoaded || projectIdChanged() || importing) return;
    if (dirty && !window.confirm("重新读取本机版本将放弃页面中的未保存修改。建议先下载备份；确定继续吗？")) return;
    loadLocalNote(params.id);
  }

  function persist(note: { title: string; body: string }, explicit: boolean, projectId = params.id) {
    if (projectId !== currentProjectId.current || loadedProjectId !== projectId) return false;
    const nextSavedAt = new Date().toISOString();
    try {
      const currentRaw = window.localStorage.getItem(offlineNoteKey(projectId));
      if (externalConflictProject.current === projectId || storageBaseline.current?.projectId !== projectId || currentRaw !== storageBaseline.current.raw) {
        markStorageConflict(projectId);
        return false;
      }
      const nextRaw = serializeOfflineNote(note, nextSavedAt);
      window.localStorage.setItem(offlineNoteKey(projectId), nextRaw);
      storageBaseline.current = { projectId, raw: nextRaw };
      setSavedAt(nextSavedAt);
      setLoadState("ready");
      setReplaceCorrupt(false);
      setDirty(false);
      setError("");
      if (explicit) setMessage("便笺已保存在此浏览器的本机存储中。");
      onSaved?.();
      return true;
    } catch {
      setDirty(true);
      setError("保存失败；当前编辑内容仍保留在页面中。");
      return false;
    }
  }

  async function importTextFile(file: File, input: HTMLInputElement) {
    const projectId = params.id;
    if (!projectLoaded || projectIdChanged() || externalConflictProject.current === projectId || (loadState !== "ready" && loadState !== "corrupt")) { input.value = ""; return; }
    const requestId = ++importRequestSequence.current;
    const isCurrentImport = () => requestId === importRequestSequence.current && projectId === currentProjectId.current;
    setImporting(true);
    try {
      const imported = await readOfflineNoteFile(file);
      if (!isCurrentImport() || loadedProjectId !== projectId || externalConflictProject.current === projectId) return;
      const replacingCorrupt = loadState === "corrupt";
      if (replacingCorrupt) {
        if (!window.confirm("本机便笺数据已损坏。请先下载原始备份；继续将用导入的有效便笺替换损坏数据。取消不会更改本机数据。要继续吗？")) return;
      } else if (savedAt !== null || title !== defaultTitle || body.length > 0) {
        if (!window.confirm("导入将替换当前本机便笺；取消不会改变现有内容。要继续吗？")) return;
      }
      if (!isCurrentImport() || loadedProjectId !== projectId) return;
      clearPendingAutosave();
      selectedSearch.current = null;
      setUndoReplacement(null);
      setTitle(imported.title);
      setBody(imported.body);
      setDirty(true);
      setMessage("");
      setError("");
      if (replacingCorrupt) setReplaceCorrupt(true);
      if (persist(imported, false)) {
        setCorruptRaw(null);
        setError("");
        setMessage(`${file.name.toLowerCase().endsWith(".json") ? "JSON 备份" : "TXT"} 已导入并保存在此浏览器的本机存储中。`);
      }
    } catch (reason) {
      if (isCurrentImport() && loadedProjectId === projectId) {
        setMessage("");
        setError(reason instanceof Error ? reason.message : "便笺文件导入失败；现有便笺未更改。");
      }
    } finally {
      if (isCurrentImport()) {
        input.value = "";
        setImporting(false);
      }
    }
  }

  function editTitle(value: string) {
    if (!projectLoaded || projectIdChanged() || fieldsDisabled) return;
    const currentNote = pendingAutosave.current?.projectId === params.id ? pendingAutosave.current.note : { title, body };
    const nextNote = { ...currentNote, title: value };
    setTitle(value);
    setDirty(true);
    setMessage("");
    if (loadState === "ready") scheduleAutosave(nextNote);
  }

  function editBody(value: string) {
    if (!projectLoaded || projectIdChanged() || fieldsDisabled) return;
    selectedSearch.current = null;
    const currentNote = pendingAutosave.current?.projectId === params.id ? pendingAutosave.current.note : { title, body };
    const nextNote = { ...currentNote, body: value };
    setBody(value);
    setDirty(true);
    setMessage("");
    setUndoReplacement(null);
    if (loadState === "ready") scheduleAutosave(nextNote);
  }

  function save() {
    if (!projectLoaded || projectIdChanged() || loadState === "loading" || loadState === "unavailable" || (loadState === "corrupt" && !replaceCorrupt)) return;
    const note = pendingAutosave.current?.projectId === params.id ? pendingAutosave.current.note : { title, body };
    clearPendingAutosave();
    persist(note, true);
  }

  const saveShortcut = useRef({ save, fieldsDisabled });
  saveShortcut.current = { save, fieldsDisabled };
  useEffect(() => {
    const handleSaveShortcut = (event: KeyboardEvent) => {
      if (!event.defaultPrevented && !event.altKey && !event.shiftKey && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f" && !saveShortcut.current.fieldsDisabled) {
        event.preventDefault();
        searchInput.current?.focus();
        return;
      }
      if (event.defaultPrevented || event.altKey || event.shiftKey
        || !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "s") return;

      event.preventDefault();
      if (event.repeat || saveShortcut.current.fieldsDisabled) return;
      saveShortcut.current.save();
    };
    window.addEventListener("keydown", handleSaveShortcut);
    return () => window.removeEventListener("keydown", handleSaveShortcut);
  }, [params.id]);

  function projectIdChanged() { return params.id !== currentProjectId.current; }

  return <main className="stack">
    <PageHeader
      title={params.chapterNumber ? `第 ${params.chapterNumber} 章编辑器` : "离线写作笺"}
      description={params.chapterNumber ? "撰写本章本机工作稿；内容只保存在此浏览器。" : "记录暂存的创作想法；内容只保存在此浏览器，不进入章节正文或服务器规划。"}
      action={<div className="row"><button className="secondary" type="button" onClick={downloadText} disabled={fieldsDisabled}><Download size={15} />下载 TXT</button><button className="secondary" type="button" onClick={downloadMarkdown} disabled={fieldsDisabled}><Download size={15} />下载 Markdown</button><button className="secondary" type="button" onClick={downloadJson} disabled={fieldsDisabled}><Download size={15} />下载 JSON 备份</button></div>}
    />
    <SectionCard title={params.chapterNumber ? "本章本机工作稿" : "本机便笺"} description="保存只写入此浏览器的本机存储，不会发送到服务器。">
      {projectLoaded && message && <p className="success-state" role="status">{message}</p>}
      {projectLoaded && error && <p className="field-error" role="alert">{error}</p>}
      {hasStorageConflict && <div className="preview-warning" role="alert">
        <p>其他标签页已更改此项目的本机便笺。自动保存已停止，当前编辑内容已保留；请先下载备份，或重新读取本机版本。</p>
        <button className="secondary" type="button" onClick={reloadLocalNote} disabled={importing}><RefreshCw size={15} />重新读取本机版本</button>
      </div>}
      {projectLoaded && loadState === "unavailable" && <button className="secondary" type="button" onClick={() => loadLocalNote(params.id)}><RefreshCw size={15} />重试读取</button>}
      {!projectLoaded || loadState === "loading" ? <p className="muted" role="status">正在读取此浏览器中的便笺…</p> : null}
      {projectLoaded && loadState === "corrupt" && corruptRaw !== null && <div className="preview-warning" role="group" aria-label="损坏便笺恢复">
        <p>{replaceCorrupt ? "原始本机数据仍未修改。保存当前已导入的有效便笺后，才会替换这条数据。" : "原始本机数据未修改。建议先下载备份；只有开始空白便笺并再次点击保存后，才会替换这条数据。"}</p>
        <div className="row">
          <button className="secondary" type="button" onClick={downloadCorruptBackup}><Download size={15} />下载原始备份</button>
          {!replaceCorrupt && <button className="secondary" type="button" onClick={startReplacement} disabled={hasStorageConflict}>开始空白便笺</button>}
        </div>
      </div>}
      <div data-no-page-draft>
        <div className="form-grid">
          <label className="field full">
            <span>{params.chapterNumber ? "章节标题" : "便笺标题"}</span>
            <input aria-label={params.chapterNumber ? "章节标题" : "便笺标题"} value={projectLoaded ? title : defaultTitle} onChange={(event) => editTitle(event.target.value)} disabled={fieldsDisabled} maxLength={120} />
          </label>
          <label className="field full">
            <span>正文查找</span>
            <input ref={searchInput} type="search" aria-label="正文查找" aria-controls="offline-note-body" aria-describedby="offline-note-search-help" aria-keyshortcuts="Control+F Meta+F Enter Shift+Enter" title="快捷键：Ctrl+F / ⌘F" value={projectLoaded ? searchQuery : ""} onChange={(event) => setSearchQuery(event.target.value)} onKeyDown={handleSearchKeyDown} disabled={fieldsDisabled} placeholder="输入要定位的词句，英文不区分大小写" />
            <small id="offline-note-search-help">按 Enter 查下一处，Shift+Enter 查上一处。</small>
          </label>
          <div className="field full">
            <div className="row">
              <button type="button" className="secondary" onClick={() => navigateSearch(-1)} disabled={fieldsDisabled || searchMatches.length === 0} aria-controls="offline-note-body">上一处</button>
              <button type="button" className="secondary" onClick={() => navigateSearch(1)} disabled={fieldsDisabled || searchMatches.length === 0} aria-controls="offline-note-body">下一处</button>
              <span className="muted" role="status" aria-live="polite">{!projectLoaded || !searchQuery ? "仅在当前便笺正文中查找" : searchMatches.length === 0 ? "没有匹配内容" : searchIndex < 0 ? `共 ${searchMatches.length} 处匹配` : `第 ${searchIndex + 1} / ${searchMatches.length} 处`}</span>
            </div>
            <div className="row">
              <label className="field"><span>替换为</span><input aria-label="替换为" value={replacementText} onChange={(event) => setReplacementText(event.target.value)} disabled={fieldsDisabled || hasStorageConflict} /></label>
              <button type="button" className="secondary" onClick={replaceCurrentMatch} disabled={!canReplaceCurrentMatch}>替换当前一处</button>
              {undoReplacement && <button type="button" className="secondary" onClick={undoCurrentReplacement} disabled={!undoAvailable || fieldsDisabled || hasStorageConflict || importing}>撤销本次替换</button>}
            </div>
          </div>
          <label className="field full">
            <span>{params.chapterNumber ? "本章正文" : "想法与写作记录"} <small>{offlineNoteCharacterCount(projectLoaded ? body : "").toLocaleString("zh-CN")} 字符</small></span>
            <textarea id="offline-note-body" ref={bodyInput} aria-label={params.chapterNumber ? "本章正文" : "想法与写作记录"} value={projectLoaded ? body : ""} onChange={(event) => editBody(event.target.value)} disabled={fieldsDisabled} rows={18} placeholder={params.chapterNumber ? "从这里开始撰写本章……" : "记录灵感、问题、待核实线索或写作安排……"} />
          </label>
          <div className="field full">
            <div className="row">
              <button type="button" className="secondary" onClick={captureRevisionBaseline} disabled={fieldsDisabled}>设为修订对比基准</button>
              {revisionBaseline && <>
                <button type="button" className="secondary" aria-expanded={revisionDiffOpen} aria-controls="offline-note-revision-diff" onClick={() => setRevisionDiffOpen((value) => !value)}>{revisionDiffOpen ? "收起修订差异" : "查看修订差异"}</button>
                <button type="button" className="secondary" onClick={() => { setComparisonBaseline(null); setRevisionDiffOpen(false); }}>清除对比基准</button>
              </>}
            </div>
            <small className="muted">修订基准仅保留在当前页面内存中；自动保存和导入不会更新基准，重新读取便笺或离开项目后清除。</small>
            {revisionDiffOpen && revisionBaseline && <section id="offline-note-revision-diff" className="stack" role="region" aria-label="本机便笺正文差异" style={{ minWidth: 0 }}>
              <p className="muted">− 修订基准；+ 当前便笺；= 未更改。这里只预览差异，不会保存内容。</p>
              {revisionBaseline.title !== title && <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}><p>− 基准标题：{revisionBaseline.title}</p><p>+ 当前标题：{title}</p></div>}
              {compareDraftLines(revisionBaseline.body, body).map((change, index) => <div key={`${change.kind}-${index}`} style={{ minWidth: 0 }}>
                <small className={change.kind === "removed" ? "field-error" : "muted"}>{change.kind === "removed" ? "− 修订基准" : change.kind === "added" ? "+ 当前便笺" : "= 未更改"}</small>
                <pre style={{ margin: 0, minHeight: "1.5em", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{change.text}</pre>
              </div>)}
            </section>}
          </div>
        </div>
        <div className="row">
          <input ref={importInput} type="file" accept=".txt,.json,text/plain,application/json" aria-label="导入 TXT 或 JSON 写作便笺" hidden disabled={!projectLoaded || importing || hasStorageConflict || loadState === "loading" || loadState === "unavailable"} onChange={(event) => { const input = event.currentTarget; const file = input.files?.[0]; if (file) void importTextFile(file, input); }} />
          <button type="button" className="secondary" onClick={() => importInput.current?.click()} disabled={!projectLoaded || importing || hasStorageConflict || loadState === "loading" || loadState === "unavailable"}><FileUp size={15} />{importing ? "正在导入…" : "导入 TXT / JSON"}</button>
          <button type="button" onClick={save} disabled={fieldsDisabled || hasStorageConflict} title="快捷键：Ctrl+S / ⌘S" aria-keyshortcuts="Control+S Meta+S"><Save size={15} />立即保存到本机</button>
          <span className="muted" role="status">{!projectLoaded ? "正在读取…" : dirty ? "有未保存修改" : savedAt ? `本机保存于 ${new Date(savedAt).toLocaleString("zh-CN")}` : "尚未保存"}</span>
        </div>
      </div>
      <p className="muted" role="note">本页不会把便笺发送给 AI，也不会将其写入正文、项目规划或服务器草稿。</p>
    </SectionCard>
  </main>;
}
