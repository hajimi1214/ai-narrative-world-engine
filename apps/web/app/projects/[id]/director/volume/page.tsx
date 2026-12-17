"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { AlertTriangle, CircleDot, LoaderCircle, Lock, Pause, Play, RotateCcw, Send, UserRoundCog } from "lucide-react";
import { api, ApiError } from "../../../../lib";
import { isCostBudgetPause, recoveryState, type RunSummary } from "../../../../run-recovery";
import { ErrorState, PageHeader, SectionCard, StatusBadge } from "../../../../../components/ui/primitives";
import { createLivePoller, type LiveSyncState } from "../../../../../components/live/live-poller";
import { RunRecoveryPanel } from "../../../../../components/live/run-recovery-panel";

type Volume = { id: string; volume_number: number; title?: string; status: string; volume_goal?: string; core_conflict?: string; progress?: Record<string, any>; windows?: Array<Record<string, any>> };
type WorldResolutionCheckpoint = { available: false; code?: string } | { available: true; contract_version: "author-guided-world-resolution.v1"; decision: "PRESERVE_UNRESOLVED_NOOP"; chapter_number: number; branch_id: string; autonomous_run_id: string; performance_id: string; performance_turn_id: string; turn_sequence?: number; expected_checkpoint_id: string; expected_branch_fingerprint: string; expected_resolution_fingerprint: string };
type Run = RunSummary & { status: string; context?: { volume_id?: string; adopted_this_run?: number; adopted_chapters?: number; processed_this_run?: number; author_control_return_required?: boolean; author_control_returned_at?: string; author_control_return_confirmation?: string }; settings?: Record<string, any>; token_usage?: { total_tokens?: number }; usage_summary?: { chapter?: Record<string, any>; window?: Record<string, any>; book?: Record<string, any> }; world_resolution_checkpoint?: WorldResolutionCheckpoint };
type SafeRunStatus = { id: string; current_chapter_number: number | null; checkpoint_attempt: number | null; world_resolution_checkpoint?: WorldResolutionCheckpoint | null };
type WorldResolutionPreflightView = { eligible: boolean; reasonCode: string; estimatedInputTokens: number | null; maxOutputTokens: number | null; httpStatus?: number };

function chapterWindowStatusLabel(status: unknown): string {
  switch (status) {
    case "PLANNING": return "待规划";
    case "ACTIVE": return "进行中";
    case "EXTENDING": return "正在扩展";
    case "COMPLETED": return "已完成";
    case "STALE": return "已过期";
    case "BLOCKED": return "已阻断";
    default: return "状态待确认";
  }
}

function chapterWorkbenchHref(projectId: string, chapterNumber: unknown): string {
  const base = `/projects/${projectId}/chapters`;
  return typeof chapterNumber === "number" && Number.isSafeInteger(chapterNumber) && chapterNumber > 0
    ? `${base}?chapter_number=${chapterNumber}`
    : base;
}

function canConfirmBookCompletion(proposal: unknown): boolean {
  return Boolean(proposal && typeof proposal === "object" && !Array.isArray(proposal) && (proposal as Record<string, unknown>).status === "PROPOSED");
}

function bookCompletionConfirmationMessage(result: unknown): string {
  if (!result || typeof result !== "object" || Array.isArray(result) || typeof (result as Record<string, unknown>).book_completed !== "boolean") {
    return "确认响应未包含明确的书籍状态，请重新检查完结建议。";
  }
  return (result as Record<string, unknown>).book_completed === true
    ? "书籍已按合同条件完结。"
    : "已确认完结建议，但书籍合同仍保持开放，尚未标记为完结。";
}

function completionDisplayItems(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return Array.from(new Set(value.map((item) => {
    if (typeof item === "string") return item.trim();
    if (!item || typeof item !== "object" || Array.isArray(item)) return "";
    const record = item as Record<string, unknown>;
    for (const key of ["title", "label", "foreshadow_ref", "event", "goal"]) {
      if (typeof record[key] === "string" && record[key].trim()) return record[key].trim();
    }
    return "";
  }).filter(Boolean))).slice(0, 20);
}

function bookCompletionStatusLabel(value: unknown): string {
  if (value === "PROPOSED") return "条件已满足，等待作者确认";
  if (value === "NOT_READY") return "尚不具备完结条件";
  if (value === "AUTHOR_CONFIRMED") return "作者已确认，书籍仍保持开放";
  if (value === "COMPLETED") return "书籍已完结";
  return "状态未知，请重新检查";
}

function acquireOperationLockToken(currentLock: object | null): object | null {
  return currentLock ? null : {};
}

function releaseOperationLockToken(currentLock: object | null, lock: object): object | null {
  return currentLock === lock ? null : currentLock;
}

function authorControlReturnTimestamp(value: unknown, runId: string): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const context = record.context && typeof record.context === "object" && !Array.isArray(record.context)
    ? record.context as Record<string, unknown>
    : undefined;
  const timestamp = context?.author_control_returned_at;
  return record.id === runId
    && record.status === "PAUSED"
    && context?.author_control_return_required === false
    && typeof timestamp === "string"
    && timestamp.trim()
    && context?.author_control_return_confirmation === "RETURN_CONTROL_TO_AUTOMATION"
    ? timestamp
    : undefined;
}

function hasSupportedWorldResolutionContract(checkpoint: WorldResolutionCheckpoint | null | undefined): checkpoint is Extract<WorldResolutionCheckpoint, { available: true }> {
  return checkpoint?.available === true && checkpoint.contract_version === "author-guided-world-resolution.v1";
}

function normalizeWorldResolutionCostPreflight(value: unknown): WorldResolutionPreflightView {
  const result = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const knownVersion = result.version === "world-resolver-cost-preflight-v1";
  const safeReasonCode = typeof result.reason_code === "string" && /^[A-Z][A-Z0-9_]{0,99}$/.test(result.reason_code)
    ? result.reason_code
    : "PREFLIGHT_RESPONSE_INVALID";
  const safeTokenEstimate = (estimate: unknown) => typeof estimate === "number" && Number.isSafeInteger(estimate) && estimate >= 0 ? estimate : null;
  return {
    eligible: knownVersion && safeReasonCode !== "PREFLIGHT_RESPONSE_INVALID" && result.eligible === true && result.has_claim === false && result.lease_active === false && result.in_flight_call === false,
    reasonCode: knownVersion ? safeReasonCode : "PREFLIGHT_VERSION_UNSUPPORTED",
    estimatedInputTokens: knownVersion ? safeTokenEstimate(result.estimated_input_tokens) : null,
    maxOutputTokens: knownVersion ? safeTokenEstimate(result.max_output_tokens) : null,
  };
}

export default function VolumeDirectorPage({ params, searchParams }: { params: { id: string }; searchParams?: { volume?: string | string[]; run_id?: string | string[] } }) {
  const requestedRunId = typeof searchParams?.run_id === "string" ? searchParams.run_id : searchParams?.run_id?.[0];
  const requestedVolumeId = typeof searchParams?.volume === "string" ? searchParams.volume : searchParams?.volume?.[0];
  const [volume, setVolume] = useState<Volume>(); const [run, setRun] = useState<Run>(); const [note, setNote] = useState(""); const [tokenBudgetIncrease, setTokenBudgetIncrease] = useState(""); const [message, setMessage] = useState(""); const [error, setError] = useState(""); const [actionError, setActionError] = useState(""); const [busy, setBusy] = useState(false); const [loaded, setLoaded] = useState(false);
  const [runStatus, setRunStatus] = useState<SafeRunStatus>(); const [worldResolutionDraft, setWorldResolutionDraft] = useState({ target: "", guidance: "" });
  const [completionProposal, setCompletionProposal] = useState<Record<string, unknown> | null>(null);
  const completionTargetRef = useRef({ projectId: params.id, volumeId: volume?.id });
  const operationLockRef = useRef<object | null>(null);
  const completionRequestRef = useRef<{ projectId: string; volumeId: string; controller: AbortController; lock: object } | null>(null);
  const pollerRef = useRef<ReturnType<typeof createLivePoller> | null>(null);
  const actionRevision = useRef(0);
  const operationRequestSequence = useRef(0);
  const activeOperationRequest = useRef<{ projectId: string; requestId: number; lock: object } | null>(null);
  const currentProjectId = useRef(params.id);
  currentProjectId.current = params.id;
  const [sync, setSync] = useState<LiveSyncState>({ status: "paused", lastUpdatedAt: null, retryAt: null, failures: 0 });
  useEffect(() => {
    let cancelled = false;
    const runsEndpoint = `/projects/${params.id}/author-guided-volume/runs`;
    setVolume(undefined);
    setRun(undefined);
    setRunStatus(undefined); setWorldResolutionDraft({ target: "", guidance: "" });
    setLoaded(false);
    setError("");
    setSync({ status: "paused", lastUpdatedAt: null, retryAt: null, failures: 0 });
    const poller = createLivePoller({
      intervalMs: 2000,
      load: async (signal) => {
        const revision = actionRevision.current;
        const [volumeValue, runValue] = await Promise.all([
          api(`/projects/${params.id}/volumes`, { signal }) as Promise<Volume[]>,
          (requestedRunId ? api(`${runsEndpoint}/${encodeURIComponent(requestedRunId)}`, { signal }) : api(runsEndpoint, { signal }))
            .catch((reason: unknown) => { if (requestedRunId && reason instanceof ApiError && reason.status === 404) return null; throw reason; }) as Promise<Run | Run[] | null>,
        ]);
        if (signal.aborted || cancelled || revision !== actionRevision.current) return;
        if (!Array.isArray(volumeValue) || (!requestedRunId && !Array.isArray(runValue))) throw new Error("INVALID_VOLUME_DIRECTOR_RESPONSE");
        const volumes = [...volumeValue].sort((left, right) => right.volume_number - left.volume_number);
        const exactRun = requestedRunId && !Array.isArray(runValue) && runValue?.id === requestedRunId ? runValue : undefined;
        const selected = requestedRunId
          ? volumes.find((item) => item.id === exactRun?.context?.volume_id && (!requestedVolumeId || item.id === requestedVolumeId))
          : requestedVolumeId
            ? volumes.find((item) => item.id === requestedVolumeId)
            : volumes.find((item) => ["ACTIVE", "EXTENDING", "READY_TO_SEAL", "BLOCKED"].includes(item.status)) || volumes.find((item) => item.status === "DRAFT") || volumes[0];
        const selectedRun = selected ? exactRun || (Array.isArray(runValue) ? runValue.find((item) => item.context?.volume_id === selected.id) : undefined) : undefined;
        const statusValue = selectedRun
          ? await api(`${runsEndpoint}/${encodeURIComponent(selectedRun.id)}/status`, { signal }) as SafeRunStatus
          : undefined;
        if (signal.aborted || cancelled || revision !== actionRevision.current) return;
        if (statusValue && statusValue.id !== selectedRun?.id) throw new Error("INVALID_RUN_STATUS_RESPONSE");
        setVolume(selected);
        setRun(selectedRun);
        setRunStatus(statusValue);
        setError(requestedRunId && !selected ? "找不到这条卷创作运行。请从书库或实况打开该任务。" : requestedVolumeId && !selected ? "这卷不存在，请从卷总览重新选择。" : "");
        setLoaded(true);
      },
      onState: (state) => { if (!cancelled) setSync(state); },
    });
    pollerRef.current = poller;
    const updateVisibility = () => poller.setPaused(document.hidden);
    document.addEventListener("visibilitychange", updateVisibility);
    updateVisibility();
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", updateVisibility);
      poller.dispose();
      if (pollerRef.current === poller) pollerRef.current = null;
    };
  }, [params.id, requestedVolumeId, requestedRunId]);
  useEffect(() => () => {
    operationRequestSequence.current += 1;
    const request = activeOperationRequest.current;
    if (!request || request.projectId !== params.id) return;
    activeOperationRequest.current = null;
    if (releaseOperationLock(request.lock) && currentProjectId.current !== params.id) setBusy(false);
  }, [params.id]);
  completionTargetRef.current = { projectId: params.id, volumeId: volume?.id };
  useEffect(() => {
    setNote(""); setMessage(""); setActionError(""); setCompletionProposal(null);
    return () => {
      const request = completionRequestRef.current;
      if (!request || request.projectId !== params.id || request.volumeId !== volume?.id) return;
      request.controller.abort();
      completionRequestRef.current = null;
      const targetChanged = completionTargetRef.current.projectId !== params.id || completionTargetRef.current.volumeId !== volume?.id;
      if (releaseOperationLock(request.lock) && targetChanged) setBusy(false);
    };
  }, [params.id, volume?.id]);
  useEffect(() => { setTokenBudgetIncrease(""); }, [run?.id, run?.pause_reason]);
  const statusForRun = runStatus?.id === run?.id ? runStatus : undefined;
  const resolutionCheckpoint = statusForRun && "world_resolution_checkpoint" in statusForRun
    ? statusForRun.world_resolution_checkpoint
    : run?.world_resolution_checkpoint;
  const worldResolutionContractVersion = resolutionCheckpoint?.available ? resolutionCheckpoint.contract_version : null;
  const worldResolutionTarget = run && resolutionCheckpoint?.available
    ? JSON.stringify([run.id, resolutionCheckpoint.contract_version, resolutionCheckpoint.decision, resolutionCheckpoint.chapter_number, resolutionCheckpoint.branch_id, resolutionCheckpoint.autonomous_run_id, resolutionCheckpoint.performance_id, resolutionCheckpoint.performance_turn_id, resolutionCheckpoint.turn_sequence, resolutionCheckpoint.expected_checkpoint_id, resolutionCheckpoint.expected_branch_fingerprint, resolutionCheckpoint.expected_resolution_fingerprint])
    : "";
  const worldResolutionGuidance = hasSupportedWorldResolutionContract(resolutionCheckpoint) && worldResolutionDraft.target === worldResolutionTarget ? worldResolutionDraft.guidance : "";
  const worldResolutionTargetRef = useRef(worldResolutionTarget);
  const worldResolutionGuidanceRef = useRef(worldResolutionGuidance);
  worldResolutionTargetRef.current = worldResolutionTarget;
  worldResolutionGuidanceRef.current = worldResolutionGuidance;
  useEffect(() => { setWorldResolutionDraft({ target: worldResolutionTarget, guidance: "" }); setMessage(""); setActionError(""); }, [worldResolutionTarget]);
  useEffect(() => { setActionError(""); }, [worldResolutionGuidance]);
  useEffect(() => {
    if (resolutionCheckpoint?.available && !hasSupportedWorldResolutionContract(resolutionCheckpoint)) {
      setMessage("");
      setActionError("检查点契约版本不受支持；未发送恢复请求。");
    }
  }, [resolutionCheckpoint?.available, worldResolutionContractVersion]);
  useEffect(() => { setActionError(""); }, [worldResolutionGuidance]);
  const retrySync = () => { setError(""); setActionError(""); pollerRef.current?.refresh(); };
  const syncLabel = sync.status === "syncing" ? "同步中" : sync.status === "offline" ? "API 连接暂断" : sync.status === "paused" ? "后台暂停同步" : "已同步";
  const lastSync = sync.lastUpdatedAt ? new Date(sync.lastUpdatedAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "尚未同步";
  const retryTime = sync.retryAt ? new Date(sync.retryAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "";
  function setOperationFailure(reason: unknown, fallback: string) {
    setActionError(reason instanceof ApiError ? reason.message : fallback);
  }
  function acquireOperationLock() {
    const lock = acquireOperationLockToken(operationLockRef.current);
    if (lock) operationLockRef.current = lock;
    return lock;
  }
  function releaseOperationLock(lock: object) {
    const currentLock = operationLockRef.current;
    operationLockRef.current = releaseOperationLockToken(currentLock, lock);
    return currentLock === lock;
  }
  function beginOperationRequest(projectId: string, lock: object) {
    const request = { projectId, requestId: ++operationRequestSequence.current, lock };
    activeOperationRequest.current = request;
    return request;
  }
  function isCurrentOperationRequest(request: { projectId: string; requestId: number; lock: object }) {
    return activeOperationRequest.current === request
      && request.requestId === operationRequestSequence.current
      && request.projectId === currentProjectId.current;
  }
  async function action(path: string, body?: unknown) {
    if (!volume || (requestedRunId && run?.id !== requestedRunId)) return false;
    const returningControlRunId = path === "continue"
      && (run?.pause_reason === "AUTHOR_TAKEOVER" || run?.context?.author_control_return_required === true)
      ? run.id
      : undefined;
    let controlReturned = Boolean(returningControlRunId && authorControlReturnTimestamp(run, returningControlRunId));
    if (returningControlRunId && !controlReturned) {
      const confirmed = window.confirm("交还控制权后，后台会继续生成内容，并继续消耗本次运行预算。确认将控制权交还给自动化并从保存的检查点继续吗？");
      if (!confirmed) return false;
    }
    const lock = acquireOperationLock();
    if (!lock) return false;
    const projectId = params.id;
    const request = beginOperationRequest(projectId, lock);
    const runPath = requestedRunId && (path === "continue" || path === "pause");
    const endpoint = runPath
      ? `/projects/${projectId}/author-guided-volume/runs/${encodeURIComponent(requestedRunId)}/${path}`
      : `/projects/${projectId}/volumes/${volume.id}/${path}`;
    actionRevision.current += 1;
    setBusy(true); setActionError(""); setError(""); setMessage("");
    try {
      if (returningControlRunId && !controlReturned) {
        const runEndpoint = `/projects/${projectId}/author-guided-volume/runs/${encodeURIComponent(returningControlRunId)}`;
        let returnedRun: unknown;
        try {
          returnedRun = await api(`${runEndpoint}/return-control`, {
            method: "POST",
            body: JSON.stringify({ confirmation: "RETURN_CONTROL_TO_AUTOMATION" }),
          });
        } catch (returnError) {
          if (!isCurrentOperationRequest(request)) return false;
          try { returnedRun = await api(runEndpoint); } catch { throw returnError; }
          if (!isCurrentOperationRequest(request)) return false;
          const recoveredTimestamp = authorControlReturnTimestamp(returnedRun, returningControlRunId);
          if (!recoveredTimestamp) throw returnError;
          controlReturned = true;
          setRun((currentRun) => currentRun?.id === returningControlRunId
            ? { ...currentRun, ...(returnedRun as Run), context: { ...currentRun.context, ...(returnedRun as Run).context, author_control_returned_at: recoveredTimestamp } }
            : currentRun);
          setMessage("服务端已确认控制权交还；请刷新核对运行状态，仅在仍暂停时手动点击“继续”。");
          return false;
        }
        if (!isCurrentOperationRequest(request)) return false;
        const returnedTimestamp = authorControlReturnTimestamp(returnedRun, returningControlRunId);
        if (!returnedTimestamp) throw new Error("交还响应缺少服务端确认标记；请刷新运行状态后重试。");
        controlReturned = true;
        setRun((currentRun) => currentRun?.id === returningControlRunId
          ? { ...currentRun, ...(returnedRun as Run), context: { ...currentRun.context, ...(returnedRun as Run).context, author_control_returned_at: returnedTimestamp } }
          : currentRun);
      }
      await api(endpoint, { method: "POST", body: body ? JSON.stringify(body) : undefined });
      if (!isCurrentOperationRequest(request)) return false;
      const raisedBudget = path === "continue" && typeof body === "object" && body !== null && "operational_token_budget" in body;
      setCompletionProposal(null);
      setMessage(returningControlRunId ? "控制权已交还给自动化，任务将从保存的检查点继续。" : raisedBudget ? "Token 预算已提高，任务将从保存的检查点继续。" : path === "pause" ? "当前运行已暂停。" : path === "continue" ? "任务将从保存的检查点继续。" : path === "seal" ? "本卷已封存，连续性快照已保存。" : path === "unseal" ? "本卷已解封。" : "操作已保存。");
      return true;
    } catch (reason) {
      if (isCurrentOperationRequest(request)) {
        if (controlReturned) setMessage("控制权已交还给自动化，但续跑结果尚未确认；请先刷新核对运行状态，仅在仍暂停时手动点击“继续”重试。");
        setOperationFailure(reason, "操作失败");
      }
      return false;
    }
    finally {
      const isCurrent = isCurrentOperationRequest(request);
      if (activeOperationRequest.current === request) activeOperationRequest.current = null;
      if (releaseOperationLock(lock)) {
        if (isCurrent) { actionRevision.current += 1; pollerRef.current?.refresh(); }
        if (isCurrent || !activeOperationRequest.current) setBusy(false);
      }
    }
  }
  async function runAction(path: "retry" | "takeover") {
    if (!run || (requestedRunId && run.id !== requestedRunId)) return;
    const lock = acquireOperationLock();
    if (!lock) return;
    const projectId = params.id;
    const request = beginOperationRequest(projectId, lock);
    const runId = run.id;
    actionRevision.current += 1;
    setBusy(true); setActionError(""); setError(""); setMessage("");
    try {
      await api(`/projects/${projectId}/author-guided-volume/runs/${runId}/${path}`, { method: "POST" });
      if (!isCurrentOperationRequest(request)) return;
      setCompletionProposal(null);
      setMessage(path === "retry" ? "已加入重试队列，任务将从保存的检查点继续。" : "运行已交由作者接管。可去章节工作台编辑已保存的正文。");
    } catch (reason) { if (isCurrentOperationRequest(request)) setOperationFailure(reason, "运行操作失败"); }
    finally {
      const isCurrent = isCurrentOperationRequest(request);
      if (activeOperationRequest.current === request) activeOperationRequest.current = null;
      if (releaseOperationLock(lock)) {
        if (isCurrent) { actionRevision.current += 1; pollerRef.current?.refresh(); }
        if (isCurrent || !activeOperationRequest.current) setBusy(false);
      }
    }
  }
  async function requestBookCompletionProposal() {
    if (!volume || !canOperate || (requestedRunId && run?.id !== requestedRunId)) return;
    const lock = acquireOperationLock();
    if (!lock) return;
    const targetVolumeId = volume.id;
    const request = { projectId: params.id, volumeId: targetVolumeId, controller: new AbortController(), lock };
    completionRequestRef.current = request;
    actionRevision.current += 1;
    setBusy(true); setActionError(""); setError(""); setMessage(""); setCompletionProposal(null);
    const isCurrentRequest = () => completionRequestRef.current === request && !request.controller.signal.aborted && completionTargetRef.current.projectId === request.projectId && completionTargetRef.current.volumeId === request.volumeId;
    try {
      const value = await api(`/projects/${params.id}/volumes/${encodeURIComponent(targetVolumeId)}/completion-proposal`, { signal: request.controller.signal });
      if (!isCurrentRequest()) return;
      if (!value || typeof value !== "object" || Array.isArray(value) || typeof (value as Record<string, unknown>).status !== "string") {
        throw new Error("INVALID_BOOK_COMPLETION_PROPOSAL_RESPONSE");
      }
      setCompletionProposal(value as Record<string, unknown>);
    } catch (reason) {
      if (isCurrentRequest()) setOperationFailure(reason, "无法检查全书完结条件，请稍后重试。");
    } finally {
      if (completionRequestRef.current === request) {
        completionRequestRef.current = null;
        if (releaseOperationLock(lock)) {
          if (completionTargetRef.current.projectId === request.projectId && completionTargetRef.current.volumeId === request.volumeId) { actionRevision.current += 1; pollerRef.current?.refresh(); }
          setBusy(false);
        }
      }
    }
  }
  async function confirmBookCompletion() {
    const proposal = completionProposal;
    const proposalId = typeof proposal?.id === "string" ? proposal.id : "";
    if (!volume || !canOperate || (requestedRunId && run?.id !== requestedRunId) || !proposalId || !canConfirmBookCompletion(proposal)) return;
    const lock = acquireOperationLock();
    if (!lock) return;
    const targetVolumeId = volume.id;
    const request = { projectId: params.id, volumeId: targetVolumeId, controller: new AbortController(), lock };
    completionRequestRef.current = request;
    actionRevision.current += 1;
    setBusy(true); setActionError(""); setError(""); setMessage("");
    const isCurrentRequest = () => completionRequestRef.current === request && !request.controller.signal.aborted && completionTargetRef.current.projectId === request.projectId && completionTargetRef.current.volumeId === request.volumeId;
    try {
      const result = await api(`/projects/${params.id}/completion-proposals/${encodeURIComponent(proposalId)}/confirm`, {
        method: "POST",
        body: JSON.stringify({ author_confirmed: true }),
        signal: request.controller.signal,
      });
      if (!isCurrentRequest()) return;
      setMessage(bookCompletionConfirmationMessage(result));
      if (result && typeof result === "object" && !Array.isArray(result) && typeof (result as Record<string, unknown>).book_completed === "boolean") {
        setCompletionProposal({ ...proposal, status: (result as Record<string, unknown>).book_completed === true ? "COMPLETED" : "AUTHOR_CONFIRMED" });
      } else {
        setCompletionProposal(null);
      }
    } catch (reason) {
      if (!isCurrentRequest()) return;
      const apiError = reason instanceof ApiError ? reason : null;
      const detail = apiError?.detail && typeof apiError.detail === "object" && !Array.isArray(apiError.detail)
        ? apiError.detail as Record<string, unknown>
        : {};
      const nested = detail.detail && typeof detail.detail === "object" && !Array.isArray(detail.detail)
        ? detail.detail as Record<string, unknown>
        : {};
      const code = nested.code || detail.code;
      setCompletionProposal(null);
      if (apiError?.status === 409 || code === "COMPLETION_PROPOSAL_STALE") {
        setActionError("全书状态或完结证据已变化；这份建议已作废。请重新检查完结建议后再确认。");
      } else {
        setOperationFailure(reason, "无法确认完结建议；请重新检查建议后再操作。");
      }
    } finally {
      if (completionRequestRef.current === request) {
        completionRequestRef.current = null;
        if (releaseOperationLock(lock)) {
          if (completionTargetRef.current.projectId === request.projectId && completionTargetRef.current.volumeId === request.volumeId) { actionRevision.current += 1; pollerRef.current?.refresh(); }
          setBusy(false);
        }
      }
    }
  }
  async function resolveWorldInformation() {
    const checkpoint = resolutionCheckpoint;
    if (!run || !hasSupportedWorldResolutionContract(checkpoint) || !checkpoint.decision || worldResolutionDraft.target !== worldResolutionTarget || !worldResolutionGuidance.trim() || !canOperate) return;
    const lock = acquireOperationLock();
    if (!lock) return;
    const requestedTarget = worldResolutionTarget;
    const requestedGuidance = worldResolutionGuidance.trim();
    let preflightSummary = "";
    actionRevision.current += 1;
    setBusy(true); setActionError(""); setError(""); setMessage("");
    try {
      let preflightResponse: unknown;
      try {
        preflightResponse = await api(`/projects/${params.id}/author-guided-volume/runs/${run.id}/resolve-world-information/preflight`);
      } catch (reason) {
        const httpStatus = reason instanceof ApiError && Number.isInteger(reason.status) ? ` · HTTP ${reason.status}` : "";
        setActionError(`费用预检请求失败 · PREFLIGHT_REQUEST_FAILED${httpStatus}；未发送恢复请求。`);
        return;
      }
      if (worldResolutionTargetRef.current !== requestedTarget || worldResolutionGuidanceRef.current !== requestedGuidance) {
        setActionError("检查点或写作指引已变化；未发送恢复请求，请重新核对后操作。");
        return;
      }
      const preflight = normalizeWorldResolutionCostPreflight(preflightResponse);
      preflightSummary = `费用预检${preflight.eligible ? "已放行" : "未放行"} · ${preflight.reasonCode}${preflight.estimatedInputTokens !== null ? ` · 预计输入 ${preflight.estimatedInputTokens.toLocaleString()} tokens` : ""}${preflight.maxOutputTokens !== null ? ` · 输出上限 ${preflight.maxOutputTokens.toLocaleString()} tokens` : ""}`;
      if (!preflight.eligible) {
        setActionError(`${preflightSummary}；未发送恢复请求。`);
        return;
      }
      await api(`/projects/${params.id}/author-guided-volume/runs/${run.id}/resolve-world-information`, {
        method: "POST",
        body: JSON.stringify({ contract_version: checkpoint.contract_version, decision: checkpoint.decision, chapter_number: checkpoint.chapter_number, branch_id: checkpoint.branch_id, autonomous_run_id: checkpoint.autonomous_run_id, performance_id: checkpoint.performance_id, performance_turn_id: checkpoint.performance_turn_id, turn_sequence: checkpoint.turn_sequence, expected_checkpoint_id: checkpoint.expected_checkpoint_id, expected_branch_fingerprint: checkpoint.expected_branch_fingerprint, expected_resolution_fingerprint: checkpoint.expected_resolution_fingerprint, chapter_guidance: requestedGuidance }),
      });
      setWorldResolutionDraft({ target: requestedTarget, guidance: "" });
      setMessage(`已确认该回合保持未决；运行将按原有重试上限从检查点恢复。${preflightSummary ? ` ${preflightSummary}。` : ""}`);
    } catch (reason) {
      const code = reason instanceof ApiError ? (reason.detail as { detail?: { code?: string } } | undefined)?.detail?.code : undefined;
      if (code === "WORLD_RESOLUTION_SNAPSHOT_STALE") {
        setActionError(`${preflightSummary ? `${preflightSummary}；` : ""}检查点已更新，请刷新后重新核对本章指引再确认。`);
      }
      else if (code === "WORLD_RESOLUTION_ALREADY_CONFIRMED") setActionError(`${preflightSummary ? `${preflightSummary}；` : ""}该回合已确认，请刷新查看运行状态，无需重复提交。`);
      else {
        const safeCode = typeof code === "string" && /^[A-Z][A-Z0-9_]{0,99}$/.test(code) ? ` · ${code}` : "";
        const httpStatus = reason instanceof ApiError && Number.isInteger(reason.status) ? ` · HTTP ${reason.status}` : "";
        setActionError(`${preflightSummary ? `${preflightSummary}；` : ""}无法确认世界信息处理方式${safeCode}${httpStatus}。`);
      }
    }
    finally { if (releaseOperationLock(lock)) { actionRevision.current += 1; pollerRef.current?.refresh(); setBusy(false); } }
  }
  async function guidance() { if (!volume || !note.trim()) return; if (await action("guidance", { author_note: note, affected_scope: "WINDOW", requires_replan: false })) setNote(""); }
  if (!volume) return <main className="stack"><PageHeader title="当前卷导演" description={loaded ? "尚未找到可展示的卷。" : sync.status === "offline" ? "暂时无法读取卷级检查点。" : "正在读取卷级检查点。"} /><SyncStatus status={sync.status} label={syncLabel} lastSync={lastSync} retryTime={retryTime} refresh={retrySync} /><div className="sr-only" role="status" aria-live="polite">{lastSync} · 同步失败 {sync.failures} 次</div>{error && <ErrorState message={error} retry={retrySync} />}{sync.status === "offline" && <ErrorState message={`卷状态同步失败；保留上次显示的数据。${retryTime ? `将在 ${retryTime} 自动重试，` : ""}可以现在重试。`} retry={retrySync} />}{loaded && sync.status === "ready" && !volume && <p className="muted">当前还没有可展示的卷。</p>}<a className="button secondary" href={`/projects/${params.id}/volumes`}>返回卷总览</a></main>;
  const sealed = volume.status === "SEALED";
  const state = run && recoveryState(run);
  const canOperate = !busy && sync.status !== "offline" && (!requestedRunId || run?.id === requestedRunId);
  const canPause = canOperate && !sealed && (state === "RUNNING" || state === "QUEUED" || state === "WAITING_RETRY");
  const canContinue = canOperate && !sealed && (!run || (state === "PAUSED" && !isCostBudgetPause(run)));
  const canRetry = canOperate && !sealed && state === "NEEDS_AUTHOR" && run?.pause_reason !== "MAX_RETRIES_REACHED";
  const canTakeover = canOperate && !sealed && Boolean(run) && state !== "COMPLETED";
  const progress = volume.progress || {};
  const usage = run?.usage_summary?.window || {};
  const confirmedTokens = Math.max(Number(run?.token_usage?.total_tokens || 0), Number(run?.usage_summary?.book?.total_tokens || 0));
  const reservedTokens = Number(run?.recovery?.reserved_tokens || 0);
  const usedTokens = confirmedTokens + reservedTokens;
  const tokenBudget = Number(run?.settings?.operational_token_budget || run?.settings?.max_tokens || 0);
  const processedThisRun = run?.context?.processed_this_run ?? run?.context?.adopted_this_run ?? 0;
  const chapterBudget = Number(run?.settings?.operational_run_chapter_budget || run?.settings?.max_chapters || 0);
  const completionConflictStatus = completionProposal?.main_conflict_status;
  const completionConflict = completionConflictStatus && typeof completionConflictStatus === "object" && !Array.isArray(completionConflictStatus)
    ? completionConflictStatus as Record<string, unknown>
    : {};
  const completionThreads = completionDisplayItems(completionProposal?.unresolved_threads);
  const completionForeshadowings = completionDisplayItems(completionProposal?.unresolved_foreshadowings);
  const completionMissingEvents = completionDisplayItems(completionConflict.missing_global_required_events);
  const completionForbiddenEvents = completionDisplayItems(completionConflict.forbidden_global_events);
  const completionProposalId = typeof completionProposal?.id === "string" ? completionProposal.id : "";
  const pauseMessage = (run ? isCostBudgetPause(run) : false)
    ? "供应商费用预算已用尽或前次调用费用待核对。运行已暂停，核对费用后再继续。"
    : resolutionCheckpoint?.available === false && resolutionCheckpoint.code === "MAX_RETRIES_REACHED"
      ? "该检查点的重试次数已用完，请接管运行或调整规划。"
    : run?.pause_reason === "TOKEN_BUDGET_EXCEEDED"
    ? `本次 token 上限 ${tokenBudget.toLocaleString()} 已用完。提高上限后会从当前检查点继续，已完成章节会保留。`
    : run?.pause_reason === "RUN_CHAPTER_BUDGET_REACHED"
      ? `本次已处理 ${processedThisRun} / ${chapterBudget} 章。继续后从下一章接着写。`
      : run?.pause_reason === "WINDOW_COMPLETE"
        ? "当前章节窗口已完成。继续后会从下一批未写章节接着写；封卷仍需你确认。"
        : run?.pause_reason === "MAX_RETRIES_REACHED"
          ? "当前检查点的自动重试次数已用完。请接管并检查失败阶段后再继续。"
          : run?.pause_reason === "AUTHOR_TAKEOVER"
            ? authorControlReturnTimestamp(run, run.id)
              ? "控制权已交还给自动化，但运行仍保持暂停。点击继续会从保存的检查点续跑，不会重复提交交还。"
              : "当前运行由作者接管，后台保持暂停。点击继续需要明确确认交还控制权；确认后后台会继续生成内容，并消耗现有运行预算。"
          : run?.next_action || run?.pause_reason || "等待作者开始当前卷。";
  return <main className="stack"><PageHeader title={`第 ${volume.volume_number} 卷导演台`} description="作者掌握书籍合同、剧情走向和封卷决定；预算内连续推进写作、审核与采用。" action={<StatusBadge value={volume.status} />} /><SyncStatus status={sync.status} label={syncLabel} lastSync={lastSync} retryTime={retryTime} refresh={retrySync} />{error && <ErrorState message={error} retry={retrySync} />}{actionError && <ErrorState message={actionError} retry={retrySync} />}{sync.status === "offline" && <div className="preview-warning" role="status"><AlertTriangle size={16} /><span>卷状态同步失败，保留最近一次数据。{retryTime ? `将在 ${retryTime} 自动重试；` : ""}可手动重试。</span><button className="secondary" onClick={retrySync}>立即重试</button></div>}{message && <div className="success-state" role="status">{message}</div>}<SectionCard title="运行状态"><div className="run-metrics"><span>已处理 {processedThisRun}{chapterBudget ? ` / ${chapterBudget}` : ""} 章</span><span>窗口 token：{usage.total_tokens || 0}</span><span>调用次数：{usage.calls || 0}</span><span>成本：{usage.cost_status === "UNKNOWN" ? "UNKNOWN" : usage.estimated_cost}</span></div>{runStatus?.id === run?.id && runStatus && <p className="muted" role="status">{runStatus.current_chapter_number ? `当前第 ${runStatus.current_chapter_number} 章` : "当前章节待确定"} · {runStatus.checkpoint_attempt !== null ? `检查点第 ${runStatus.checkpoint_attempt} 次尝试` : "尚无检查点尝试"}</p>}{run ? <RunRecoveryPanel run={run} nextAction={pauseMessage} /> : <p className="muted">等待作者开始当前卷。</p>}<div className="row"><button className="secondary" onClick={() => void runAction("retry")} disabled={!canRetry}><RotateCcw size={15} />重试</button><button className="secondary" onClick={() => void runAction("takeover")} disabled={!canTakeover}><UserRoundCog size={15} />接管</button><Link className="button secondary" href={chapterWorkbenchHref(params.id, statusForRun?.current_chapter_number)}>章节工作台</Link></div></SectionCard>{run?.pause_reason === "CHAPTER_WORLD_BRANCH_CONTEXT_REQUIRED" && <SectionCard title="确认未决世界信息" description="本章遇到尚未确认的世界状态。确认后会保留该回合未决，并从保存的检查点重试；不会把推测写成世界事实。">{resolutionCheckpoint?.available ? <><label className="field full"><span>给第 {resolutionCheckpoint.chapter_number} 章的写作指引</span><textarea value={worldResolutionGuidance} onChange={(event) => setWorldResolutionDraft({ target: worldResolutionTarget, guidance: event.target.value })} maxLength={4000} placeholder="例如：保持该信息未决，避免补写未经确认的原因或结果。" disabled={!canOperate} /></label><button onClick={() => void resolveWorldInformation()} disabled={!canOperate || !worldResolutionGuidance.trim()}><Play size={15} />{resolutionCheckpoint.turn_sequence !== undefined ? `确认第 ${resolutionCheckpoint.turn_sequence} 回合并从检查点恢复` : "确认并从检查点恢复"}</button></> : <p className="muted">{resolutionCheckpoint?.code === "MAX_RETRIES_REACHED" ? "该检查点的重试次数已用完，请接管运行或调整规划。" : "当前检查点已变化或不再符合处理条件，请刷新运行状态后再试。"}</p>}</SectionCard>}<SectionCard title="当前卷合同"><div className="task-summary"><div><small>卷目标</small><p>{volume.volume_goal || "未设置"}</p></div><div><small>核心冲突</small><p>{volume.core_conflict || "未设置"}</p></div><div><small>目标进度</small><p>{Math.round((progress.volume_goal_progress || 0) * 100)}%</p></div><div><small>完成判断</small><p>{progress.should_prepare_seal ? "可以提出封存建议" : "尚未满足封存条件，继续当前卷"}</p></div></div></SectionCard><SectionCard title="全书完结建议" description="检查全书合同与已采用章节证据，不会触发章节生成；是否完结仍由书籍合同设置决定。">{completionProposal ? <div className="task-summary"><div><small>建议状态</small><p>{bookCompletionStatusLabel(completionProposal.status)}</p></div>{typeof completionProposal.reason === "string" && completionProposal.reason.trim() ? <div><small>判断依据</small><p>{completionProposal.reason}</p></div> : null}{completionThreads.length ? <div><small>未解决线程</small><ul>{completionThreads.map((item, index) => <li key={`${item}-${index}`}>{item}</li>)}</ul></div> : null}{completionForeshadowings.length ? <div><small>未回收伏笔</small><ul>{completionForeshadowings.map((item, index) => <li key={`${item}-${index}`}>{item}</li>)}</ul></div> : null}{completionMissingEvents.length ? <div><small>未满足的全书必需事件</small><ul>{completionMissingEvents.map((item, index) => <li key={`${item}-${index}`}>{item}</li>)}</ul></div> : null}{completionForbiddenEvents.length ? <div><small>命中的禁止事件</small><ul>{completionForbiddenEvents.map((item, index) => <li key={`${item}-${index}`}>{item}</li>)}</ul></div> : null}{(completionThreads.length > 0 || completionForeshadowings.length > 0) && <div><Link className="button secondary" href={`/projects/${params.id}/continuity`}>打开连续性审查</Link></div>}</div> : <p className="muted">尚未检查全书完结条件。检查只读取合同和当前证据，不会调用模型。</p>}<div className="row"><button className="secondary" onClick={() => void requestBookCompletionProposal()} disabled={!canOperate}><CircleDot size={15} />检查全书完结建议</button>{completionProposalId && canConfirmBookCompletion(completionProposal) && <button onClick={() => void confirmBookCompletion()} disabled={!canOperate}><Lock size={15} />作者确认完结建议</button>}</div></SectionCard><SectionCard title="当前章节窗口" description="窗口最多 10 章，结束不等于本卷结束。"><div className="ai-live-sync" role="status" aria-live="polite"><span>运行状态：{run?.status || "未启动"}</span><span className="ai-live-sync-meta">本次已处理 {processedThisRun} / {chapterBudget || "-"} 章 · 本次 token {usedTokens.toLocaleString()} / {tokenBudget ? tokenBudget.toLocaleString() : "不限"} · 累计采用 {run?.context?.adopted_chapters || 0} 章</span></div>{(volume.windows || []).map((window) => <div className="section-heading" key={window.id}><span>第 {window.start_chapter_number}-{window.end_chapter_number} 章 · {chapterWindowStatusLabel(window.status)}</span><span className="muted">已规划 {window.actual_generated_count || 0} 章</span></div>)}{run?.pause_reason === "TOKEN_BUDGET_EXCEEDED" ? <div className="form-grid token-budget-control"><label className="field"><span>提高本次 token 上限 <small>当前 {tokenBudget.toLocaleString()} · 已用 {usedTokens.toLocaleString()}</small></span><input type="number" min={Math.max(tokenBudget, usedTokens) + 1} max={10000000} step={1000} value={tokenBudgetIncrease} onChange={(event) => setTokenBudgetIncrease(event.target.value)} placeholder={String(Math.max(tokenBudget * 2, usedTokens + 10000, 10000))} /></label><button onClick={() => void action("continue", { operational_token_budget: Number(tokenBudgetIncrease) })} disabled={!canContinue || !Number.isInteger(Number(tokenBudgetIncrease)) || Number(tokenBudgetIncrease) <= Math.max(tokenBudget, usedTokens) || Number(tokenBudgetIncrease) > 10000000}><Play size={15} />提高预算并从检查点继续</button></div> : <div className="row"><button onClick={() => void action("continue")} disabled={!canContinue}><Play size={15} />继续</button><button className="secondary" onClick={() => void action("pause", { reason: "作者暂停当前卷" })} disabled={!canPause}><Pause size={15} />暂停</button></div>}</SectionCard><SectionCard title="作者指导"><textarea className="field full" disabled={sealed || !canOperate} value={note} onChange={(event) => setNote(event.target.value)} placeholder="告诉 AI 当前窗口要强调什么；已采用正文和封存卷不会被重写。" /><div className="row"><button onClick={() => void guidance()} disabled={!canOperate || sealed || !note.trim()}><Send size={15} />提交指导</button><button className="secondary" onClick={() => void action("seal", { author_confirmed: true })} disabled={!canOperate || sealed || !progress.should_prepare_seal}><Lock size={15} />确认封存本卷</button><button className="secondary" onClick={() => void action("unseal", { reason: "作者要求重新规划" })} disabled={!canOperate || volume.status !== "SEALED"}><RotateCcw size={15} />解封</button></div></SectionCard></main>;
}

function SyncStatus({ status, label, lastSync, retryTime, refresh }: { status: LiveSyncState["status"]; label: string; lastSync: string; retryTime: string; refresh: () => void }) {
  return <div className={`ai-live-sync${status === "offline" ? " ai-live-sync-offline" : ""}`} role="status" aria-live="polite"><span>{status === "syncing" ? <LoaderCircle size={13} className="ai-live-spin" /> : status === "offline" ? <AlertTriangle size={13} /> : <CircleDot size={13} />}{label}</span><span className="ai-live-sync-meta">最近更新：{lastSync}{status === "offline" && retryTime ? ` · 下次重试 ${retryTime}` : ""}</span><button className="ai-live-refresh" onClick={refresh} disabled={status === "paused" || status === "syncing"} aria-label={status === "offline" ? "立即重试同步当前卷运行状态" : "刷新当前卷运行状态"}>{status === "offline" ? "立即重试" : "刷新"}</button></div>;
}
