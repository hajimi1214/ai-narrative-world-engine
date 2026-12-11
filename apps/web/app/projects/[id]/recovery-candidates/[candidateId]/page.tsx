"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { api } from "../../../../lib";
import { term } from "../../../../terminology";
import { ErrorState, LoadingState } from "../../../../../components/ui/primitives";

type Candidate = { id: string; candidate_type: string; status: string; initial_error_code?: string; current_version_number: number; source_trace_id: string; context_locator: Record<string, unknown>; adopted_resource_type?: string; adopted_resource_id?: string };
type Version = { id: string; version_number: number; origin: string; parent_version_id?: string; schema_valid: boolean; constraint_valid: boolean; payload_fingerprint: string; payload: unknown; validation_report: unknown };
type RecoveryCandidateResponse = { candidate: Candidate; current_version: Version; available_actions: string[]; validation_report: unknown };
function isCurrentCandidateAction(actionId: number, currentActionId: number, actionRouteKey: string, currentRouteKey: string) {
  return actionId === currentActionId && actionRouteKey === currentRouteKey;
}
function isValidJson(text: string) {
  try { JSON.parse(text); return true; } catch { return false; }
}
function manualPatchValidationError(text: string): string {
  if (!isValidJson(text)) return "JSON 格式无效，请检查括号、引号和逗号。";
  const changes: unknown = JSON.parse(text);
  if (!Array.isArray(changes) || changes.length === 0) return "修改内容必须是非空数组。";
  for (const change of changes) {
    if (change === null || typeof change !== "object" || Array.isArray(change) || Object.keys(change).length === 0) return "每条修改必须是非空对象。";
    if (Object.keys(change).some((key) => !["operation", "path", "value"].includes(key))) return "每条修改仅允许 operation、path 和 value 字段。";
    if (change.operation !== "SET" && change.operation !== "MERGE" && change.operation !== "REMOVE") return "operation 必须为 SET、MERGE 或 REMOVE。";
    if (typeof change.path !== "string") return "path 必须为字符串。";
  }
  return "";
}

export default function RecoveryCandidateDetail({ params }: { params: { id: string; candidateId: string } }) {
  const [data, setData] = useState<RecoveryCandidateResponse>(); const [versions, setVersions] = useState<Version[]>([]); const [patches, setPatches] = useState("[{\n  \"operation\": \"SET\",\n  \"path\": \"/decision_summary\",\n  \"value\": \"\"\n}]"); const [error, setError] = useState<string>();
  const routeKey = `${params.id}\u0000${params.candidateId}`;
  const currentRouteKey = useRef(routeKey); currentRouteKey.current = routeKey;
  const requestSequence = useRef(0);
  const loadController = useRef<AbortController | null>(null);
  const actionSequence = useRef(0);
  const activeAction = useRef<{ id: number; routeKey: string; kind: string } | null>(null);
  const [actionState, setActionState] = useState<{ id: number; routeKey: string; kind: string } | null>(null);
  const [aiRepairReconciliationRouteKey, setAiRepairReconciliationRouteKey] = useState<string | null>(null);
  const [loadState, setLoadState] = useState<{ routeKey: string; status: "loading" | "failed" | "ready"; error?: string }>({ routeKey, status: "loading" });
  const load = useCallback(async () => {
    const projectId = params.id; const candidateId = params.candidateId; const requestRouteKey = `${projectId}\u0000${candidateId}`;
    if (requestRouteKey !== currentRouteKey.current) return;
    const requestId = ++requestSequence.current;
    loadController.current?.abort();
    const controller = new AbortController();
    loadController.current = controller;
    setData(undefined); setVersions([]); setError(undefined); setLoadState({ routeKey: requestRouteKey, status: "loading" });
    try {
      const [candidate, history] = await Promise.all([
        api(`/projects/${projectId}/recovery-candidates/${candidateId}`, { signal: controller.signal }),
        api(`/projects/${projectId}/recovery-candidates/${candidateId}/versions`, { signal: controller.signal }),
      ]);
      if (controller.signal.aborted) return;
      if (requestId !== requestSequence.current || requestRouteKey !== currentRouteKey.current) return;
      setData(candidate); setVersions(history); setLoadState({ routeKey: requestRouteKey, status: "ready" });
      setAiRepairReconciliationRouteKey(null);
    } catch (reason) {
      if (controller.signal.aborted) return;
      controller.abort();
      if (requestId !== requestSequence.current || requestRouteKey !== currentRouteKey.current) return;
      setLoadState({ routeKey: requestRouteKey, status: "failed", error: reason instanceof Error ? reason.message : "暂时无法读取恢复候选详情。" });
    } finally {
      if (loadController.current === controller) loadController.current = null;
    }
  }, [params.id, params.candidateId]);
  useEffect(() => {
    void load();
    return () => {
      requestSequence.current += 1;
      actionSequence.current += 1;
      loadController.current?.abort();
      loadController.current = null;
      activeAction.current = null;
    };
  }, [load]);
  async function act(kind: string) {
    if (kind === "edit" && manualPatchValidationError(patches)) return;
    const projectId = params.id; const candidateId = params.candidateId; const actionRouteKey = `${projectId}\u0000${candidateId}`;
    if (activeAction.current?.routeKey === actionRouteKey) return;
    const action = { id: ++actionSequence.current, routeKey: actionRouteKey, kind };
    activeAction.current = action;
    setActionState(action);
    setError(undefined);
    const isCurrentAction = () => isCurrentCandidateAction(action.id, activeAction.current?.id ?? 0, actionRouteKey, currentRouteKey.current);
    try {
      const body = kind === "edit" ? { base_version: data!.candidate.current_version_number, changes: JSON.parse(patches) } : undefined;
      if (kind === "adopt" && !window.confirm("Adopt 会把当前已验证 Candidate 应用到对应的 rehearsal artifact，但不会直接修改正式 Canon。")) return;
      await api(`/projects/${projectId}/recovery-candidates/${candidateId}/${kind}`, { method: "POST", body: body ? JSON.stringify(body) : undefined });
      if (isCurrentAction()) await load();
    } catch (reason: unknown) {
      if (isCurrentAction()) {
        setError(reason instanceof Error ? reason.message : "操作失败。");
        if (kind === "ai-repair") setAiRepairReconciliationRouteKey(actionRouteKey);
      }
    }
    finally {
      if (isCurrentAction()) {
        activeAction.current = null;
        setActionState(null);
      }
    }
  }
  const currentAction = actionState?.routeKey === routeKey && activeAction.current?.id === actionState.id ? actionState.kind : null;
  const actionBusy = currentAction !== null;
  const patchesError = manualPatchValidationError(patches);
  const patchesValid = patchesError === "";
  const aiRepairNeedsReconciliation = aiRepairReconciliationRouteKey === routeKey;
  const pendingActionLabels: Record<string, string> = { edit: "正在保存…", "ai-repair": "正在 AI 修复…", adopt: "正在采用…", abort: "正在放弃…" };
  const actionLabel = (kind: string, label: string) => currentAction === kind ? (pendingActionLabels[kind] || "正在处理…") : label;
  const state = loadState.routeKey === routeKey ? loadState : { routeKey, status: "loading" as const };
  const backToRecoveryCenter = <Link className="button secondary" href={`/projects/${params.id}/recovery-candidates`}>返回恢复中心</Link>;
  if (state.status === "loading") return <main className="stack">{backToRecoveryCenter}<LoadingState />{aiRepairNeedsReconciliation && <p role="status">正在刷新候选与版本历史，核对上次 AI 修复结果…</p>}{currentAction && <p role="status">{pendingActionLabels[currentAction] || "正在处理…"}</p>}</main>;
  if (state.status === "failed") return <main className="stack">{backToRecoveryCenter}{aiRepairNeedsReconciliation && <p className="preview-warning" role="alert">AI 修复请求失败后，必须先刷新核对候选状态。<button type="button" className="button secondary" onClick={() => void load()}>刷新核对状态</button></p>}<ErrorState message={state.error || "暂时无法读取恢复候选详情。"} retry={aiRepairNeedsReconciliation ? undefined : () => void load()} /></main>;
  if (!data) return <main className="stack">{backToRecoveryCenter}<LoadingState /></main>;
  const { candidate, current_version: currentVersion, available_actions: actions } = data; const worldMissing = actions.includes("EDIT_WORLD");
  return <main className="stack">{backToRecoveryCenter}<section><h1>{term(candidate.candidate_type)}</h1><p>状态：{term(candidate.status)} · 初始错误：{term(candidate.initial_error_code)}</p><p>当前版本：{candidate.current_version_number} · 来源追踪：{candidate.source_trace_id}</p><p>结构校验：{currentVersion.schema_valid ? "通过" : "未通过"} · 约束校验：{currentVersion.constraint_valid ? "通过" : "未通过"}</p>{candidate.adopted_resource_id && <p>已采用资源：{candidate.adopted_resource_type} / {candidate.adopted_resource_id}</p>}<p className="muted">这里只是在修改候选结果，不会直接修改正式世界。</p></section>{worldMissing && <section className="panel"><p>补充所缺世界事实后，重新执行来源流程。</p><a className="button secondary" href={`/projects/${params.id}/canon`}>补充世界事实</a></section>}<section className="panel"><h2>当前候选</h2><pre>{JSON.stringify(currentVersion.payload, null, 2)}</pre><details className="developer-data"><summary>验证与定位数据</summary><pre>{JSON.stringify({ validation_report:data.validation_report, context_locator:candidate.context_locator }, null, 2)}</pre></details></section>{actions.includes("MANUAL_EDIT") && !worldMissing && <section className="panel"><h2>手动修改</h2><textarea value={patches} onChange={(e) => setPatches(e.target.value)} rows={10} disabled={actionBusy} aria-invalid={!patchesValid} />{patchesError && <p className="field-error" role="alert">{patchesError}</p>}<button onClick={() => act("edit")} disabled={actionBusy || !patchesValid}>{actionLabel("edit", "保存候选修改")}</button></section>}<section className="panel"><h2>版本历史</h2>{versions.map((v) => <details key={v.id}><summary>v{v.version_number} · {term(v.origin)} · 结构={v.schema_valid ? "通过" : "未通过"} · 约束={v.constraint_valid ? "通过" : "未通过"}</summary><p>父版本：{v.parent_version_id || "-"}</p><p>指纹：{v.payload_fingerprint}</p><pre>{JSON.stringify(v.payload, null, 2)}</pre><pre>{JSON.stringify(v.validation_report, null, 2)}</pre></details>)}</section>{aiRepairNeedsReconciliation && <p className="preview-warning" role="status">上次 AI 修复请求失败。请先刷新核对候选与版本历史，再按最新可用操作决定是否重试。<button type="button" className="button secondary" onClick={() => void load()} disabled={actionBusy}>刷新核对状态</button></p>}<section className="stack">{actions.includes("AI_REPAIR") && !worldMissing && <button onClick={() => act("ai-repair")} disabled={actionBusy || aiRepairNeedsReconciliation}>{actionLabel("ai-repair", "AI 修复")}</button>}{actions.includes("ADOPT") && !worldMissing && <button onClick={() => act("adopt")} disabled={actionBusy}>{actionLabel("adopt", "采用")}</button>}{actions.includes("ABORT") && <button className="secondary" onClick={() => act("abort")} disabled={actionBusy}>{actionLabel("abort", "放弃")}</button>}</section>{error && <p className="field-error" role="alert">{error}</p>}</main>;
}
