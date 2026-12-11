"use client";

import { ChangeEvent, useEffect, useRef, useState } from "react";
import { Archive, CheckCircle2, Download, FileCheck2, History, RotateCcw, ShieldCheck, Upload } from "lucide-react";
import { api, apiUrl, ApiError } from "../../../lib";
import { ErrorState, LoadingState, PageHeader, SectionCard, StatusBadge } from "../../../../components/ui/primitives";

type SafetyStatus = { safe: boolean; snapshot_count: number; last_snapshot_at?: string | null; current_checkpoint: boolean; message: string };
type Snapshot = { id: string; snapshot_type: string; state_fingerprint: string; created_at?: string };

function safeSafetyProjectId(projectId: string) {
  return projectId.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "project";
}
const dateText = (value?: string | null) => value ? new Date(value).toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "short" }) : "尚未建立";
function visibleSnapshots(snapshots: Snapshot[], expanded: boolean): Snapshot[] { return expanded ? snapshots : snapshots.slice(0, 8); }
function snapshotTypeLabel(type: string) {
  return ({
    BASELINE: "作品恢复点",
    PRE_REVISION: "修订前状态",
    POST_REVISION: "修订后状态",
    ROLLBACK_POINT: "回滚点",
    PRE_REPLAY_COMMIT: "历史重演采用前",
    POST_REPLAY_COMMIT: "历史重演采用后",
    PRE_SCENE_COMMIT: "场景提交前",
    POST_SCENE_COMMIT: "场景提交后",
    PRE_SCENE_STATE: "场景状态变更前",
    POST_SCENE_STATE: "场景状态变更后",
  } as Record<string, string>)[type] || "历史状态";
}
function isCurrentSafetyRequest(requestId: number, currentRequestId: number, projectId: string, currentProjectId: string) { return requestId === currentRequestId && projectId === currentProjectId; }

export default function SafetyPage({ params }: { params: { id: string } }) {
  const [status, setStatus] = useState<SafetyStatus | null>(null); const [snapshots, setSnapshots] = useState<Snapshot[]>([]);
  const [loadedProjectId, setLoadedProjectId] = useState<string | null>(null);
  const [snapshotsExpanded, setSnapshotsExpanded] = useState(false);
  const [snapshotFilter, setSnapshotFilter] = useState<"all" | "baseline">("all");
  const [snapshotTypeFilter, setSnapshotTypeFilter] = useState("all");
  const [busy, setBusy] = useState(false); const [error, setError] = useState(""); const [message, setMessage] = useState("");
  const [errorRetryAction, setErrorRetryAction] = useState<"load" | "download">("load");
  const [activeAction, setActiveAction] = useState<"download" | "checkpoint" | "import" | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const requestSequence = useRef(0); const actionSequence = useRef(0); const currentProjectId = useRef(params.id);
  const actionLock = useRef<{ projectId: string; actionId: number } | null>(null);
  currentProjectId.current = params.id;
  const beginAction = (projectId: string) => {
    if (actionLock.current?.projectId === projectId) return null;
    if (actionLock.current) actionLock.current = null;
    const lock = { projectId, actionId: ++actionSequence.current };
    actionLock.current = lock;
    return lock;
  };
  const releaseAction = (lock: { projectId: string; actionId: number }) => {
    if (actionLock.current === lock) actionLock.current = null;
  };
  const load = async () => {
    const projectId = params.id;
    const requestId = ++requestSequence.current;
    setSnapshotsExpanded(false); setSnapshotFilter("all"); setSnapshotTypeFilter("all");
    setError(""); setErrorRetryAction("load");
    try {
      const [safety, history] = await Promise.all([api(`/projects/${projectId}/backup/status`) as Promise<SafetyStatus>, api(`/projects/${projectId}/snapshots`) as Promise<Snapshot[]>]);
      if (!isCurrentSafetyRequest(requestId, requestSequence.current, projectId, currentProjectId.current)) return;
      setStatus(safety); setSnapshots(history || []); setLoadedProjectId(projectId);
    } catch (reason) {
      if (!isCurrentSafetyRequest(requestId, requestSequence.current, projectId, currentProjectId.current)) return;
      setStatus(null); setSnapshots([]); setError(reason instanceof ApiError ? reason.message : "无法读取作品安全状态"); setErrorRetryAction("load"); setLoadedProjectId(projectId);
    }
  };
  useEffect(() => {
    actionSequence.current += 1;
    if (actionLock.current?.projectId !== params.id) actionLock.current = null;
    setBusy(false);
    setActiveAction(null);
    setStatus(null); setSnapshots([]); setSnapshotsExpanded(false); setSnapshotFilter("all"); setLoadedProjectId(null); setMessage("");
    void load();
    return () => {
      requestSequence.current += 1;
      actionSequence.current += 1;
      if (actionLock.current?.projectId === params.id) actionLock.current = null;
    };
  }, [params.id]);
  const download = async () => {
    const projectId = params.id;
    const lock = beginAction(projectId);
    if (!lock) return;
    const actionId = lock.actionId;
    const isCurrentAction = () => isCurrentSafetyRequest(actionId, actionSequence.current, projectId, currentProjectId.current);
    setBusy(true); setActiveAction("download"); setError(""); setErrorRetryAction("load"); setMessage("");
    try {
      const response = await fetch(`${apiUrl}/projects/${projectId}/backup/export`);
      if (!isCurrentAction()) return;
      if (!response.ok) throw new Error("备份导出失败");
      const blob = await response.blob();
      if (!isCurrentAction()) return;
      const url = URL.createObjectURL(blob); const anchor = document.createElement("a");
      anchor.href = url; anchor.download = `小说备份-${safeSafetyProjectId(projectId)}-${new Date().toISOString().slice(0, 10)}.json`; document.body.appendChild(anchor); anchor.click(); anchor.remove(); window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      if (isCurrentAction()) setMessage("备份已下载到本机。建议保存在云盘或移动硬盘中。");
    } catch (reason) {
      if (isCurrentAction()) { setError(reason instanceof Error ? reason.message : "备份导出失败"); setErrorRetryAction("download"); }
    } finally {
      const current = isCurrentAction(); releaseAction(lock);
      if (current) { setBusy(false); setActiveAction(null); }
    }
  };
  const checkpoint = async () => {
    const projectId = params.id;
    const lock = beginAction(projectId);
    if (!lock) return;
    const actionId = lock.actionId;
    const isCurrentAction = () => isCurrentSafetyRequest(actionId, actionSequence.current, projectId, currentProjectId.current);
    setBusy(true); setActiveAction("checkpoint"); setError(""); setErrorRetryAction("load"); setMessage("");
    try {
      await api(`/projects/${projectId}/snapshots`, { method: "POST", body: JSON.stringify({ snapshot_type: "BASELINE" }) });
      if (!isCurrentAction()) return;
      setMessage("当前作品状态已记为恢复点。" ); await load();
    } catch (reason) {
      if (isCurrentAction()) { setError(`${reason instanceof ApiError ? reason.message : "无法创建恢复点"}。请刷新快照确认请求是否已完成，避免重复记录恢复点。`); setErrorRetryAction("load"); }
    } finally {
      const current = isCurrentAction(); releaseAction(lock);
      if (current) { setBusy(false); setActiveAction(null); }
    }
  };
  const importBackup = async (event: ChangeEvent<HTMLInputElement>) => {
    const projectId = params.id; const file = event.target.files?.[0]; event.target.value = "";
    if (!file || !window.confirm("导入会创建一份新的小说副本，不会覆盖当前作品。要继续吗？")) return;
    const lock = beginAction(projectId);
    if (!lock) return;
    const actionId = lock.actionId;
    const isCurrentAction = () => isCurrentSafetyRequest(actionId, actionSequence.current, projectId, currentProjectId.current);
    setBusy(true); setActiveAction("import"); setError(""); setErrorRetryAction("load"); setMessage("");
    try {
      const archive = JSON.parse(await file.text());
      const result = await api("/projects/import", { method: "POST", body: JSON.stringify({ archive, name: `${archive.project_name || "导入的小说"}（恢复副本）` }) }) as any;
      if (!isCurrentAction()) return;
      setMessage("恢复副本已创建，正在打开它。" ); window.location.href = `/projects/${result.project.id}`;
    } catch (reason) {
      if (isCurrentAction()) { setError(`${reason instanceof ApiError ? reason.message : "导入失败，请确认选择的是平台备份文件"}。请检查小说库是否已出现恢复副本，确认后再决定是否重新导入。`); setErrorRetryAction("load"); }
    } finally {
      const current = isCurrentAction(); releaseAction(lock);
      if (current) { setBusy(false); setActiveAction(null); }
    }
  };
  if (loadedProjectId !== params.id || (!status && !error)) return <LoadingState />;
  const snapshotTypes = Array.from(new Set(snapshots.map((snapshot) => snapshot.snapshot_type))).sort();
  const filteredSnapshots = snapshots.filter((snapshot) =>
    (snapshotFilter !== "baseline" || snapshot.snapshot_type === "BASELINE")
    && (snapshotTypeFilter === "all" || snapshot.snapshot_type === snapshotTypeFilter));
  const selectSnapshotFilter = (filter: "all" | "baseline") => {
    setSnapshotFilter(filter);
    if (filter === "all") setSnapshotTypeFilter("all");
    setSnapshotsExpanded(false);
  };
  const selectSnapshotTypeFilter = (type: string) => {
    setSnapshotTypeFilter(type);
    setSnapshotsExpanded(false);
  };
  const emptySnapshotMessage = snapshotTypeFilter !== "all"
    ? `当前没有“${snapshotTypeLabel(snapshotTypeFilter)}”类型的快照。`
    : snapshotFilter === "baseline" ? "当前没有作品恢复点。" : "当前筛选下没有状态快照。";
  const actionStatusMessage = activeAction === "download" ? "正在导出备份…" : activeAction === "checkpoint" ? "正在记录恢复点…" : activeAction === "import" ? "正在导入备份…" : null;
  return <main className="stack safety-page"><PageHeader title="小说安全" description="把作品保存成可带走的副本，导入时也不会覆盖当前小说。" action={<button className="secondary" onClick={() => void load()} disabled={busy}><RotateCcw size={15} />刷新状态</button>} />
    {error && <ErrorState message={error} retryLabel={errorRetryAction === "download" ? "重新下载" : "重新加载"} retry={errorRetryAction === "download" ? () => void download() : () => void load()} />}{actionStatusMessage && <p className="muted" role="status">{actionStatusMessage}</p>}{message && <div role="status" className="success-state"><CheckCircle2 size={16} />{message}</div>}
    <section className="safety-hero"><div className="safety-hero-icon"><ShieldCheck size={25} /></div><div><p className="eyebrow">LOCAL & PRIVATE</p><h2>你的小说留在本机</h2><p>{status?.message || "导出的备份不包含模型密钥。"}</p></div><StatusBadge value={status ? status.safe ? "安全" : "需要检查" : "状态未知"} /></section>
    <section className="safety-actions"><SectionCard title="保存一份备份" description="包含整本规划、人物、世界设定、研究资料、章节正文和写作规则。"><div className="safety-action-row"><div><strong>下载项目备份</strong><p>生成一个可以放进云盘、移动硬盘或另一台电脑的小说文件。</p></div><button onClick={download} disabled={busy}><Download size={16} />{activeAction === "download" ? "正在导出…" : "下载备份"}</button></div></SectionCard><SectionCard title="从备份恢复" description="会创建新的小说副本，当前作品不会被替换。"><div className="safety-action-row"><div><strong>导入小说备份</strong><p>选择之前下载的 `.json` 备份文件，恢复后可以继续写作。</p></div><input ref={inputRef} type="file" accept=".json,application/json" hidden onChange={importBackup} /><button className="secondary" onClick={() => inputRef.current?.click()} disabled={busy}><Upload size={16} />{activeAction === "import" ? "正在导入…" : "选择备份文件"}</button></div></SectionCard></section>
    <SectionCard title="状态快照" description="快照记录不同操作前后的作品状态；可在这里记录作者恢复点并查看历史快照。"><div className="checkpoint-toolbar"><div><strong>{status?.snapshot_count ?? "—"}</strong><span> 个快照</span><small>最近一次：{status ? dateText(status.last_snapshot_at) : "暂不可用"}</small><small>当前恢复点：{status?.current_checkpoint === true ? "已有" : status?.current_checkpoint === false ? "尚无" : "状态未知"}</small></div><button className="secondary" onClick={checkpoint} disabled={busy}><FileCheck2 size={16} />{activeAction === "checkpoint" ? "正在记录…" : "记录当前状态"}</button></div>{snapshots.length ? <><div style={{ display: "flex", flexWrap: "wrap", gap: 12, alignItems: "end" }}><div className="filter-chips" role="group" aria-label="筛选状态快照"><button type="button" className={snapshotFilter === "all" ? "active" : "secondary"} aria-pressed={snapshotFilter === "all"} onClick={() => selectSnapshotFilter("all")}>全部</button><button type="button" className={snapshotFilter === "baseline" ? "active" : "secondary"} aria-pressed={snapshotFilter === "baseline"} onClick={() => selectSnapshotFilter("baseline")}>作品恢复点</button></div><label className="field" style={{ minWidth: 0, flex: "1 1 220px", maxWidth: 360 }}><span>按快照类型筛选</span><select aria-label="按快照类型筛选" value={snapshotTypeFilter} onChange={(event) => selectSnapshotTypeFilter(event.target.value)}><option value="all">全部类型</option>{snapshotTypes.map((type) => <option key={type} value={type}>{snapshotTypeLabel(type)}</option>)}</select></label></div>{filteredSnapshots.length ? <><div id="recovery-snapshot-list" className="snapshot-list">{visibleSnapshots(filteredSnapshots, snapshotsExpanded).map((snapshot) => <div key={snapshot.id}><History size={15} /><div><strong>{snapshotTypeLabel(snapshot.snapshot_type)}</strong><small>{dateText(snapshot.created_at)}</small></div><StatusBadge value="已保存" /></div>)}</div>{filteredSnapshots.length > 8 && <button type="button" className="secondary" aria-expanded={snapshotsExpanded} aria-controls="recovery-snapshot-list" onClick={() => setSnapshotsExpanded((expanded) => !expanded)}>{snapshotsExpanded ? "收起较早的快照" : `展开较早的 ${filteredSnapshots.length - 8} 个快照`}</button>}</> : <p className="muted safety-empty">{emptySnapshotMessage}</p>}</> : status ? <p className="muted safety-empty">{status.snapshot_count > 0 ? "已有快照，但暂未读取到具体记录。请刷新核对。" : "还没有状态快照。下载备份时也会保留当前作品内容。"}</p> : <p className="muted safety-empty" role="status">无法读取快照列表，请重试刷新状态。</p>}</SectionCard>
    <section className="safety-note"><Archive size={18} /><div><strong>小建议</strong><p>每完成一卷、一次大改或一次满意的章节质量检查，就下载一次备份。恢复副本会出现在小说库中，原稿始终保留。</p></div></section>
  </main>;
}
