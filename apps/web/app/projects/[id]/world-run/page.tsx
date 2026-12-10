"use client";

import { useEffect, useRef, useState } from "react";
import { Pause, Play, PlayCircle, RefreshCw, RotateCcw } from "lucide-react";
import { api, ApiError } from "../../../lib";
import { EmptyState, ErrorState, LoadingState, PageHeader, SectionCard, StatusBadge } from "../../../../components/ui/primitives";

type AutonomyRun = { id: string; status: string; scene_budget: number; committed_scene_count?: number; stop_reason?: string; active?: boolean };

function advanceRequestPayload(run: Pick<AutonomyRun, "id" | "committed_scene_count">) {
  return { max_scenes: 1, idempotency_key: `ui-${run.id}`, request_offset: run.committed_scene_count ?? 0 };
}

function committedSceneSummary(count = 0) {
  return count > 0
    ? { title: `已提交 ${count} 场`, description: "场景已写入正式世界。可以继续推进下一场，或先从导演台推演后续候选方案。" }
    : { title: "等待推进", description: "推进后会在这里显示已提交场景；可从导演台先推演候选方案。" };
}

export default function WorldRunPage({ params }: { params: { id: string } }) {
  const [storedRun, setRun] = useState<AutonomyRun>(); const [runProjectId, setRunProjectId] = useState<string>(); const [busy, setBusy] = useState(false); const [activeActionKind, setActiveActionKind] = useState<"create" | "advance" | "pause" | "resume" | null>(null); const [loading, setLoading] = useState(true); const [loadedProjectId, setLoadedProjectId] = useState<string>(); const [runStateUnknown, setRunStateUnknown] = useState(false); const [message, setMessage] = useState(""); const [error, setError] = useState("");
  const loadRequest = useRef(0); const loadController = useRef<AbortController | null>(null); const currentProjectId = useRef(params.id);
  const run = runProjectId === params.id ? storedRun : undefined;
  const load = async () => {
    const projectId = params.id;
    currentProjectId.current = projectId;
    const requestId = ++loadRequest.current;
    loadController.current?.abort();
    const controller = new AbortController();
    loadController.current = controller;
    setLoading(true); setBusy(false); setActiveActionKind(null); setRunStateUnknown(false); setError(""); setMessage(""); setRun(undefined); setRunProjectId(projectId);
    try {
      const items = await api(`/projects/${projectId}/autonomy/runs`, { signal: controller.signal });
      if (requestId !== loadRequest.current || projectId !== currentProjectId.current) return;
      setRun((items as AutonomyRun[]).find((item) => item.active || ["RUNNING", "PAUSED"].includes(item.status)));
    } catch (reason: unknown) {
      if (controller.signal.aborted || requestId !== loadRequest.current || projectId !== currentProjectId.current) return;
      setRun(undefined); setRunStateUnknown(true); setError(reason instanceof ApiError ? reason.message : "无法读取世界运行状态。");
    } finally {
      if (requestId === loadRequest.current && projectId === currentProjectId.current) { setLoadedProjectId(projectId); setLoading(false); if (loadController.current === controller) loadController.current = null; }
    }
  };
  useEffect(() => { void load(); return () => { loadRequest.current += 1; loadController.current?.abort(); loadController.current = null; }; }, [params.id]);
  async function create() { const projectId = params.id; const requestId = loadRequest.current; setBusy(true); setActiveActionKind("create"); setError(""); setMessage(""); try { const next = await api(`/projects/${projectId}/autonomy/runs`, { method: "POST", body: JSON.stringify({ scene_budget: 3, max_turns_per_scene: 6, performance_mode: "HEURISTIC", resolver_mode: "HEURISTIC", idempotency_key: `ui-${Date.now()}` }) }) as AutonomyRun; if (requestId !== loadRequest.current || projectId !== currentProjectId.current) return; setRun(next); setRunProjectId(projectId); setMessage("世界运行已创建，可以开始推进第一场。 "); } catch (reason) { if (requestId === loadRequest.current && projectId === currentProjectId.current) { setRunStateUnknown(true); setError(reason instanceof ApiError ? reason.message : "无法确认世界运行是否已创建，请刷新状态。"); } } finally { if (requestId === loadRequest.current && projectId === currentProjectId.current) { setBusy(false); setActiveActionKind(null); } } }
  async function action(kind: "advance" | "pause" | "resume") { if (!run) return; const projectId = params.id; const requestId = loadRequest.current; setBusy(true); setActiveActionKind(kind); setError(""); setMessage(""); try { const next = kind === "advance" ? (await api(`/projects/${projectId}/autonomy/runs/${run.id}/advance`, { method: "POST", body: JSON.stringify(advanceRequestPayload(run)) }) as { run: AutonomyRun }).run : await api(`/projects/${projectId}/autonomy/runs/${run.id}/${kind}`, { method: "POST", body: kind === "pause" ? JSON.stringify({ reason: "USER_PAUSED" }) : undefined }) as AutonomyRun; if (requestId !== loadRequest.current || projectId !== currentProjectId.current) return; setRun(next); setRunProjectId(projectId); setMessage(kind === "advance" ? "已推进一场并更新正式世界。" : kind === "pause" ? "世界运行已暂停。" : "世界运行已恢复。"); } catch (reason) { if (requestId === loadRequest.current && projectId === currentProjectId.current) { setRun(undefined); setRunStateUnknown(true); setError(reason instanceof ApiError ? reason.message : "运行操作失败。 "); } } finally { if (requestId === loadRequest.current && projectId === currentProjectId.current) { setBusy(false); setActiveActionKind(null); } } }
  if (loadedProjectId !== params.id || loading && !run) return <LoadingState />;
  const sceneSummary = committedSceneSummary(run?.committed_scene_count ?? 0);
  const actionStatusMessage = activeActionKind === "advance"
    ? "正在推进一场…"
    : activeActionKind === "pause"
      ? "正在暂停世界运行…"
      : activeActionKind === "resume"
        ? "正在恢复世界运行…"
        : null;
  return <main className="stack"><PageHeader title="世界运行" description="在已审批的章节任务边界内推进正式场景。这里的每次推进都会写入世界历史。" action={<div className="row">{run && <StatusBadge value={run.status} />}<button className="secondary" onClick={() => void load()} disabled={loading || busy}><RefreshCw size={15} />刷新状态</button></div>} />{error && <ErrorState message={error} retry={() => { void load(); }} />}{actionStatusMessage && <p role="status" className="muted">{actionStatusMessage}</p>}{message && <div className="success-state">{message}</div>}{!run && !runStateUnknown ? <SectionCard title="尚未创建世界运行" description="创建后，系统会按场景预算推进正式世界；没有审批和锁定的章节任务时会安全停止。"><button onClick={() => void create()} disabled={busy}><PlayCircle size={16} />{busy ? "正在创建…" : "创建世界运行"}</button></SectionCard> : run ? <><SectionCard title="运行进度" aside={<StatusBadge value={run.status} />}><div className="run-metrics"><span>已提交场景：{run.committed_scene_count || 0}</span><span>场景预算：{run.scene_budget}</span></div><p className="muted">{run.stop_reason || "运行边界由章节任务和连续性验证控制。"}</p><div className="row"><button onClick={() => void action("advance")} disabled={busy || run.status !== "RUNNING"}><Play size={15} />{activeActionKind === "advance" ? "正在推进…" : "推进一场"}</button>{run.status === "RUNNING" ? <button className="secondary" onClick={() => void action("pause")} disabled={busy}><Pause size={15} />{activeActionKind === "pause" ? "正在暂停…" : "暂停"}</button> : run.status === "PAUSED" ? <button className="secondary" onClick={() => void action("resume")} disabled={busy}><RotateCcw size={15} />{activeActionKind === "resume" ? "正在恢复…" : "恢复"}</button> : null}</div></SectionCard><EmptyState title={sceneSummary.title} description={sceneSummary.description} /></> : null}</main>;
}
