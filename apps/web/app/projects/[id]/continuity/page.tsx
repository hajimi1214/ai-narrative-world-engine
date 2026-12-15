"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Archive, Clock3, Download, Lock, RefreshCw } from "lucide-react";
import { api, ApiError } from "../../../lib";
import { buildContinuityLedgerExport, narrativeLedgerExportMarkdown, summarizeActiveTimelineWorldTime, summarizePublishedSceneWorldTime } from "../../../continuity-ledger-export";
import { buildStoryBibleExport, storyBibleExportMarkdown } from "../../../story-bible-export";
import { EmptyState, ErrorState, LoadingState, PageHeader, SectionCard, StatusBadge } from "../../../../components/ui/primitives";
import { AutoCrossVolumeSetting } from "../../../../components/author/auto-cross-volume-setting";
import { continuityEvidenceChapterHref } from "../../../continuity-evidence-links";
import { continuitySceneFocusKey, continuitySceneHref, continuitySceneIdFromSearchParam, continuityTimelineEventsForScene, type ContinuitySceneEvent } from "../../../continuity-scene-links";
import { buildContinuityReviewWorklist, readContinuityReviewDocument, saveContinuityReviewItem, serializeContinuityReviewDocument, type ContinuityReviewDocument, type ContinuityReviewEntry, type ContinuityReviewItem, type ContinuityReviewStatus } from "../../../continuity-review-worklist";

type Volume = { id: string; volume_number: number; title?: string; status: string; progress?: Record<string, any>; next_volume_hooks?: unknown[] };
type VolumeListState = { projectId: string; retry: number; status: "loading" | "failed" | "ready"; error?: string };
type SnapshotReadError = { projectId: string; volume: Volume; message: string };
const list = (value: unknown): any[] => Array.isArray(value) ? value : [];
const mapEntries = (value: unknown): Array<[string, any]> => value && typeof value === "object" && !Array.isArray(value) ? Object.entries(value as Record<string, any>) : [];
const recordLabel = (item: any) => item.label || item.title || item.foreshadow_ref || item.event_ref || item.id || "未命名记录";
function filterUnresolvedForeshadowings(items: any[], query: string) {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (!normalizedQuery) return items;
  return items.filter((item) => {
    const chapterNumber = item.chapter_number ?? item.evidence?.chapter_number;
    return [item.title, item.foreshadow_ref, item.missing_ref, item.status, item.evidence_status, chapterNumber, item.evidence?.excerpt]
      .filter((value) => value !== null && value !== undefined)
      .some((value) => String(value).toLocaleLowerCase().includes(normalizedQuery));
  });
}
function filterContinuityCharacterStates(items: Array<[string, any]>, query: string) {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (!normalizedQuery) return items;
  return items.filter(([id, item]) => [
    id,
    item?.character_id,
    item?.name,
    ...list(item?.known_facts_at_seal).map((fact) => fact?.proposition),
  ].some((value) => typeof value === "string" && value.toLocaleLowerCase().includes(normalizedQuery)));
}
function timelineEventChapterNumber(event: any, chapterBySceneId: Map<string, number>): number | null {
  if (Number.isSafeInteger(event.chapter_number) && event.chapter_number > 0) return event.chapter_number;
  const chapterNumber = typeof event.scene_id === "string" ? chapterBySceneId.get(event.scene_id) : undefined;
  return Number.isSafeInteger(chapterNumber) && Number(chapterNumber) > 0 ? Number(chapterNumber) : null;
}
function filterTimelineEvents(items: any[], query: string, chapterBySceneId: Map<string, number>) {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (!normalizedQuery) return items;
  return items.filter((event) => [
    event.event_type,
    event.source_type,
    event.source_id,
    timelineEventChapterNumber(event, chapterBySceneId),
    event.scene_id,
    event.world_time,
    event.target_type,
    event.target_id,
    event.path,
    JSON.stringify(event.before_value),
    JSON.stringify(event.after_value),
  ].some((value) => value !== null && value !== undefined && String(value).toLocaleLowerCase().includes(normalizedQuery)));
}
function isCurrentSnapshotRequest(requestId: number, currentRequestId: number) { return requestId === currentRequestId; }
function safeContinuityProjectId(projectId: string) {
  return projectId.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "project";
}
function isValidContinuitySnapshot(value: unknown): value is Record<string, any> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value)
    && typeof (value as Record<string, unknown>).id === "string"
    && (value as Record<string, unknown>).id);
}
function ContinuityReviewWorklist({ projectId, items, readingSnapshot, exporting, onDownload, onDirtyChange }: { projectId: string; items: ContinuityReviewItem[]; readingSnapshot: boolean; exporting: boolean; onDownload: () => void; onDirtyChange: (dirty: boolean) => void }) {
  const [storedReview, setStoredReview] = useState<{ projectId: string; document: ContinuityReviewDocument | null; failed: boolean }>({ projectId, document: null, failed: false });
  const [draftReviews, setDraftReviews] = useState<Record<string, ContinuityReviewEntry>>({});
  const dirtyReviewKeys = useRef(new Set<string>());
  const [saveFeedback, setSaveFeedback] = useState<{ key: string; failed: boolean } | null>(null);
  const review = storedReview.projectId === projectId ? storedReview : { projectId, document: null, failed: false };

  function loadReviews() {
    try {
      const document = readContinuityReviewDocument(window.localStorage, projectId);
      setStoredReview({ projectId, document, failed: false });
    } catch {
      setStoredReview({ projectId, document: null, failed: true });
    }
  }

  useEffect(() => { loadReviews(); }, [projectId]);

  function changeReview(key: string, saved: ContinuityReviewEntry, patch: Partial<ContinuityReviewEntry>) {
    if (readingSnapshot) return;
    dirtyReviewKeys.current.add(key);
    onDirtyChange(true);
    setDraftReviews((previous) => ({ ...previous, [key]: { ...(previous[key] || saved), ...patch } }));
    setSaveFeedback(null);
  }

  function saveReview(item: ContinuityReviewItem, key: string, entry: ContinuityReviewEntry) {
    if (readingSnapshot || !review.document || review.failed || !item.id) return;
    try {
      const document = saveContinuityReviewItem(window.localStorage, projectId, item, entry);
      setStoredReview({ projectId, document, failed: false });
      setDraftReviews((previous) => {
        const remaining = { ...previous };
        delete remaining[key];
        return remaining;
      });
      dirtyReviewKeys.current.delete(key);
      onDirtyChange(dirtyReviewKeys.current.size > 0);
      setSaveFeedback({ key, failed: false });
    } catch {
      setSaveFeedback({ key, failed: true });
    }
  }

  return <section className="stack" aria-label="世界时间审读清单" aria-busy={readingSnapshot || exporting} data-no-page-draft>
    <div style={{ display: "flex", flexWrap: "wrap", alignItems: "flex-start", justifyContent: "space-between", gap: 12 }}><div><h3>世界时间审读清单</h3><p className="muted">按条记录人工审读状态与备注，点击保存后保留在本机当前项目。这里只记录人工复核进度，不改变正式世界状态。“已核实”不代表整本连续性验收通过。“仍未知”继续保持未知。</p></div><button type="button" className="secondary" onClick={onDownload} disabled={readingSnapshot || exporting || !review.document || review.failed}><Download size={15} />{exporting ? "正在导出…" : "导出已保存审读记录 JSON"}</button></div>
    {readingSnapshot && <p className="muted" role="status">正在读取封存快照，当前审读编辑暂时锁定。</p>}
    {review.failed ? <div className="error-state" role="alert"><span>无法读取本机审读记录，请重试后再保存。</span><button type="button" className="secondary" onClick={loadReviews} disabled={readingSnapshot}>重试读取本机记录</button></div>
      : !review.document ? <p className="muted" role="status">正在读取本机审读记录…</p> : null}
    <div className="resource-list">{items.map((item, index) => {
      const key = item.id || `unlocated-${index}`;
      const saved = item.id ? review.document?.items[item.id] : undefined;
      const entry = draftReviews[key] || saved || { status: "STILL_UNKNOWN" as const, note: "" };
      const chapterHref = continuityEvidenceChapterHref(projectId, item.chapterNumber);
      const label = `第 ${item.chapterNumber ?? "未知"} 章 · 场景 ${item.sequence ?? item.sceneId ?? "未定位"}`;
      const feedback = saveFeedback?.key === key ? saveFeedback : null;
      return <article className="resource-row" key={key} style={{ minWidth: 0, overflowWrap: "anywhere" }}>
        <strong className="resource-title">{label}</strong>
        <span>世界时间缺失或无效{chapterHref ? <> · <Link href={chapterHref}>打开对应章节</Link></> : " · 缺少章节定位"}</span>
        {!item.id && <small className="muted">未定位条目，缺少稳定的快照或场景标识，当前审读编辑仅保留在本页。</small>}
        <label className="field"><span>人工审读状态</span><select aria-label={`审读状态 ${label}`} value={entry.status} disabled={readingSnapshot || !review.document || review.failed} onChange={(event) => changeReview(key, entry, { status: event.target.value as ContinuityReviewStatus })}>
          <option value="STILL_UNKNOWN">仍未知</option><option value="VERIFIED">已核实</option><option value="NEEDS_REVISION">需要修订</option>
        </select></label>
        <label className="field"><span>审读备注</span><textarea rows={3} value={entry.note} disabled={readingSnapshot || !review.document || review.failed} aria-label={`审读备注 ${label}`} onChange={(event) => changeReview(key, entry, { note: event.target.value })} /></label>
        <div className="row"><button type="button" className="secondary" disabled={readingSnapshot || !item.id || !review.document || review.failed} onClick={() => saveReview(item, key, entry)}>{feedback?.failed ? "重试保存本机记录" : "保存本机审读记录"}</button><small className="muted">{draftReviews[key] ? "有未保存的编辑" : saved ? "已载入本机记录" : "尚未保存审读记录"}</small></div>
        {feedback && <p className={feedback.failed ? "field-error" : "muted"} role={feedback.failed ? "alert" : "status"}>{feedback.failed ? "本机保存失败，当前编辑仍在本页，请重试。" : "审读记录已保存到本机。"}</p>}
      </article>;
    })}</div>
  </section>;
}
export default function ContinuityPage({ params, searchParams }: { params: { id: string }; searchParams?: { scene_id?: string | string[] } }) {
  const [volumeList, setVolumeList] = useState<{ projectId: string; values: Volume[] } | null>(null);
  const volumes = volumeList?.projectId === params.id ? volumeList.values : [];
  const [storedVolumeListState, setStoredVolumeListState] = useState<VolumeListState>({ projectId: params.id, retry: 0, status: "loading" });
  const [volumeListRetry, setVolumeListRetry] = useState(0);
  const volumeListState = storedVolumeListState.projectId === params.id && storedVolumeListState.retry === volumeListRetry
    ? storedVolumeListState
    : { projectId: params.id, retry: volumeListRetry, status: "loading" as const };
  const [errorState, setErrorState] = useState<{ projectId: string; value: string } | null>(null);
  const error = errorState?.projectId === params.id ? errorState.value : "";
  const setError = (value: string) => setErrorState({ projectId: params.id, value });
  const [messageState, setMessageState] = useState<{ projectId: string; value: string } | null>(null);
  const message = messageState?.projectId === params.id ? messageState.value : "";
  const setMessage = (value: string) => setMessageState({ projectId: params.id, value });
  const [exporting, setExporting] = useState(false);
  const [snapshotState, setSnapshotState] = useState<{ projectId: string; value: Record<string, any> } | null>(null);
  const snapshot = snapshotState?.projectId === params.id ? snapshotState.value : undefined;
  const [snapshotReadError, setSnapshotReadError] = useState<SnapshotReadError | null>(null);
  const visibleSnapshotReadError = snapshotReadError?.projectId === params.id ? snapshotReadError : null;
  const continuitySnapshot = isValidContinuitySnapshot(snapshot?.snapshot) ? snapshot.snapshot : null;
  const snapshotVersionValue = continuitySnapshot?.snapshot_version;
  const snapshotVersion = Number.isSafeInteger(snapshotVersionValue) && (snapshotVersionValue as number) > 0
    ? snapshotVersionValue as number
    : null;
  const [unresolvedForeshadowingQuery, setUnresolvedForeshadowingQuery] = useState(""); const [timelineEventQuery, setTimelineEventQuery] = useState(""); const [loadingVolumeId, setLoadingVolumeId] = useState<string | null>(null);
  const [characterStateQuery, setCharacterStateQuery] = useState("");
  const currentProjectId = useRef(params.id);
  currentProjectId.current = params.id;
  const volumeListRequestSequence = useRef(0);
  const snapshotRequestSequence = useRef(0);
  const reviewDirty = useRef({ projectId: params.id, dirty: false });
  const reviewSnapshotGeneration = useRef(0);
  const exportRequestSequence = useRef(0);
  const sceneFocusRequestSequence = useRef(0);
  const [sceneFocus, setSceneFocus] = useState<{ key: string; events: ContinuitySceneEvent[]; status: "idle" | "loading" | "failed" | "empty" | "ready" }>({ key: "", events: [], status: "idle" });
  const [sceneFocusRetry, setSceneFocusRetry] = useState(0);
  const [activeWorldTimeRetry, setActiveWorldTimeRetry] = useState(0);
  const activeWorldTimeRequestSequence = useRef(0);
  const [activeWorldTimeState, setActiveWorldTimeState] = useState<{
    projectId: string;
    retry: number;
    status: "loading" | "failed" | "ready";
    summary?: ReturnType<typeof summarizeActiveTimelineWorldTime>;
  }>({ projectId: "", retry: 0, status: "loading" });
  const requestedSceneId = continuitySceneIdFromSearchParam(searchParams?.scene_id);
  const sceneQueryProvided = searchParams?.scene_id !== undefined;
  const currentSceneFocusKey = continuitySceneFocusKey(params.id, requestedSceneId, sceneFocusRetry);
  const visibleSceneFocus = sceneFocus.key === currentSceneFocusKey
    ? sceneFocus
    : { key: currentSceneFocusKey, events: [], status: requestedSceneId ? "loading" as const : "idle" as const };
  useEffect(() => () => { snapshotRequestSequence.current += 1; }, [params.id]);
  useEffect(() => {
    exportRequestSequence.current += 1;
    setExporting(false);
    return () => { exportRequestSequence.current += 1; };
  }, [params.id]);
  useEffect(() => {
    const projectId = params.id;
    const retry = volumeListRetry;
    const requestId = ++volumeListRequestSequence.current;
    setStoredVolumeListState({ projectId, retry, status: "loading" });
    setVolumeList(null);
    setSnapshotState(null);
    reviewDirty.current = { projectId, dirty: false };
    setSnapshotReadError(null);
    setError(""); setMessage(""); setUnresolvedForeshadowingQuery(""); setTimelineEventQuery(""); setCharacterStateQuery(""); setLoadingVolumeId(null);
    void api(`/projects/${projectId}/volumes`)
      .then((value: unknown) => {
        if (requestId !== volumeListRequestSequence.current || currentProjectId.current !== projectId) return;
        if (!Array.isArray(value)) throw new Error("Invalid volume list response");
        setVolumeList({ projectId, values: value as Volume[] });
        setStoredVolumeListState({ projectId, retry, status: "ready" });
      })
      .catch(() => {
        if (requestId === volumeListRequestSequence.current && currentProjectId.current === projectId) {
          setStoredVolumeListState({ projectId, retry, status: "failed", error: "暂时无法读取卷目录，请重试。" });
        }
      });
    return () => {
      if (volumeListRequestSequence.current === requestId) volumeListRequestSequence.current += 1;
    };
  }, [params.id, volumeListRetry]);
  useEffect(() => {
    const requestId = ++sceneFocusRequestSequence.current;
    const key = continuitySceneFocusKey(params.id, requestedSceneId, sceneFocusRetry);
    if (!requestedSceneId) {
      setSceneFocus({ key, events: [], status: "idle" });
      return;
    }

    const controller = new AbortController();
    setSceneFocus({ key, events: [], status: "loading" });
    void api(`/projects/${params.id}/timeline?active_only=true`, { signal: controller.signal })
      .then((value: unknown) => {
        if (controller.signal.aborted || requestId !== sceneFocusRequestSequence.current) return;
        if (!Array.isArray(value)) throw new Error("Invalid timeline response");
        const matching = continuityTimelineEventsForScene(value, requestedSceneId);
        setSceneFocus({ key, events: matching, status: matching.length ? "ready" : "empty" });
      })
      .catch(() => {
        if (!controller.signal.aborted && requestId === sceneFocusRequestSequence.current) setSceneFocus({ key, events: [], status: "failed" });
      });
    return () => {
      controller.abort();
      if (sceneFocusRequestSequence.current === requestId) sceneFocusRequestSequence.current += 1;
    };
  }, [params.id, requestedSceneId, sceneFocusRetry]);
  useEffect(() => {
    const projectId = params.id;
    const retry = activeWorldTimeRetry;
    const requestId = ++activeWorldTimeRequestSequence.current;
    const controller = new AbortController();
    setActiveWorldTimeState({ projectId, retry, status: "loading" });
    void api(`/projects/${projectId}/timeline?active_only=true`, { signal: controller.signal })
      .then((value: unknown) => {
        if (controller.signal.aborted || requestId !== activeWorldTimeRequestSequence.current || currentProjectId.current !== projectId) return;
        if (!Array.isArray(value)) throw new Error("Invalid timeline response");
        setActiveWorldTimeState({ projectId, retry, status: "ready", summary: summarizeActiveTimelineWorldTime(value) });
      })
      .catch(() => {
        if (!controller.signal.aborted && requestId === activeWorldTimeRequestSequence.current && currentProjectId.current === projectId) {
          setActiveWorldTimeState({ projectId, retry, status: "failed" });
        }
      });
    return () => {
      controller.abort();
      if (activeWorldTimeRequestSequence.current === requestId) activeWorldTimeRequestSequence.current += 1;
    };
  }, [params.id, activeWorldTimeRetry]);
  async function read(volume: Volume) {
    const projectId = params.id;
    if (reviewDirty.current.projectId === projectId && reviewDirty.current.dirty
      && !window.confirm("审读清单有未保存的编辑。切换或重新读取快照后将放弃这些编辑，是否继续？")) return;
    const requestId = ++snapshotRequestSequence.current;
    setLoadingVolumeId(volume.id);
    setError(""); setSnapshotReadError(null); setUnresolvedForeshadowingQuery(""); setTimelineEventQuery(""); setCharacterStateQuery("");
    try {
      const nextSnapshot = await api(`/projects/${projectId}/volumes/${volume.id}/continuity`) as Record<string, any>;
      if (isCurrentSnapshotRequest(requestId, snapshotRequestSequence.current) && currentProjectId.current === projectId) {
        reviewDirty.current = { projectId, dirty: false };
        reviewSnapshotGeneration.current += 1;
        setSnapshotState({ projectId, value: nextSnapshot });
        setSnapshotReadError(null);
      }
    } catch {
      if (isCurrentSnapshotRequest(requestId, snapshotRequestSequence.current) && currentProjectId.current === projectId) {
        setSnapshotReadError({ projectId, volume, message: "无法读取该卷的封存快照，请重试。" });
      }
    } finally {
      if (isCurrentSnapshotRequest(requestId, snapshotRequestSequence.current) && currentProjectId.current === projectId) setLoadingVolumeId(null);
    }
  }
  async function downloadNarrativeLedger(format: "json" | "md" = "json") {
    const projectId = params.id;
    const requestId = ++exportRequestSequence.current;
    const isCurrentRequest = () => requestId === exportRequestSequence.current && currentProjectId.current === projectId;
    setExporting(true); setError(""); setMessage("");
    try {
      const [events, entries] = await Promise.all([
        api(`/projects/${projectId}/timeline?active_only=false`),
        api(`/projects/${projectId}/foreshadowings`),
      ]);
      if (!isCurrentRequest()) return;
      if (!Array.isArray(events) || !Array.isArray(entries)) throw new Error("Invalid narrative ledger response");
      const data = buildContinuityLedgerExport(projectId, events, entries);
      const markdown = format === "md";
      const blob = new Blob([
        markdown ? narrativeLedgerExportMarkdown(data) : JSON.stringify(data, null, 2),
      ], { type: markdown ? "text/markdown;charset=utf-8" : "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url; anchor.download = `narrative-ledger-${safeContinuityProjectId(projectId)}-${new Date().toISOString().slice(0, 10)}.${format}`;
      document.body.appendChild(anchor); anchor.click(); anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setMessage(markdown
        ? "整书时间线与伏笔账本 Markdown 已下载。仅包含允许导出的账本字段，不含状态变化前后值或结构化载荷。世界时间只统计活动的场景发生/状态变化事件；覆盖率不表示时间顺序或整书连续性通过。时间线与伏笔来自独立读取，不保证同属一个数据库快照。"
        : "整书时间线与伏笔账本已下载。时间字段摘要只统计活动的场景发生/状态变化事件；RETCON 与 REPLAY 事件单列为不适用。字段覆盖不代表场景数量、时间顺序或整书连续性通过；两组记录来自独立读取，也不代表同一数据库快照。");
    } catch (reason: unknown) {
      if (isCurrentRequest()) setError(reason instanceof ApiError ? reason.message : "无法导出整书时间线与伏笔账本；未生成下载文件。");
    } finally { if (isCurrentRequest()) setExporting(false); }
  }
  async function downloadStoryBible(format: "json" | "md" = "json") {
    const projectId = params.id;
    const requestId = ++exportRequestSequence.current;
    const isCurrentRequest = () => requestId === exportRequestSequence.current && currentProjectId.current === projectId;
    setExporting(true); setError(""); setMessage("");
    try {
      const [characters, worldEntities, canonFacts, storyThreads] = await Promise.all([
        api(`/projects/${projectId}/characters`),
        api(`/projects/${projectId}/world-entities`),
        api(`/projects/${projectId}/canon`),
        api(`/projects/${projectId}/story-threads`),
      ]);
      if (!isCurrentRequest()) return;
      if (
        !Array.isArray(characters) || !Array.isArray(worldEntities)
        || !Array.isArray(canonFacts) || !Array.isArray(storyThreads)
      ) throw new Error("Invalid story bible response");
      const data = buildStoryBibleExport(projectId, characters, worldEntities, canonFacts, storyThreads);
      const markdown = format === "md";
      const blob = new Blob([markdown ? storyBibleExportMarkdown(data) : JSON.stringify(data, null, 2)], {
        type: markdown ? "text/markdown;charset=utf-8" : "application/json;charset=utf-8",
      });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url; anchor.download = `story-bible-${safeContinuityProjectId(projectId)}-${new Date().toISOString().slice(0, 10)}.${format}`;
      document.body.appendChild(anchor); anchor.click(); anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setMessage(`${markdown ? "人物与世界设定集 Markdown" : "人物与世界设定集"}已下载，请保存在本地受控位置；其中可能含人物秘密等作者设定。`);
    } catch (reason: unknown) {
      if (isCurrentRequest()) setError(reason instanceof ApiError ? reason.message : "无法导出人物与世界设定集；未生成下载文件。");
    } finally { if (isCurrentRequest()) setExporting(false); }
  }
  function downloadContinuityReviewDocument() {
    const projectId = params.id;
    const requestId = ++exportRequestSequence.current;
    const isCurrentRequest = () => requestId === exportRequestSequence.current && currentProjectId.current === projectId;
    let url: string | null = null;
    let anchor: HTMLAnchorElement | null = null;
    setExporting(true); setError(""); setMessage("");
    try {
      const document = readContinuityReviewDocument(window.localStorage, projectId);
      if (document.project_id !== projectId) throw new Error("Review document belongs to a different project");
      const contents = serializeContinuityReviewDocument(document);
      if (!isCurrentRequest()) return;
      const blob = new Blob([contents], { type: "application/json;charset=utf-8" });
      url = URL.createObjectURL(blob);
      anchor = window.document.createElement("a");
      anchor.href = url;
      anchor.download = `continuity-review-${safeContinuityProjectId(projectId)}-${new Date().toISOString().slice(0, 10)}.json`;
      window.document.body.appendChild(anchor);
      anchor.click();
      if (isCurrentRequest()) setMessage("本机连续性审读记录 JSON 已下载。仅包含当前项目已保存的状态与备注，不包含未保存编辑。");
    } catch {
      if (isCurrentRequest()) setError("无法导出本机连续性审读记录；未生成下载文件。");
    } finally {
      anchor?.remove();
      if (url) {
        if (isCurrentRequest()) window.setTimeout(() => URL.revokeObjectURL(url as string), 1000);
        else URL.revokeObjectURL(url);
      }
      if (isCurrentRequest()) setExporting(false);
    }
  }
  function downloadSnapshot() {
    const snapshotValue = snapshot?.snapshot;
    if (!snapshot || !snapshotValue || typeof snapshotValue !== "object" || Array.isArray(snapshotValue)
      || typeof (snapshotValue as Record<string, unknown>).id !== "string"
      || !(snapshotValue as Record<string, unknown>).id) return;
    const volumeNumber = snapshot.volume?.volume_number;
    const snapshotVersionValue = snapshotValue.snapshot_version;
    const snapshotVersion = Number.isSafeInteger(snapshotVersionValue) && snapshotVersionValue > 0
      ? snapshotVersionValue as number
      : null;
    const filename = snapshotVersion
      ? Number.isSafeInteger(volumeNumber) && volumeNumber > 0
        ? `volume-${volumeNumber}-continuity-snapshot-v${snapshotVersion}.json`
        : `continuity-snapshot-v${snapshotVersion}.json`
      : Number.isSafeInteger(volumeNumber) && volumeNumber > 0
        ? `volume-${volumeNumber}-continuity-snapshot.json`
        : "continuity-snapshot.json";
    const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  const publishedScenes = list(snapshot?.snapshot?.timeline_end?.published_scenes);
  const chapterBySceneId = new Map<string, number>();
  for (const scene of publishedScenes) {
    if (typeof scene.scene_id === "string" && continuityEvidenceChapterHref(params.id, scene.chapter_number)) {
      chapterBySceneId.set(scene.scene_id, scene.chapter_number);
    }
  }
  const adoptedChapters = list(snapshot?.snapshot?.timeline_end?.adopted_chapters);
  const unresolvedForeshadowings = list(snapshot?.snapshot?.unresolved_foreshadowings);
  const visibleUnresolvedForeshadowings = filterUnresolvedForeshadowings(unresolvedForeshadowings, unresolvedForeshadowingQuery);
  const timelineEvents = list(snapshot?.snapshot?.timeline_end?.timeline_events);
  const visibleTimelineEvents = filterTimelineEvents(timelineEvents, timelineEventQuery, chapterBySceneId);
  const characterStates = mapEntries(snapshot?.snapshot?.character_states);
  const visibleCharacterStates = filterContinuityCharacterStates(characterStates, characterStateQuery);
  const worldTimeCompleteness = snapshot?.snapshot?.timeline_end
    ? summarizePublishedSceneWorldTime(publishedScenes, snapshot.snapshot.timeline_end.scene_count)
    : null;
  const reviewWorklist = buildContinuityReviewWorklist(params.id, continuitySnapshot?.id, publishedScenes, worldTimeCompleteness);
  const activeWorldTime = activeWorldTimeState.projectId === params.id && activeWorldTimeState.retry === activeWorldTimeRetry
    ? activeWorldTimeState
    : { projectId: params.id, retry: activeWorldTimeRetry, status: "loading" as const };
  return <main className="stack">
    <PageHeader title="跨卷连续性" description="封存卷以不可变快照提供后续卷读取；角色未知信息和导演内部推理不会进入正文上下文。" action={<div style={{ display: "grid", gap: 6, minWidth: 0 }}><div style={{ display: "flex", flexWrap: "wrap", justifyContent: "flex-end", gap: 8 }}><button type="button" className="secondary" onClick={() => void downloadNarrativeLedger()} disabled={exporting}><Download size={15} />{exporting ? "正在导出…" : "下载整书时间线与伏笔账本 JSON"}</button><button type="button" className="secondary" onClick={() => void downloadNarrativeLedger("md")} disabled={exporting}><Download size={15} />{exporting ? "正在导出…" : "下载整书时间线与伏笔账本 Markdown"}</button><button type="button" className="secondary" onClick={() => void downloadStoryBible()} disabled={exporting}><Download size={15} />{exporting ? "正在导出…" : "下载人物与世界设定集 JSON"}</button><button type="button" className="secondary" onClick={() => void downloadStoryBible("md")} disabled={exporting}><Download size={15} />{exporting ? "正在导出…" : "下载人物与世界设定集 Markdown"}</button></div><small className="muted" role="note" style={{ textAlign: "right" }}>设定集可能包含人物秘密和核心世界设定，请保存在本地受控位置。</small></div>} />
    {error && <ErrorState message={error} />}
    {message && <div className="success-state" role="status">{message}</div>}
    {visibleSnapshotReadError && <div className="error-state" role="alert"><span>{visibleSnapshotReadError.message}</span><button type="button" className="secondary" onClick={() => void read(visibleSnapshotReadError.volume)} disabled={loadingVolumeId === visibleSnapshotReadError.volume.id}><RefreshCw size={15} />重试读取封存快照</button></div>}
    {sceneQueryProvided && <SectionCard title="场景事件定位" description={requestedSceneId ? `仅显示正式时间线中场景 ${requestedSceneId} 的匹配事件。` : "场景定位链接无效，请从章节工作台重新打开。"} action={<Link className="button secondary" href={`/projects/${params.id}/continuity`}>返回连续性总览</Link>}>
      {requestedSceneId && visibleSceneFocus.status === "loading" && <p className="muted" role="status" aria-live="polite">正在读取该场景的正式时间线事件…</p>}
      {requestedSceneId && visibleSceneFocus.status === "failed" && <div className="error-state" role="alert"><span>读取该场景的时间线事件失败。</span><button type="button" className="button secondary" onClick={() => setSceneFocusRetry((value) => value + 1)}>重试</button></div>}
      {requestedSceneId && visibleSceneFocus.status === "empty" && <p className="muted" role="status">没有找到该场景的活动时间线事件；记录可能已被替换或停用。</p>}
      {requestedSceneId && visibleSceneFocus.status === "ready" && <div className="resource-list">{visibleSceneFocus.events.map((item, index) => <article className="resource-row" key={`${item.sequence ?? "unknown"}-${item.ordinal ?? "unknown"}-${index}`}><strong className="resource-title">{item.eventType}</strong><span>正式场景序号 {item.sequence ?? "未知"}.{item.ordinal ?? "未知"}</span><small>世界时间 {item.worldTime || "未记录"}</small></article>)}</div>}
    </SectionCard>}
    <AutoCrossVolumeSetting projectId={params.id} />
    <SectionCard title="项目时间线世界时间覆盖" description="只统计活动的场景发生与状态变化事件。覆盖率仅反映有效时间字段是否存在，不代表时间顺序或整书连续性已通过。">
      {activeWorldTime.status === "loading" && <p className="muted" role="status" aria-live="polite">正在读取项目活动时间线…</p>}
      {activeWorldTime.status === "failed" && <div className="error-state" role="alert"><span>无法读取项目活动时间线。</span><button type="button" className="secondary" onClick={() => setActiveWorldTimeRetry((value) => value + 1)}><RefreshCw size={15} />重试</button></div>}
      {activeWorldTime.status === "ready" && activeWorldTime.summary?.status === "UNVERIFIABLE" && <div className="preview-warning" role="status"><Clock3 size={16} /><span>当前没有可核验的活动场景时间线事件。其他活动账本事件（{activeWorldTime.summary.active_non_scene_event_count}）不适用世界时间。</span></div>}
      {activeWorldTime.status === "ready" && activeWorldTime.summary?.status === "COMPLETE" && <div className="success-state" role="status"><Clock3 size={16} /><span>{activeWorldTime.summary.events_with_world_time}/{activeWorldTime.summary.active_scene_timeline_event_count} 条活动场景时间线事件有有效世界时间（{activeWorldTime.summary.coverage_percent}%）。其他活动账本事件（{activeWorldTime.summary.active_non_scene_event_count}）不计入覆盖率。</span></div>}
      {activeWorldTime.status === "ready" && activeWorldTime.summary?.status === "INCOMPLETE" && <div className="preview-warning" role="status"><Clock3 size={16} /><div><span>{activeWorldTime.summary.events_with_world_time}/{activeWorldTime.summary.active_scene_timeline_event_count} 条活动场景时间线事件有有效世界时间（{activeWorldTime.summary.coverage_percent}%）；缺失或无效 {activeWorldTime.summary.events_missing_world_time} 条。其他活动账本事件（{activeWorldTime.summary.active_non_scene_event_count}）不计入覆盖率。</span><div className="resource-list">{activeWorldTime.summary.missing_events.map((event, index) => { const sceneHref = continuitySceneHref(params.id, event.scene_id); return <article className="resource-row" key={`${event.scene_id || "scene"}-${event.sequence ?? "unknown"}-${event.ordinal ?? "unknown"}-${index}`}><strong className="resource-title">{event.event_type}</strong><span>场景 {event.scene_id || "未知"} · 序号 {event.sequence ?? "未知"}.{event.ordinal ?? "未知"}</span><small>未设有效世界时间{sceneHref ? <> · <Link href={sceneHref}>定位场景事件</Link></> : null}</small></article>; })}</div></div></div>}
    </SectionCard>
    {volumeListState.status === "loading" ? <LoadingState /> : volumeListState.status === "failed" ? <ErrorState message={volumeListState.error || "暂时无法读取卷目录，请重试。"} retry={() => setVolumeListRetry((value) => value + 1)} /> : volumes.length === 0 ? <EmptyState title="暂无可进行连续性审查的卷" description="卷目录成功读取后，封存卷快照会显示在这里。" /> : <>
      <div className="library-grid">{volumes.map((volume) => { const loading = loadingVolumeId === volume.id; return <button type="button" className="world-card" key={volume.id} onClick={() => void read(volume)} disabled={loading} aria-busy={loading}>
        <div className="world-card-top"><span><Archive size={15} />第 {volume.volume_number} 卷</span><StatusBadge value={volume.status} /></div>
        <h3>{volume.title || "未命名卷"}</h3>
        <p>{loading ? "正在读取封存快照…" : volume.status === "SEALED" ? "可读取封存快照" : "当前卷仍在变化，暂无不可变快照"}</p>
      </button>; })}</div>
      {snapshot && <SectionCard title={Number.isSafeInteger(snapshot?.snapshot?.snapshot_version) && snapshot?.snapshot?.snapshot_version > 0 ? `${snapshot?.volume?.title || "连续性快照"} · 快照 v${snapshot?.snapshot?.snapshot_version}` : snapshot?.volume?.title || "连续性快照"} action={continuitySnapshot ? <button type="button" className="secondary" onClick={downloadSnapshot} aria-label="下载当前连续性快照 JSON"><Download size={15} />下载快照 JSON</button> : undefined}>
        <div className="task-summary">
          <div><small>摘要</small><p>{snapshot.snapshot?.summary || "暂无"}</p></div>
          <div><small>采用章节</small><p>{adoptedChapters.length ? adoptedChapters.map((item, index) => { const chapterHref = continuityEvidenceChapterHref(params.id, item.chapter_number); return <span key={`${item.chapter_number ?? "chapter"}-${item.content_fingerprint || index}`}>{chapterHref ? <Link href={chapterHref}>第 {item.chapter_number} 章</Link> : `第 ${item.chapter_number} 章`} · {item.content_fingerprint}{index < adoptedChapters.length - 1 ? "、" : ""}</span>; }) : "无"}</p></div>
          <div><small>正式世界指纹</small><p>{snapshot.snapshot?.timeline_end?.formal_world_fingerprint || "缺少"}</p></div>
          <div><small>时间线末端</small><p>{snapshot.snapshot?.timeline_end?.world_time || "无世界时间"} · 序号 {snapshot.snapshot?.timeline_end?.end_sequence ?? "-"}</p></div>
        </div>
        <div className="stack" style={{ marginTop: 18 }}>
          <details open><summary>已核实剧情事实（{list(snapshot.snapshot?.confirmed_facts).length}）</summary><div className="resource-list">{list(snapshot.snapshot?.confirmed_facts).map((item, index) => { const chapterHref = continuityEvidenceChapterHref(params.id, item.chapter_number); return <article className="resource-row" key={item.requirement_ref || `${item.scene_id || "fact"}-${index}`}><strong className="resource-title">{recordLabel(item)}</strong><span>{item.excerpt || item.fact?.predicate || "已发布事实"}</span><small>{chapterHref ? <Link href={chapterHref}>第 {item.chapter_number} 章</Link> : `第 ${item.chapter_number ?? "-"} 章`} · 审核 {item.assessment_id || "场景记录"}</small><small>{item.content_fingerprint || item.scene_id || ""}</small></article>; })}</div></details>
          {worldTimeCompleteness?.status === "UNVERIFIABLE" && <div className="preview-warning" role="status"><Archive size={16} /><span>{worldTimeCompleteness.reason === "NO_SCENES" ? "暂无发布场景，无法核验世界时间覆盖。" : "发布场景快照数量与记录不一致，无法核验世界时间覆盖。"}</span></div>}
          {worldTimeCompleteness?.status === "COMPLETE" && <div className="success-state" role="status"><Archive size={16} /><span>发布场景世界时间字段完整（{worldTimeCompleteness.withWorldTime}/{worldTimeCompleteness.total}）。这只代表时间字段覆盖，不代表时间顺序或整本连续性验收通过。</span></div>}
          {worldTimeCompleteness?.status === "INCOMPLETE" && <div className="preview-warning" role="status"><Archive size={16} /><div><span>{worldTimeCompleteness.withWorldTime}/{worldTimeCompleteness.total} 个发布场景有有效世界时间（{worldTimeCompleteness.coveragePercent}%）；缺失 {worldTimeCompleteness.missing.length} 个场景。</span><small>{worldTimeCompleteness.missing.map((item, index) => { const chapterHref = continuityEvidenceChapterHref(params.id, item.chapter_number); return <span key={item.scene_id || `${item.sequence ?? "scene"}-${index}`}>{chapterHref ? <Link href={chapterHref}>第 {item.chapter_number} 章</Link> : `第 ${item.chapter_number ?? "?"} 章`}·场景 {item.sequence ?? "?"}{index < worldTimeCompleteness.missing.length - 1 ? "、" : ""}</span>; })}</small></div></div>}
          {worldTimeCompleteness?.status === "INCOMPLETE" && <ContinuityReviewWorklist key={`${params.id}:${reviewSnapshotGeneration.current}`} projectId={params.id} items={reviewWorklist} readingSnapshot={loadingVolumeId !== null} exporting={exporting} onDownload={downloadContinuityReviewDocument} onDirtyChange={(dirty) => { if (currentProjectId.current === params.id) reviewDirty.current = { projectId: params.id, dirty }; }} />}
          <details><summary>发布场景与检查点（{publishedScenes.length}）</summary><div className="resource-list">{publishedScenes.map((item) => { const chapterHref = continuityEvidenceChapterHref(params.id, item.chapter_number); return <article className="resource-row" key={item.scene_id}><strong className="resource-title">{chapterHref ? <Link href={chapterHref}>第 {item.chapter_number} 章 · 场景 {item.sequence}</Link> : `第 ${item.chapter_number} 章 · 场景 ${item.sequence}`}</strong><span>{item.world_time || "未设世界时间"} · 地点 {item.location_id || "未记录"}</span><small>提交 {item.scene_commit_id}</small><small>检查点 {item.checkpoint_id} · {item.checkpoint_fingerprint}</small><small>正式世界 {item.pre_world_fingerprint} → {item.post_world_fingerprint}</small></article>; })}</div></details>
          <details><summary>时间线事件（{timelineEvents.length}）</summary><div className="stack"><div className="row"><label className="field" style={{ flex: "1 1 240px", maxWidth: 420 }}><span>筛选时间线事件</span><input type="search" value={timelineEventQuery} onChange={(event) => setTimelineEventQuery(event.target.value)} aria-label="筛选时间线事件" /></label><small className="muted" role="status" aria-live="polite">匹配 {visibleTimelineEvents.length} / {timelineEvents.length} 条</small></div>{visibleTimelineEvents.length ? <div className="resource-list">{visibleTimelineEvents.map((item) => { const chapterNumber = timelineEventChapterNumber(item, chapterBySceneId); const chapterHref = continuityEvidenceChapterHref(params.id, chapterNumber); return <article className="resource-row" key={item.timeline_event_id}><strong className="resource-title">{item.event_type} · {item.sequence ?? "-"}.{item.ordinal ?? "-"}</strong><span>场景 {item.scene_id || "-"} · {item.world_time || "无世界时间"}{chapterHref ? <> · <Link href={chapterHref}>第 {chapterNumber} 章</Link></> : null}</span><small>{item.target_type && item.target_id ? `${item.target_type} ${item.target_id} ${item.path || ""}` : item.source_type}</small><small>{JSON.stringify(item.before_value)} → {JSON.stringify(item.after_value)}</small><small>{item.event_fingerprint}</small></article>; })}</div> : timelineEventQuery.trim() && timelineEvents.length > 0 ? <div className="stack"><p role="status" className="muted">没有匹配的时间线事件。</p><button type="button" className="secondary" onClick={() => setTimelineEventQuery("")}>清除筛选</button></div> : <p className="muted" role="status">暂无时间线事件。</p>}</div></details>
          <details><summary>人物状态（{characterStates.length}）</summary><div className="stack"><div className="row"><label className="field" style={{ flex: "1 1 240px", maxWidth: 420, minWidth: 0 }}><span>筛选人物状态</span><input type="search" value={characterStateQuery} onChange={(event) => setCharacterStateQuery(event.target.value)} aria-label="筛选人物状态" placeholder="姓名、人物 ID 或已知事实" /></label><small className="muted" role="status" aria-live="polite">匹配 {visibleCharacterStates.length} / {characterStates.length} 位</small></div>{visibleCharacterStates.length ? <div className="resource-list">{visibleCharacterStates.map(([id, item]) => {
            const knownFacts = list(item.known_facts_at_seal);
            return <article className="resource-row" key={id}><strong className="resource-title">{item.name || id}</strong><span>当前状态 {JSON.stringify(item.current_state || {})}</span><small>身体 {JSON.stringify(item.physical_state || {})} · 情绪 {JSON.stringify(item.emotional_state || {})}</small><small>关系 {JSON.stringify(item.relationships || {})}</small><small>已知事实 {knownFacts.length ? knownFacts.map((fact, index) => {
              const chapterNumber = timelineEventChapterNumber(fact, chapterBySceneId);
              const chapterHref = continuityEvidenceChapterHref(params.id, chapterNumber);
              return <span key={fact.id || fact.fact_ref || fact.scene_id || `${id}-fact-${index}`}>{fact.proposition}{chapterHref ? <> · <Link href={chapterHref}>第 {chapterNumber} 章</Link></> : null}{index < knownFacts.length - 1 ? "、" : ""}</span>;
            }) : "无"}</small></article>;
          })}</div> : characterStateQuery.trim() && characterStates.length > 0 ? <div className="stack"><p role="status" className="muted">没有匹配的人物状态。</p><button type="button" className="secondary" onClick={() => setCharacterStateQuery("")}>清除筛选</button></div> : <p className="muted" role="status">暂无人物状态。</p>}</div></details>
          <details><summary>关系变化（{list(snapshot.snapshot?.relationship_changes).length}）</summary><div className="resource-list">{list(snapshot.snapshot?.relationship_changes).map((item) => { const chapterHref = continuityEvidenceChapterHref(params.id, item.chapter_number); return <article className="resource-row" key={item.event_id}><strong className="resource-title">{item.character_id} · {item.path}</strong><span>{JSON.stringify(item.before_value)} → {JSON.stringify(item.after_value)}</span><small>{chapterHref ? <Link href={chapterHref}>第 {item.chapter_number} 章</Link> : `第 ${item.chapter_number} 章`} · 场景 {item.scene_id}</small><small>时间线事件 {item.event_id} · {item.event_fingerprint}</small></article>; })}</div></details>
          <details><summary>地点状态（{mapEntries(snapshot.snapshot?.location_states).length}）</summary><div className="resource-list">{mapEntries(snapshot.snapshot?.location_states).map(([id, item]) => <article className="resource-row" key={id}><strong className="resource-title">{item.name || id}</strong><span>{JSON.stringify(item.profile || {})}</span><small>正式世界地点 ID {id}</small></article>)}</div></details>
          <details><summary>物品状态（{mapEntries(snapshot.snapshot?.item_states).length}）</summary><div className="resource-list">{mapEntries(snapshot.snapshot?.item_states).map(([id, item]) => <article className="resource-row" key={id}><strong className="resource-title">{item.name || id}</strong><span>{JSON.stringify(item.profile || {})}</span><small>正式世界物品 ID {id}</small></article>)}</div></details>
          <details><summary>故事线程（{list(snapshot.snapshot?.active_threads).length}）</summary><div className="resource-list">{list(snapshot.snapshot?.active_threads).map((item) => <article className="resource-row" key={item.thread_id}><strong className="resource-title">{item.title || item.thread_id}</strong><StatusBadge value={item.status} /><span>进度 {item.progress}</span><small>{item.goal || item.type}</small><small>线程状态 {JSON.stringify(item.state || {})}</small></article>)}</div></details>
          <details><summary>伏笔回收证据（{list(snapshot.snapshot?.paid_off_foreshadowings).length}）</summary><div className="resource-list">{list(snapshot.snapshot?.paid_off_foreshadowings).map((item) => { const chapterHref = continuityEvidenceChapterHref(params.id, item.chapter_number); return <article className="resource-row" key={item.foreshadowing_id || item.foreshadow_ref}><strong className="resource-title">{item.title || item.foreshadow_ref}</strong><span>{item.evidence?.excerpt || "无正文引用"}</span><small>{chapterHref ? <Link href={chapterHref}>第 {item.chapter_number} 章</Link> : `第 ${item.chapter_number ?? "-"} 章`} · 审核 {item.assessment_id || "-"}</small><small>{item.content_fingerprint || ""}</small></article>; })}</div></details>
          <details><summary>未解决伏笔（{unresolvedForeshadowings.length}）</summary><div className="stack"><div className="row"><label className="field" style={{ flex: "1 1 240px", maxWidth: 420 }}><span>筛选未解决伏笔</span><input type="search" value={unresolvedForeshadowingQuery} onChange={(event) => setUnresolvedForeshadowingQuery(event.target.value)} aria-label="筛选未解决伏笔" /></label><small className="muted" role="status" aria-live="polite">匹配 {visibleUnresolvedForeshadowings.length} / {unresolvedForeshadowings.length} 条</small></div>{visibleUnresolvedForeshadowings.length ? <div className="resource-list">{visibleUnresolvedForeshadowings.map((item) => { const chapterNumber = item.chapter_number ?? item.evidence?.chapter_number; const chapterHref = continuityEvidenceChapterHref(params.id, chapterNumber); return <article className="resource-row" key={item.foreshadowing_id || item.foreshadow_ref || item.missing_ref}><strong className="resource-title">{item.title || item.foreshadow_ref || item.missing_ref}</strong><StatusBadge value={item.status} /><span>{item.evidence_status}</span><small>{item.foreshadow_ref || item.missing_ref}{chapterHref ? <> · <Link href={chapterHref}>第 {chapterNumber} 章</Link></> : null}</small></article>; })}</div> : unresolvedForeshadowingQuery.trim() && unresolvedForeshadowings.length > 0 ? <div className="stack"><p role="status" className="muted">没有匹配的未解决伏笔。</p><button type="button" className="secondary" onClick={() => setUnresolvedForeshadowingQuery("")}>清除筛选</button></div> : <p className="muted" role="status">暂无未解决伏笔。</p>}</div></details>
        </div>
        <p className="muted" style={{ marginTop: 16 }}><Lock size={13} /> 未来禁止揭示：{list(snapshot.snapshot?.forbidden_future_reveals).map(recordLabel).join("、") || "无"}</p>
        <p className="muted">快照来源指纹：{snapshot.snapshot?.source_fingerprint || "缺少"}</p>
      </SectionCard>}
    </>}
  </main>;
}
