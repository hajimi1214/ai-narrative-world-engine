"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Bot, CheckCircle2, ClipboardList, Pause, Play, PlayCircle, RotateCcw, XCircle } from "lucide-react";
import { api } from "../../../lib";
import { DeveloperData, EmptyState, ErrorState, PageHeader, SectionCard, StatusBadge } from "../../../../components/ui/primitives";

type Run = { context_summary: Record<string, unknown>; proposal: { id: string; participants: string[]; status: string; title?: string }; validation_report: { valid: boolean; issues: unknown[] } };
type AutonomyRun = { id: string; status: string; scene_budget: number; committed_scene_count?: number; stop_reason?: string; active?: boolean };
type AutonomyAction = "create" | "advance" | "pause" | "resume";
type SceneAction = "dry-run" | "simulate-rule" | "simulate-ai" | "approve" | "reject" | "create-heuristic" | "create-ai" | "step" | "resolve-heuristic" | "resolve-ai";
const taskItemsText = (items: unknown) => Array.isArray(items) && items.length
  ? items.map((item) => typeof item === "string" ? item : JSON.stringify(item) ?? String(item)).join("；")
  : "未指定";
function isCurrentDirectorProject(requestId: number, currentRequestId: number, projectId: string, currentProjectId: string) { return requestId === currentRequestId && projectId === currentProjectId; }
function isCurrentDirectorAction(projectId: string, currentProjectId: string, revision: number, currentRevision: number) { return projectId === currentProjectId && revision === currentRevision; }

export default function DirectorPage({ params }: { params: { id: string } }) {
  const [overview, setOverview] = useState<any>();
  const [nextChapter, setNextChapter] = useState<any>();
  const [nextChapterLoadState, setNextChapterLoadState] = useState<{ projectId: string; status: "loading" | "ready" | "failed" }>({ projectId: "", status: "loading" });
  const [nextChapterRetry, setNextChapterRetry] = useState(0);
  const [directorProjectId, setDirectorProjectId] = useState<string | null>(null);
  const [run, setRun] = useState<Run>();
  const [characterId, setCharacterId] = useState("");
  const [characterRun, setCharacterRun] = useState<any>();
  const [performance, setPerformance] = useState<any>();
  const [message, setMessage] = useState(""); const [autonomyState, setAutonomyState] = useState<{ projectId: string; value?: AutonomyRun }>({ projectId: "" }); const [busy, setBusy] = useState(false); const [activeAutonomyAction, setActiveAutonomyAction] = useState<AutonomyAction | null>(null); const [error, setError] = useState("");
  const [autonomyLoadState, setAutonomyLoadState] = useState<{ projectId: string; status: "loading" | "ready" | "failed" }>({ projectId: "", status: "loading" });
  const [autonomyRetry, setAutonomyRetry] = useState(0);
  const projectIdRef = useRef(params.id);
  projectIdRef.current = params.id;
  const autonomyRequestSequence = useRef(0);
  const autonomyController = useRef<AbortController | null>(null);
  const autonomyActionRevision = useRef(0);
  const directorRequestSequence = useRef(0);
  const nextChapterRequestSequence = useRef(0);
  const nextChapterController = useRef<AbortController | null>(null);
  const sceneActionRevision = useRef(0);
  const sceneActionRef = useRef<SceneAction | null>(null);
  const [sceneAction, setSceneAction] = useState<SceneAction | null>(null);
  const autonomy = autonomyState.projectId === params.id ? autonomyState.value : undefined;
  const autonomyLoadStatus = autonomyLoadState.projectId === params.id ? autonomyLoadState.status : "loading";
  const nextChapterLoadStatus = nextChapterLoadState.projectId === params.id ? nextChapterLoadState.status : "loading";

  const directorLoaded = directorProjectId === params.id;
  useEffect(() => {
    const projectId = params.id;
    const requestId = ++directorRequestSequence.current;
    const controller = new AbortController();
    setDirectorProjectId(null);
    setOverview(undefined); setRun(undefined); setCharacterId(""); setCharacterRun(undefined); setPerformance(undefined); setMessage(""); setError("");
    sceneActionRevision.current += 1; sceneActionRef.current = null; setSceneAction(null);
    void api(`/projects/${projectId}/snapshot`, { signal: controller.signal }).then((overviewValue) => {
      if (controller.signal.aborted || !isCurrentDirectorProject(requestId, directorRequestSequence.current, projectId, projectIdRef.current)) return;
      setOverview(overviewValue); setDirectorProjectId(projectId);
    }).catch(() => {
      if (controller.signal.aborted || !isCurrentDirectorProject(requestId, directorRequestSequence.current, projectId, projectIdRef.current)) return;
      setDirectorProjectId(projectId); setError("暂时无法读取导演台上下文，请刷新后重试。");
    });
    return () => { controller.abort(); if (directorRequestSequence.current === requestId) directorRequestSequence.current += 1; };
  }, [params.id]);
  useEffect(() => {
    const projectId = params.id;
    const requestId = ++nextChapterRequestSequence.current;
    nextChapterController.current?.abort();
    const controller = new AbortController();
    nextChapterController.current = controller;
    setNextChapter(undefined);
    setNextChapterLoadState({ projectId, status: "loading" });

    void api(`/projects/${projectId}/long-form/next`, { signal: controller.signal })
      .then((value) => {
        if (controller.signal.aborted || !isCurrentDirectorProject(requestId, nextChapterRequestSequence.current, projectId, projectIdRef.current)) return;
        setNextChapter(value);
        setNextChapterLoadState({ projectId, status: "ready" });
      })
      .catch(() => {
        if (controller.signal.aborted || !isCurrentDirectorProject(requestId, nextChapterRequestSequence.current, projectId, projectIdRef.current)) return;
        setNextChapter(undefined);
        setNextChapterLoadState({ projectId, status: "failed" });
      });

    return () => {
      controller.abort();
      if (nextChapterRequestSequence.current === requestId) nextChapterRequestSequence.current += 1;
      if (nextChapterController.current === controller) nextChapterController.current = null;
    };
  }, [params.id, nextChapterRetry]);
  function retryNextChapterLoad() {
    setNextChapterLoadState({ projectId: params.id, status: "loading" });
    setNextChapterRetry((value) => value + 1);
  }
  useEffect(() => {
    const projectId = params.id;
    const requestId = ++autonomyRequestSequence.current;
    const controller = new AbortController();
    autonomyController.current?.abort();
    autonomyController.current = controller;
    autonomyActionRevision.current += 1;
    setBusy(false);
    setActiveAutonomyAction(null);
    setAutonomyState({ projectId });
    setAutonomyLoadState({ projectId, status: "loading" });

    void api(`/projects/${projectId}/autonomy/runs`, { signal: controller.signal })
      .then((items: unknown) => {
        if (controller.signal.aborted || requestId !== autonomyRequestSequence.current || projectIdRef.current !== projectId) return;
        if (!Array.isArray(items)) throw new Error("Invalid autonomy run list");
        const active = (items as AutonomyRun[]).find((item) => item.active === true || ["RUNNING", "PAUSED"].includes(item.status));
        setAutonomyState({ projectId, value: active });
        setAutonomyLoadState({ projectId, status: "ready" });
      })
      .catch(() => {
        if (controller.signal.aborted || requestId !== autonomyRequestSequence.current || projectIdRef.current !== projectId) return;
        setAutonomyState({ projectId });
        setAutonomyLoadState({ projectId, status: "failed" });
      });

    return () => {
      controller.abort();
      if (autonomyRequestSequence.current === requestId) autonomyRequestSequence.current += 1;
      if (autonomyController.current === controller) autonomyController.current = null;
    };
  }, [params.id, autonomyRetry]);
  function updateAutonomy(projectId: string, value: AutonomyRun) {
    if (projectIdRef.current !== projectId) return;
    setAutonomyState({ projectId, value });
    setAutonomyLoadState({ projectId, status: "ready" });
  }
  function retryAutonomyLoad() {
    setAutonomyLoadState({ projectId: params.id, status: "loading" });
    setAutonomyRetry((value) => value + 1);
  }
  async function runSceneAction(action: SceneAction, operation: () => Promise<void>) {
    if (sceneActionRef.current || busy) return;
    const projectId = params.id;
    const revision = sceneActionRevision.current;
    sceneActionRef.current = action;
    setSceneAction(action);
    setError("");
    try { await operation(); }
    catch (reason) { if (isCurrentDirectorAction(projectId, projectIdRef.current, revision, sceneActionRevision.current)) setError(reason instanceof Error ? reason.message : "导演台操作失败。"); }
    finally {
      if (isCurrentDirectorAction(projectId, projectIdRef.current, revision, sceneActionRevision.current) && sceneActionRef.current === action) {
        sceneActionRef.current = null;
        setSceneAction(null);
      }
    }
  }
  const sceneActionLabel = (action: SceneAction, label: string, pending: string) => sceneAction === action ? pending : label;
  async function dryRun() { if (nextChapterLoadStatus !== "ready") return; const projectId = params.id; const revision = sceneActionRevision.current; await runSceneAction("dry-run", async () => { const result = await api(`/projects/${projectId}/director/dry-run`, { method: "POST" }) as Run; if (!isCurrentDirectorAction(projectId, projectIdRef.current, revision, sceneActionRevision.current)) return; setRun(result); setCharacterId(result.proposal.participants[0] || ""); setCharacterRun(undefined); }); }
  async function simulate(ai: boolean) { if (!run || !characterId) return; const projectId = params.id; const revision = sceneActionRevision.current; const action = ai ? "simulate-ai" : "simulate-rule"; const proposalId = run.proposal.id; const selectedCharacterId = characterId; await runSceneAction(action, async () => { const result = await api(`/projects/${projectId}/director/proposals/${proposalId}/characters/${selectedCharacterId}/${ai ? "ai-dry-run" : "dry-run"}`, { method: "POST" }); if (isCurrentDirectorAction(projectId, projectIdRef.current, revision, sceneActionRevision.current)) setCharacterRun(result); }); }
  async function transition(action: "approve" | "reject") { if (!run) return; const projectId = params.id; const revision = sceneActionRevision.current; const proposalId = run.proposal.id; await runSceneAction(action, async () => { const result = await api(`/projects/${projectId}/director/proposals/${proposalId}/${action}`, { method: "POST", body: action === "reject" ? JSON.stringify({ reason: "由导演台拒绝。" }) : undefined }); if (!isCurrentDirectorAction(projectId, projectIdRef.current, revision, sceneActionRevision.current)) return; setMessage(action === "approve" ? `提案已批准：${result.proposal.status}` : `提案已拒绝：${result.status}`); if (action === "approve") setRun({ ...run, proposal: result.proposal, validation_report: result.validation_report }); }); }
  async function createPerformance(mode: "HEURISTIC" | "LLM") { if (!run) return; const projectId = params.id; const revision = sceneActionRevision.current; const proposalId = run.proposal.id; const action = mode === "LLM" ? "create-ai" : "create-heuristic"; await runSceneAction(action, async () => { const result = await api(`/projects/${projectId}/director/proposals/${proposalId}/performances`, { method: "POST", body: JSON.stringify({ mode, max_turns: 6 }) }); if (isCurrentDirectorAction(projectId, projectIdRef.current, revision, sceneActionRevision.current)) setPerformance(result); }); }
  async function stepPerformance() { if (!performance) return; const projectId = params.id; const revision = sceneActionRevision.current; const performanceId = performance.id; await runSceneAction("step", async () => { const result = await api(`/projects/${projectId}/performances/${performanceId}/step`, { method: "POST" }); if (isCurrentDirectorAction(projectId, projectIdRef.current, revision, sceneActionRevision.current)) setPerformance(result.performance); }); }
  async function resolveWorld(mode: "HEURISTIC" | "LLM") { if (!performance) return; const projectId = params.id; const revision = sceneActionRevision.current; const performanceId = performance.id; const action = mode === "LLM" ? "resolve-ai" : "resolve-heuristic"; await runSceneAction(action, async () => { const result = await api(`/projects/${projectId}/performances/${performanceId}/world/resolve`, { method: "POST", body: JSON.stringify({ mode }) }); if (isCurrentDirectorAction(projectId, projectIdRef.current, revision, sceneActionRevision.current)) setPerformance(result.performance); }); }
  async function startAutonomy() {
    const projectId = params.id;
    const revision = ++autonomyActionRevision.current;
    setBusy(true); setActiveAutonomyAction("create"); setError("");
    try {
      const created = await api(`/projects/${projectId}/autonomy/runs`, { method: "POST", body: JSON.stringify({ scene_budget: 3, max_turns_per_scene: 6, performance_mode: "HEURISTIC", resolver_mode: "HEURISTIC", idempotency_key: `ui-${Date.now()}` }) }) as AutonomyRun;
      if (projectIdRef.current !== projectId || autonomyActionRevision.current !== revision) return;
      updateAutonomy(projectId, created);
      setMessage("自治运行已创建，使用“推进一场”开始写入正式历史。");
    } catch (reason) {
      if (projectIdRef.current !== projectId || autonomyActionRevision.current !== revision) return;
      setAutonomyState({ projectId });
      setAutonomyLoadState({ projectId, status: "failed" });
      setError(reason instanceof Error ? reason.message : "无法创建自治运行。");
    } finally {
      if (projectIdRef.current === projectId && autonomyActionRevision.current === revision) { setBusy(false); setActiveAutonomyAction(null); }
    }
  }
  async function advanceAutonomy() {
    if (!autonomy) return;
    const projectId = params.id;
    const revision = ++autonomyActionRevision.current;
    setBusy(true); setActiveAutonomyAction("advance");
    try {
      const result = await api(`/projects/${projectId}/autonomy/runs/${autonomy.id}/advance`, { method: "POST", body: JSON.stringify({ max_scenes: 1, idempotency_key: `ui-${autonomy.id}` }) }) as { run: AutonomyRun; steps: unknown[] };
      if (projectIdRef.current !== projectId || autonomyActionRevision.current !== revision) return;
      updateAutonomy(projectId, result.run);
      setMessage(`本次请求复用了 ${result.steps.length} 个步骤；运行状态已更新。`);
    } catch (reason) {
      if (projectIdRef.current === projectId && autonomyActionRevision.current === revision) setError(reason instanceof Error ? reason.message : "推进失败。");
    } finally {
      if (projectIdRef.current === projectId && autonomyActionRevision.current === revision) { setBusy(false); setActiveAutonomyAction(null); }
    }
  }
  async function pauseAutonomy() {
    if (!autonomy) return;
    const projectId = params.id;
    const revision = ++autonomyActionRevision.current;
    setBusy(true); setActiveAutonomyAction("pause");
    try {
      const paused = await api(`/projects/${projectId}/autonomy/runs/${autonomy.id}/pause`, { method: "POST", body: JSON.stringify({ reason: "USER_PAUSED" }) }) as AutonomyRun;
      if (projectIdRef.current !== projectId || autonomyActionRevision.current !== revision) return;
      updateAutonomy(projectId, paused);
      setMessage("自治运行已暂停。");
    } catch (reason) {
      if (projectIdRef.current === projectId && autonomyActionRevision.current === revision) setError(reason instanceof Error ? reason.message : "暂停失败。");
    } finally {
      if (projectIdRef.current === projectId && autonomyActionRevision.current === revision) { setBusy(false); setActiveAutonomyAction(null); }
    }
  }
  async function resumeAutonomy() {
    if (!autonomy) return;
    const projectId = params.id;
    const revision = ++autonomyActionRevision.current;
    setBusy(true); setActiveAutonomyAction("resume");
    try {
      const resumed = await api(`/projects/${projectId}/autonomy/runs/${autonomy.id}/resume`, { method: "POST" }) as AutonomyRun;
      if (projectIdRef.current !== projectId || autonomyActionRevision.current !== revision) return;
      updateAutonomy(projectId, resumed);
      setMessage("自治运行已恢复。");
    } catch (reason) {
      if (projectIdRef.current === projectId && autonomyActionRevision.current === revision) setError(reason instanceof Error ? reason.message : "恢复失败。");
    } finally {
      if (projectIdRef.current === projectId && autonomyActionRevision.current === revision) { setBusy(false); setActiveAutonomyAction(null); }
    }
  }
  const characterName = (id: string) => overview?.active_characters?.find((item: any) => item.id === id)?.name || id;
  const autonomyActionMessage = activeAutonomyAction === "create"
    ? "正在创建自治运行…"
    : activeAutonomyAction === "advance"
      ? "正在推进一场…"
      : activeAutonomyAction === "pause"
        ? "正在暂停自治运行…"
        : activeAutonomyAction === "resume"
          ? "正在恢复自治运行…"
          : null;

  if (!directorLoaded) return <main className="stack"><PageHeader title="导演台" description="正在切换并读取当前项目的导演上下文。" /><SectionCard><p className="muted" role="status">正在读取当前项目…</p></SectionCard></main>;
  return <main className="stack">
    <PageHeader title="导演台" description="推演下一场的候选方案。这里不会创建正式场景，也不会直接改写世界。" action={<button onClick={dryRun} disabled={busy || sceneAction !== null || nextChapterLoadStatus !== "ready"}><Play size={15} /> {sceneActionLabel("dry-run", "推演下一场", "正在推演…")}</button>} />
    {error && <ErrorState message={error} />}{message && <SectionCard><p>{message}</p></SectionCard>}
    <SectionCard title="下一章任务边界" description="导演候选必须服务于已审批并锁定的章节任务；角色 Agent 只能在这条边界内做决定。" aside={<Link className="text-action" href={`/projects/${params.id}/chapters`}>章节工作台 →</Link>}>
      {nextChapterLoadStatus === "loading" && <p className="muted" role="status" aria-live="polite">正在读取下一章任务…</p>}
      {nextChapterLoadStatus === "failed" && <p className="run-recovery" role="alert">暂时无法读取下一章任务。<button className="secondary" type="button" onClick={retryNextChapterLoad}>重试</button></p>}
      {nextChapterLoadStatus === "ready" && (!nextChapter?.task ? <div className="compact-empty"><ClipboardList size={18} /><strong>{nextChapter?.status === "PLAN_COMPLETE" ? "整本规划已完成" : "还没有可执行的章节任务"}</strong><p>{nextChapter?.blocked_reasons?.join("、") || "先审批整本规划并锁定下一章任务。"}</p></div> : <div className="director-task"><div><small>当前章节</small><strong>第 {nextChapter.task.number} 章 · {nextChapter.task.title}</strong></div><div><small>章节目标</small><p>{nextChapter.task.objective || "未填写"}</p></div><div><small>核心冲突</small><p>{nextChapter.task.conflict || "未填写"}</p></div><div><small>必须事件</small><p>{(nextChapter.task.must_events || []).join("；") || "无"}</p></div><div><small>禁止事件</small><p>{(nextChapter.task.forbidden_events || []).join("；") || "无"}</p></div><div><small>POV 角色</small><p>{nextChapter.task.pov_character_ref ? characterName(nextChapter.task.pov_character_ref) : "未指定"}</p></div><div><small>允许揭示</small><p>{taskItemsText(nextChapter.task.allowed_reveals)}</p></div><div><small>禁止揭示</small><p>{taskItemsText(nextChapter.task.forbidden_reveals)}</p></div><div><small>场景节拍</small><p>{taskItemsText(nextChapter.task.scene_beats)}</p></div><StatusBadge value={nextChapter.task.locked ? "任务已锁定" : "任务待锁定"} /></div>)}
    </SectionCard>
    <SectionCard title="自治运行" description="规则模式不会调用真实 LLM；每次推进最多提交一场正式 Scene。" aside={<StatusBadge value={autonomyLoadStatus === "loading" ? "读取中" : autonomyLoadStatus === "failed" ? "读取失败" : autonomy?.status || "未启动"} />}>
      {autonomyLoadStatus === "loading" && <p className="muted" role="status" aria-live="polite">正在读取自治运行状态…</p>}
      {autonomyLoadStatus === "failed" && <ErrorState message="暂时无法读取自治运行状态。" retry={retryAutonomyLoad} />}
      {autonomyActionMessage && <p className="muted" role="status" aria-live="polite">{autonomyActionMessage}</p>}
      {autonomyLoadStatus === "ready" && !autonomy && <div className="row"><button onClick={startAutonomy} disabled={busy || sceneAction !== null}><PlayCircle size={16} /> {activeAutonomyAction === "create" ? "正在创建…" : "创建自治运行"}</button><span className="muted">准备好人物和剧情线程后即可开始。</span></div>}
      {autonomyLoadStatus === "ready" && autonomy && <div className="run-control"><div><strong>{autonomy.committed_scene_count || 0} / {autonomy.scene_budget} 场</strong><small>{autonomy.stop_reason || "运行边界由正式验证控制"}</small></div><div className="row"><button onClick={advanceAutonomy} disabled={busy || sceneAction !== null || autonomy.status !== "RUNNING"}><Play size={15} /> {activeAutonomyAction === "advance" ? "正在推进…" : "推进一场"}</button>{autonomy.status === "RUNNING" ? <button className="secondary" onClick={pauseAutonomy} disabled={busy || sceneAction !== null}><Pause size={15} /> {activeAutonomyAction === "pause" ? "正在暂停…" : "暂停"}</button> : autonomy.status === "PAUSED" && <button className="secondary" onClick={resumeAutonomy} disabled={busy || sceneAction !== null}><RotateCcw size={15} /> {activeAutonomyAction === "resume" ? "正在恢复…" : "恢复"}</button>}</div></div>}
    </SectionCard>
    {!run && <EmptyState title="尚未开始推演" description="导演会基于当前人物、世界事实和剧情线程生成一份待审核的场景提案。" />}
    {run && <section className="stack">
      <SectionCard title="候选场景" aside={<StatusBadge value={run.proposal.status} />}>
        <p><strong>{run.proposal.title || "未命名场景提案"}</strong></p>
        <p className="muted">参与人物：{run.proposal.participants.length || "未指定"} 位 · {run.proposal.participants.map(characterName).join("、") || "未指定"}</p>
        <div className="row"><button disabled={busy || sceneAction !== null || !run.validation_report.valid || run.proposal.status === "APPROVED"} onClick={() => transition("approve")}><CheckCircle2 size={15} /> {sceneActionLabel("approve", "批准提案", "正在批准…")}</button><button className="secondary" disabled={busy || sceneAction !== null} onClick={() => transition("reject")}><XCircle size={15} /> {sceneActionLabel("reject", "拒绝提案", "正在拒绝…")}</button></div>
        <DeveloperData value={run.proposal} label="提案原始数据" />
      </SectionCard>
      <SectionCard title="角色选择模拟" description="使用已批准的场景提案检查角色下一步的候选行动。">
        <div className="row"><select aria-label="选择要模拟的角色" value={characterId} onChange={(event) => setCharacterId(event.target.value)} disabled={busy || sceneAction !== null}>{run.proposal.participants.map((id) => <option key={id} value={id}>{characterName(id)}</option>)}</select><button className="secondary" disabled={busy || sceneAction !== null || !characterId} onClick={() => simulate(false)}>{sceneActionLabel("simulate-rule", "规则模拟", "正在模拟…")}</button><button disabled={busy || sceneAction !== null || !characterId} onClick={() => simulate(true)}><Bot size={15} /> {sceneActionLabel("simulate-ai", "AI 模拟", "正在 AI 模拟…")}</button></div>
        {characterRun && <DeveloperData value={characterRun} label="角色模拟数据" />}
      </SectionCard>
      <SectionCard title="场景排演" description="排演属于临时工作区；有效候选不会直接成为正式世界历史。">
        {!performance ? <div className="row"><button disabled={busy || sceneAction !== null || run.proposal.status !== "APPROVED"} onClick={() => createPerformance("HEURISTIC")}>{sceneActionLabel("create-heuristic", "创建规则排演", "正在创建排演…")}</button><button className="secondary" disabled={busy || sceneAction !== null || run.proposal.status !== "APPROVED"} onClick={() => createPerformance("LLM")}>{sceneActionLabel("create-ai", "创建 AI 排演", "正在创建 AI 排演…")}</button></div> : <div className="stack"><p>当前演出 <StatusBadge value={performance.status} /></p><div className="row"><button disabled={busy || sceneAction !== null || (performance.status !== "READY" && performance.status !== "RUNNING")} onClick={stepPerformance}>{sceneActionLabel("step", "演下一回合", "正在排演…")}</button>{performance.status === "AWAITING_WORLD" && <><button className="secondary" disabled={busy || sceneAction !== null} onClick={() => resolveWorld("HEURISTIC")}>{sceneActionLabel("resolve-heuristic", "规则世界裁定", "正在裁定…")}</button><button disabled={busy || sceneAction !== null} onClick={() => resolveWorld("LLM")}>{sceneActionLabel("resolve-ai", "AI 世界裁定", "正在 AI 裁定…")}</button></>}</div><DeveloperData value={{ turns: performance.turns || [], world_resolutions: performance.world_resolutions || [] }} label="排演数据" /></div>}
      </SectionCard>
      <DeveloperData value={{ context_summary: run.context_summary, validation_report: run.validation_report, overview }} label="导演上下文与验证数据" />
    </section>}
  </main>;
}
