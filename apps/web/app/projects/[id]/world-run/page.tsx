"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Pause, Play, PlayCircle, RefreshCw, RotateCcw } from "lucide-react";
import { api } from "../../../lib";
import { EmptyState, ErrorState, LoadingState, PageHeader, SectionCard, StatusBadge } from "../../../../components/ui/primitives";

type AutonomyRun = { id: string; status: string; scene_budget: number; committed_scene_count?: number; stop_reason?: string; active?: boolean };
type WorldRunMutationLock = { projectId: string; requestId: number };

function advanceRequestPayload(run: Pick<AutonomyRun, "id" | "committed_scene_count">) {
  return { max_scenes: 1, idempotency_key: `ui-${run.id}`, request_offset: run.committed_scene_count ?? 0 };
}

function committedSceneSummary(count = 0) {
  return count > 0
    ? { title: `已提交 ${count} 场`, description: "场景已写入正式世界。可以继续推进下一场，或先从导演台推演后续候选方案。" }
    : { title: "等待推进", description: "推进后会在这里显示已提交场景；可从导演台先推演候选方案。" };
}

function worldRunStopReasonMessage(stopReason?: string) {
  if (!stopReason) return "运行边界由章节任务和连续性验证控制。";
  const messages: Record<string, string> = {
    AUTONOMY_BASELINE_CHANGED: "正式世界状态已变化，当前运行基于旧状态。请刷新状态并创建新的运行后再推进。",
    AUTONOMY_SCENE_FAILED: "推进场景时遇到问题。请查看运行记录中的失败步骤，处理后再恢复。",
    AUTONOMY_AUTHOR_INTERVENTION_REQUIRED: "后续剧情需要作者作出选择。请先在导演台处理待选方案，再继续运行。",
    CANCELLED: "世界运行已取消。",
    CHARACTER_DECISION_REJECTED: "角色行动未通过当前场景约束。请检查角色行动与场景目标，再重新推演。",
    CHAPTER_FORBIDDEN_EVENT_DETECTED: "场景触发了章节任务中的禁止事件，未能继续提交。请调整导演方向或章节任务。",
    CHAPTER_TASK_CONTRACT_FAILED: "场景未满足章节任务要求。请查看任务检查结果并调整后再推进。",
    CHAPTER_TASK_FINGERPRINT_INVALID: "章节任务校验信息已失效。请刷新章节任务后重新创建运行。",
    EMPTY_PERFORMANCE: "本场没有产生有效行动。请检查场景参与角色和章节任务后重试。",
    INSUFFICIENT_ACTIVE_PARTICIPANTS: "当前没有足够的活跃角色继续本场。请检查场景参与角色后再推进。",
    NO_RUNNABLE_SCENE_PARTICIPANT: "当前没有可参与场景的角色。请检查章节任务中的人物安排。",
    NO_VALID_DIRECTOR_CANDIDATE: "当前没有通过约束检查的后续场景方案。请在导演台调整剧情方向后再试。",
    PERFORMANCE_NOT_RUNNABLE: "当前场景暂时无法继续。请刷新运行状态并检查运行记录。",
    SCENE_BUDGET_REACHED: "已达到本次运行的场景预算。",
    STAGNATION_GUARD: "近期场景没有推动世界状态变化，运行已暂停。请调整剧情方向后再继续。",
    STATE_DELTA_REJECTED: "世界状态变更未通过验证，运行已暂停。请检查连续性验证结果后再处理。",
    TURN_LIMIT: "本场已达到回合上限。请检查当前场景结果，再决定是否继续运行。",
    USER_PAUSED: "世界运行已由作者暂停。",
    WORLD_INFORMATION_MISSING: "世界判定缺少必要信息。请先补齐待确认的世界事实，再恢复运行。",
    WORLD_RESOLUTION_REJECTED: "世界状态判定未通过。请检查判定依据和连续性要求后再处理。",
  };
  return Object.prototype.hasOwnProperty.call(messages, stopReason)
    ? messages[stopReason]
    : "运行已暂停或停止。请刷新状态并查看运行记录，确认下一步操作。";
}

export default function WorldRunPage({ params }: { params: { id: string } }) {
  const [storedRun, setRun] = useState<AutonomyRun>(); const [runProjectId, setRunProjectId] = useState<string>(); const [busy, setBusy] = useState(false); const [activeActionKind, setActiveActionKind] = useState<"create" | "advance" | "pause" | "resume" | null>(null); const [loading, setLoading] = useState(true); const [loadedProjectId, setLoadedProjectId] = useState<string>(); const [runStateUnknown, setRunStateUnknown] = useState(false); const [message, setMessage] = useState(""); const [error, setError] = useState(""); const [sceneBudget, setSceneBudget] = useState("3");
  const loadRequest = useRef(0); const loadController = useRef<AbortController | null>(null); const currentProjectId = useRef(params.id);
  const mutationLock = useRef<WorldRunMutationLock | null>(null);
  const acquireMutationLock = (projectId: string, requestId: number) => {
    if (mutationLock.current?.projectId === projectId && mutationLock.current.requestId === requestId) return null;
    const lock = { projectId, requestId };
    mutationLock.current = lock;
    return lock;
  };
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
      setRun(undefined); setRunStateUnknown(true); setError("无法读取世界运行状态，请刷新后重试。");
    } finally {
      if (requestId === loadRequest.current && projectId === currentProjectId.current) { setLoadedProjectId(projectId); setLoading(false); if (loadController.current === controller) loadController.current = null; }
    }
  };
  useEffect(() => { void load(); return () => { loadRequest.current += 1; loadController.current?.abort(); loadController.current = null; }; }, [params.id]);
  async function create() { const budget = Number(sceneBudget); if (!Number.isInteger(budget) || budget < 1 || budget > 100) return; const projectId = params.id; const requestId = loadRequest.current; const lock = acquireMutationLock(projectId, requestId); if (!lock) return; setBusy(true); setActiveActionKind("create"); setError(""); setMessage(""); try { const next = await api(`/projects/${projectId}/autonomy/runs`, { method: "POST", body: JSON.stringify({ scene_budget: budget, max_turns_per_scene: 6, performance_mode: "HEURISTIC", resolver_mode: "HEURISTIC", idempotency_key: `ui-${Date.now()}` }) }) as AutonomyRun; if (requestId !== loadRequest.current || projectId !== currentProjectId.current) return; setRun(next); setRunProjectId(projectId); setMessage("世界运行已创建，可以开始推进第一场。 "); } catch { if (requestId === loadRequest.current && projectId === currentProjectId.current) { setRunStateUnknown(true); setError("无法确认世界运行是否已创建，请刷新状态。"); } } finally { if (mutationLock.current === lock) mutationLock.current = null; if (requestId === loadRequest.current && projectId === currentProjectId.current) { setBusy(false); setActiveActionKind(null); } } }
  async function action(kind: "advance" | "pause" | "resume") { if (!run) return; const projectId = params.id; const requestId = loadRequest.current; const lock = acquireMutationLock(projectId, requestId); if (!lock) return; setBusy(true); setActiveActionKind(kind); setError(""); setMessage(""); try { const next = kind === "advance" ? (await api(`/projects/${projectId}/autonomy/runs/${run.id}/advance`, { method: "POST", body: JSON.stringify(advanceRequestPayload(run)) }) as { run: AutonomyRun }).run : await api(`/projects/${projectId}/autonomy/runs/${run.id}/${kind}`, { method: "POST", body: kind === "pause" ? JSON.stringify({ reason: "USER_PAUSED" }) : undefined }) as AutonomyRun; if (requestId !== loadRequest.current || projectId !== currentProjectId.current) return; setRun(next); setRunProjectId(projectId); setMessage(kind === "advance" ? "已推进一场并更新正式世界。" : kind === "pause" ? "世界运行已暂停。" : "世界运行已恢复。"); } catch { if (requestId === loadRequest.current && projectId === currentProjectId.current) { setRun(undefined); setRunStateUnknown(true); setError("无法确认运行操作结果，请刷新状态。"); } } finally { if (mutationLock.current === lock) mutationLock.current = null; if (requestId === loadRequest.current && projectId === currentProjectId.current) { setBusy(false); setActiveActionKind(null); } } }
  if (loadedProjectId !== params.id || loading && !run) return <LoadingState />;
  const sceneSummary = committedSceneSummary(run?.committed_scene_count ?? 0);
  const actionStatusMessage = activeActionKind === "advance"
    ? "正在推进一场…"
    : activeActionKind === "pause"
      ? "正在暂停世界运行…"
      : activeActionKind === "resume"
        ? "正在恢复世界运行…"
        : null;
  const sceneBudgetNumber = Number(sceneBudget);
  const sceneBudgetValid = Number.isInteger(sceneBudgetNumber) && sceneBudgetNumber >= 1 && sceneBudgetNumber <= 100;
  return <main className="stack"><PageHeader title="世界运行" description="在已审批的章节任务边界内推进正式场景。这里的每次推进都会写入世界历史。" action={<div className="row">{run && <StatusBadge value={run.status} />}<button className="secondary" onClick={() => void load()} disabled={loading || busy}><RefreshCw size={15} />刷新状态</button></div>} />{error && <ErrorState message={error} retry={() => { void load(); }} />}{actionStatusMessage && <p role="status" className="muted">{actionStatusMessage}</p>}{message && <div role="status" className="success-state">{message}</div>}{!run && !runStateUnknown ? <SectionCard title="尚未创建世界运行" description="创建后，系统会按场景预算推进正式世界；没有审批和锁定的章节任务时会安全停止。"><div className="form-grid"><label className="field"><span>本次场景预算</span><input type="number" min={1} max={100} step={1} value={sceneBudget} onChange={(event) => setSceneBudget(event.target.value)} aria-describedby="world-run-scene-budget-help" /><small id="world-run-scene-budget-help">每次运行可推进 1–100 场，默认 3 场。</small></label><button onClick={() => void create()} disabled={busy || !sceneBudgetValid}><PlayCircle size={16} />{busy ? "正在创建…" : "创建世界运行"}</button></div></SectionCard> : run ? <><SectionCard title="运行进度" aside={<StatusBadge value={run.status} />}><div className="run-metrics"><span>已提交场景：{run.committed_scene_count || 0}</span><span>场景预算：{run.scene_budget}</span></div><p className="muted">{worldRunStopReasonMessage(run.stop_reason)}</p>{run?.stop_reason === "AUTONOMY_AUTHOR_INTERVENTION_REQUIRED" && <Link className="button secondary" href={`/projects/${params.id}/director`}>打开导演台处理</Link>}<div className="row"><button onClick={() => void action("advance")} disabled={busy || run.status !== "RUNNING"}><Play size={15} />{activeActionKind === "advance" ? "正在推进…" : "推进一场"}</button>{run.status === "RUNNING" ? <button className="secondary" onClick={() => void action("pause")} disabled={busy}><Pause size={15} />{activeActionKind === "pause" ? "正在暂停…" : "暂停"}</button> : run.status === "PAUSED" ? <button className="secondary" onClick={() => void action("resume")} disabled={busy}><RotateCcw size={15} />{activeActionKind === "resume" ? "正在恢复…" : "恢复"}</button> : null}</div></SectionCard><EmptyState title={sceneSummary.title} description={sceneSummary.description} /></> : null}</main>;
}
