"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  ArrowRight,
  BookOpen,
  Lock,
  Play,
  Plus,
  RotateCcw,
} from "lucide-react";
import { api, ApiError } from "../../../lib";
import {
  parseVolumePlanDraft,
  volumePlanDraftStorageKey,
  type VolumePlanDraft,
} from "../../../volume-plan-draft";
import {
  ErrorState,
  LoadingState,
  PageHeader,
  SectionCard,
  StatusBadge,
} from "../../../../components/ui/primitives";
import {
  createLivePoller,
  type LiveSyncState,
} from "../../../../components/live/live-poller";
import { continuityEvidenceChapterHref } from "../../../continuity-evidence-links";

type Volume = {
  id: string;
  volume_number: number;
  title?: string;
  status: string;
  estimated_chapter_start?: number;
  estimated_chapter_end?: number;
  actual_chapter_start?: number;
  actual_chapter_end?: number;
  volume_goal?: string;
  core_conflict?: string;
  target_closing_state?: Record<string, unknown>;
  completion_conditions?: unknown[];
  progress?: {
    volume_goal_progress?: number;
    should_prepare_seal?: boolean;
    unresolved_threads?: unknown[];
  };
  auto_cross_volume_checkpoint?: {
    status: string;
    run_id: string;
    source_snapshot_id: string;
    next_volume_id: string;
    missing_fields: string[];
  } | null;
  source_snapshot?: {
    id: string;
    available: boolean;
    volume_id?: string;
    version?: number;
    summary?: string | null;
    source_fingerprint?: string;
    formal_world_fingerprint?: string;
    chapter_start?: number;
    chapter_end?: number;
    adopted_chapter_count?: number;
    confirmed_fact_count?: number;
    character_count?: number;
    active_thread_count?: number;
    next_volume_hooks?: unknown[];
  } | null;
  windows?: Array<{
    id: string;
    start_chapter_number: number;
    end_chapter_number: number;
    status: string;
  }>;
};

const noVolumes: Volume[] = [];

const missingFieldLabels: Record<string, string> = {
  volume_goal: "下一卷目标",
  core_conflict: "核心冲突",
  target_closing_state: "结束状态",
};

function volumeActionSubmittedMessage(
  volumeNumber: number,
  path: "start" | "continue" | "extend" | "seal",
) {
  const action = {
    start: "开始",
    continue: "继续",
    extend: "扩展",
    seal: "封存",
  }[path];
  return `第 ${volumeNumber} 卷已提交${action}请求。`;
}

function volumesForProject(projectId: string, loadedProjectId: string | null, volumes: Volume[]) {
  return loadedProjectId === projectId ? volumes : noVolumes;
}

function filterVolumesByQuery(volumes: Volume[], query: string) {
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) return volumes;
  return volumes.filter((volume) =>
    [volume.title, volume.status, volume.volume_goal].some(
      (value) => typeof value === "string" && value.toLowerCase().includes(normalizedQuery),
    ),
  );
}

function draftSuccessorForVolume(volume: Volume, volumes: Volume[]) {
  return volumes.find((candidate) =>
    candidate.volume_number === volume.volume_number + 1 &&
    candidate.status === "DRAFT" &&
    candidate.source_snapshot?.volume_id === volume.id,
  ) ?? null;
}

type VolumeProjectScope = { projectId: string; generation: number };
type VolumeActionLock = {
  requestScope: VolumeProjectScope;
  volumeId: string;
  action: string;
};

function isCurrentVolumeProjectRequest(requestScope: VolumeProjectScope, currentScope: VolumeProjectScope) {
  return requestScope.projectId === currentScope.projectId && requestScope.generation === currentScope.generation;
}

const initialSyncState: LiveSyncState = {
  status: "paused",
  lastUpdatedAt: null,
  retryAt: null,
  failures: 0,
};

export default function VolumesPage({ params }: { params: { id: string } }) {
  const [volumes, setVolumes] = useState<Volume[]>([]);
  const [loadedProjectId, setLoadedProjectId] = useState<string | null>(null);
  const [volumeSearch, setVolumeSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [editingVolumeId, setEditingVolumeId] = useState<string | null>(null);
  const [sealConfirmationVolumeId, setSealConfirmationVolumeId] = useState<string | null>(null);
  const [planDraft, setPlanDraft] = useState<VolumePlanDraft>({
    goal: "",
    conflict: "",
    closingState: "{}",
  });
  const [planError, setPlanError] = useState("");
  const [planDraftStorageError, setPlanDraftStorageError] = useState<{ scope: string; message: string } | null>(null);
  const [planDraftEditedScope, setPlanDraftEditedScope] = useState<string | null>(null);
  const restoredDraftRef = useRef(false);
  const planDraftStorageScope = useRef({ projectId: params.id, volumeId: editingVolumeId, generation: 0 });
  if (planDraftStorageScope.current.projectId !== params.id || planDraftStorageScope.current.volumeId !== editingVolumeId) {
    planDraftStorageScope.current = {
      projectId: params.id,
      volumeId: editingVolumeId,
      generation: planDraftStorageScope.current.generation + 1,
    };
  }
  const pollerRef = useRef<ReturnType<typeof createLivePoller> | null>(null);
  const currentProjectScope = useRef<VolumeProjectScope>({ projectId: params.id, generation: 0 });
  if (currentProjectScope.current.projectId !== params.id) {
    currentProjectScope.current = { projectId: params.id, generation: currentProjectScope.current.generation + 1 };
  }
  const volumeActionLock = useRef<VolumeActionLock | null>(null);
  const [sync, setSync] = useState<LiveSyncState>(initialSyncState);
  const [syncProjectId, setSyncProjectId] = useState<string | null>(null);
  const projectVolumes = volumesForProject(params.id, loadedProjectId, volumes);
  const filteredVolumes = filterVolumesByQuery(projectVolumes, volumeSearch);
  const projectSync = syncProjectId === params.id ? sync : initialSyncState;
  const activePlanDraftStorageScope = `${params.id}\u0000${editingVolumeId}\u0000${planDraftStorageScope.current.generation}`;
  const visiblePlanDraftStorageError = planDraftStorageError?.scope === activePlanDraftStorageScope
    ? planDraftStorageError.message
    : null;
  const protectPlanDraftLeave = Boolean(editingVolumeId)
    && planDraftEditedScope === activePlanDraftStorageScope
    && Boolean(visiblePlanDraftStorageError);
  useEffect(() => {
    let cancelled = false;
    const projectId = params.id;
    if (volumeActionLock.current && !isCurrentVolumeProjectRequest(volumeActionLock.current.requestScope, currentProjectScope.current)) {
      volumeActionLock.current = null;
    }
    setLoadedProjectId(null);
    setVolumes([]);
    setVolumeSearch("");
    setEditingVolumeId(null);
    setSealConfirmationVolumeId(null);
    setPlanDraft({ goal: "", conflict: "", closingState: "{}" });
    setPlanError("");
    setPlanDraftStorageError(null);
    setPlanDraftEditedScope(null);
    setError("");
    setMessage("");
    setBusy(false);
    setSync(initialSyncState);
    setSyncProjectId(null);
    restoredDraftRef.current = false;
    const poller = createLivePoller({
      intervalMs: 2000,
      load: async (signal) => {
        const value: unknown = await api(`/projects/${projectId}/volumes`, {
          signal,
        });
        if (signal.aborted || cancelled) return;
        if (!Array.isArray(value)) throw new Error("INVALID_VOLUMES_RESPONSE");
        setVolumes(value as Volume[]);
        setLoadedProjectId(projectId);
      },
      onState: (state) => {
        if (!cancelled) { setSync(state); setSyncProjectId(projectId); }
      },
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
  }, [params.id]);
  useEffect(() => {
    if (editingVolumeId || restoredDraftRef.current || !projectVolumes.length) return;
    restoredDraftRef.current = true;
    for (const volume of projectVolumes) {
      const key = volumePlanDraftStorageKey(
        params.id,
        volume.id,
        volume.auto_cross_volume_checkpoint,
      );
      if (!key) continue;
      try {
        const raw = window.sessionStorage.getItem(key);
        const saved = parseVolumePlanDraft(raw);
        if (saved) {
          setPlanDraft(saved);
          setEditingVolumeId(volume.id);
          return;
        }
        if (raw !== null) window.sessionStorage.removeItem(key);
      } catch {
        return;
      }
    }
  }, [editingVolumeId, params.id, projectVolumes]);
  useEffect(() => {
    if (!editingVolumeId) return;
    const volume = projectVolumes.find((item) => item.id === editingVolumeId);
    const key = volume
      ? volumePlanDraftStorageKey(params.id, volume.id, volume.auto_cross_volume_checkpoint)
      : null;
    if (!key) return;
    const storageScope = activePlanDraftStorageScope;
    try {
      window.sessionStorage.setItem(key, JSON.stringify(planDraft));
      setPlanDraftStorageError((current) => current?.scope === storageScope ? null : current);
      setPlanDraftEditedScope((current) => current === storageScope ? null : current);
    } catch {
      setPlanDraftStorageError({
        scope: storageScope,
        message: "本机临时存储不可用；当前规划仍保留在页面中，请暂时不要离开此页面。",
      });
    }
  }, [editingVolumeId, params.id, planDraft, projectVolumes]);
  useEffect(() => {
    if (!protectPlanDraftLeave) return;

    const storageScope = planDraftStorageScope.current;
    const confirmMessage = "卷规划临时保存失败，离开后可能丢失刚才的修改。仍要离开吗？";
    let currentLocation = window.location.href;
    let currentHistoryState = window.history.state;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (planDraftStorageScope.current !== storageScope) return;
      event.preventDefault();
      event.returnValue = "";
    };
    const guardHistoryNavigation = (event: PopStateEvent) => {
      if (event.defaultPrevented || planDraftStorageScope.current !== storageScope) return;
      const previous = new URL(currentLocation);
      const destination = new URL(window.location.href);
      const samePathAndSearch = destination.pathname === previous.pathname && destination.search === previous.search;
      if (samePathAndSearch || window.confirm(confirmMessage)) {
        currentLocation = window.location.href;
        currentHistoryState = window.history.state;
        return;
      }

      event.stopImmediatePropagation();
      window.history.pushState(currentHistoryState, "", currentLocation);
    };
    const guardInternalNavigation = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey
        || planDraftStorageScope.current !== storageScope) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      const link = target.closest<HTMLAnchorElement>("a[href]");
      if (!link || link.hasAttribute("download") || (link.target && link.target.toLowerCase() !== "_self")) return;

      const destination = new URL(link.href, window.location.href);
      const currentPathAndSearch = `${window.location.pathname}${window.location.search}`;
      const destinationPathAndSearch = `${destination.pathname}${destination.search}`;
      if (destination.origin !== window.location.origin || destinationPathAndSearch === currentPathAndSearch) return;
      if (window.confirm(confirmMessage)) return;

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
  }, [protectPlanDraftLeave, activePlanDraftStorageScope]);
  function showActionError(reason: unknown, fallback: string) {
    setError(reason instanceof ApiError ? reason.message : fallback);
  }
  function beginVolumeAction(volumeId: string, actionName: string) {
    const requestScope = currentProjectScope.current;
    if (requestScope.projectId !== params.id) return null;
    if (volumeActionLock.current && isCurrentVolumeProjectRequest(volumeActionLock.current.requestScope, requestScope)) return null;

    const lock = { requestScope, volumeId, action: actionName };
    volumeActionLock.current = lock;
    return lock;
  }
  function releaseVolumeAction(lock: VolumeActionLock) {
    if (volumeActionLock.current === lock) volumeActionLock.current = null;
  }
  async function action(
    volume: Volume,
    path: "start" | "continue" | "extend" | "seal",
    body: Record<string, unknown> = {},
  ) {
    const lock = beginVolumeAction(volume.id, path);
    if (!lock) return;
    const requestScope = lock.requestScope;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await api(`/projects/${requestScope.projectId}/volumes/${volume.id}/${path}`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      if (!isCurrentVolumeProjectRequest(requestScope, currentProjectScope.current)) return;
      if (path === "seal") setSealConfirmationVolumeId(null);
      setMessage(volumeActionSubmittedMessage(volume.volume_number, path));
      pollerRef.current?.refresh();
    } catch (reason: unknown) {
      if (isCurrentVolumeProjectRequest(requestScope, currentProjectScope.current)) showActionError(reason, "卷操作失败");
    } finally {
      releaseVolumeAction(lock);
      if (isCurrentVolumeProjectRequest(requestScope, currentProjectScope.current)) setBusy(false);
    }
  }
  function confirmSeal(volume: Volume) {
    if (busy || sealConfirmationVolumeId !== volume.id) return;
    void action(volume, "seal", { author_confirmed: true });
  }
  async function startNextVolume(volume: Volume) {
    const lock = beginVolumeAction(volume.id, "start-next");
    if (!lock) return;
    const requestScope = lock.requestScope;
    setBusy(true);
    setError("");
    setMessage("");
    let successorPrepared = false;
    try {
      const result = (await api(
        `/projects/${requestScope.projectId}/volumes/${volume.id}/next`,
        { method: "POST" },
      )) as { volume: { id: string; volume_number: number } };
      successorPrepared = true;
      if (!isCurrentVolumeProjectRequest(requestScope, currentProjectScope.current)) return;
      await api(`/projects/${requestScope.projectId}/volumes/${result.volume.id}/start`, {
        method: "POST",
      });
      if (!isCurrentVolumeProjectRequest(requestScope, currentProjectScope.current)) return;
      setMessage(
        `第 ${result.volume.volume_number} 卷已开始，继续推进后续章节。`,
      );
      pollerRef.current?.refresh();
    } catch (reason: unknown) {
      if (isCurrentVolumeProjectRequest(requestScope, currentProjectScope.current)) {
        showActionError(reason, "无法开始下一卷");
        if (successorPrepared) pollerRef.current?.refresh();
      }
    } finally {
      releaseVolumeAction(lock);
      if (isCurrentVolumeProjectRequest(requestScope, currentProjectScope.current)) setBusy(false);
    }
  }
  function editSuccessorPlan(volume: Volume) {
    setPlanDraftStorageError(null);
    setPlanDraftEditedScope(null);
    setEditingVolumeId(volume.id);
    setPlanError("");
    const initialDraft = {
      goal: volume.volume_goal || "",
      conflict: volume.core_conflict || "",
      closingState: JSON.stringify(volume.target_closing_state || {}, null, 2),
    };
    let savedDraft: VolumePlanDraft | null = null;
    const key = volumePlanDraftStorageKey(params.id, volume.id, volume.auto_cross_volume_checkpoint);
    try {
      const raw = key ? window.sessionStorage.getItem(key) : null;
      savedDraft = parseVolumePlanDraft(raw);
      if (raw !== null && !savedDraft && key) window.sessionStorage.removeItem(key);
    } catch {
      // Fall back to the current server values when session storage is unavailable.
    }
    setPlanDraft(savedDraft || initialDraft);
  }
  async function resumeSuccessorRun(volume: Volume, savePlan: boolean) {
    const checkpoint = volume.auto_cross_volume_checkpoint;
    if (!checkpoint) return;
    const lock = beginVolumeAction(volume.id, savePlan ? "resume-save-plan" : "resume");
    if (!lock) return;
    const requestScope = lock.requestScope;
    setBusy(true);
    setError("");
    setPlanError("");
    setMessage("");
    try {
      if (savePlan) {
        if (!planDraft.goal.trim() || !planDraft.conflict.trim()) {
          setPlanError("请填写下一卷目标和核心冲突。");
          return;
        }
        let closingState: unknown;
        try {
          closingState = JSON.parse(planDraft.closingState);
        } catch {
          setPlanError("结束状态必须是有效的 JSON 对象。");
          return;
        }
        if (
          !closingState ||
          typeof closingState !== "object" ||
          Array.isArray(closingState) ||
          !Object.keys(closingState).length
        ) {
          setPlanError("结束状态需要填写至少一个可核对的正式世界字段。");
          return;
        }
        await api(`/projects/${requestScope.projectId}/volumes/${volume.id}/contract`, {
          method: "PATCH",
          body: JSON.stringify({
            volume_goal: planDraft.goal,
            core_conflict: planDraft.conflict,
            target_closing_state: closingState,
            author_note: "补齐自动跨卷下一卷规划",
          }),
        });
      }
      await api(
        `/projects/${requestScope.projectId}/author-guided-volume/runs/${checkpoint.run_id}/continue`,
        { method: "POST" },
      );
      if (!isCurrentVolumeProjectRequest(requestScope, currentProjectScope.current)) return;
      setPlanDraftStorageError(null);
      setPlanDraftEditedScope(null);
      setEditingVolumeId(null);
      setMessage(
        `第 ${volume.volume_number} 卷规划已${savePlan ? "保存并" : ""}从原运行检查点继续，剩余预算沿用。`,
      );
      const key = volumePlanDraftStorageKey(requestScope.projectId, volume.id, volume.auto_cross_volume_checkpoint);
      if (key) {
        try { window.sessionStorage.removeItem(key); } catch { /* Best effort cleanup. */ }
      }
      pollerRef.current?.refresh();
    } catch (reason: unknown) {
      if (isCurrentVolumeProjectRequest(requestScope, currentProjectScope.current)) showActionError(reason, "无法恢复原自动运行");
    } finally {
      releaseVolumeAction(lock);
      if (isCurrentVolumeProjectRequest(requestScope, currentProjectScope.current)) setBusy(false);
    }
  }
  const syncLabel =
    projectSync.status === "paused"
      ? "后台暂停同步"
      : projectSync.status === "syncing"
        ? "正在同步卷状态"
        : projectSync.status === "offline"
          ? "连接暂断，自动重试中"
          : "卷状态已同步";
  const lastUpdated = projectSync.lastUpdatedAt
    ? new Date(projectSync.lastUpdatedAt).toLocaleTimeString("zh-CN", {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      })
    : "尚未同步";
  if (loadedProjectId !== params.id && !(syncProjectId === params.id && projectSync.status === "offline")) return <LoadingState />;
  return (
    <main className="stack">
      <PageHeader
        title="卷总览"
        description="预估范围只用于规划参考；实际卷长和章节数由剧情完成条件与作者确认决定。"
        action={
          <Link
            className="button secondary"
            href={`/projects/${params.id}/director/volume`}
          >
            <BookOpen size={15} />
            当前卷导演
          </Link>
        }
      />
      <div
        className={`ai-live-sync${projectSync.status === "offline" ? " ai-live-sync-offline" : ""}`}
        aria-live="polite"
      >
        <span>
          {syncLabel}
          {projectSync.status === "offline" && projectVolumes.length > 0
            ? " · 保留已显示数据"
            : ""}
        </span>
        <span className="ai-live-sync-meta">最近更新：{lastUpdated}</span>
        <button
          className="ai-live-refresh"
          onClick={() => pollerRef.current?.refresh()}
          disabled={projectSync.status === "paused" || projectSync.status === "syncing"}
          aria-label={
            projectSync.status === "offline" ? "立即重试同步卷状态" : "刷新卷状态"
          }
        >
          <RotateCcw size={14} />
          {projectSync.status === "offline" ? "立即重试" : "刷新"}
        </button>
      </div>
      {error && (
        <ErrorState
          message={error}
          retry={() => {
            setError("");
            pollerRef.current?.refresh();
          }}
        />
      )}
      {message && (
        <div className="success-state" role="status">
          {message}
        </div>
      )}
      {!projectVolumes.length && !projectSync.lastUpdatedAt && projectSync.status !== "offline" ? (
        <LoadingState />
      ) : !projectVolumes.length ? (
        <p className="muted">
          {projectSync.status === "offline"
            ? "暂时无法同步卷总览，请重试。"
            : "当前还没有卷。"}
        </p>
      ) : (
        <div className="stack">
          <label className="field">
            <span>搜索卷标题、状态或目标</span>
            <input
              type="search"
              aria-label="搜索卷"
              value={volumeSearch}
              onChange={(event) => setVolumeSearch(event.target.value)}
              placeholder="输入卷名、状态或目标关键词"
            />
          </label>
          {filteredVolumes.length ? filteredVolumes.map((volume) => {
            const draftSuccessor = volume.status === "SEALED"
              ? draftSuccessorForVolume(volume, projectVolumes)
              : null;
            const recoverySourceVolume = volume.status === "DRAFT" && volume.source_snapshot?.volume_id
              ? projectVolumes.find((candidate) =>
                candidate.id === volume.source_snapshot?.volume_id &&
                candidate.status === "SEALED" &&
                candidate.volume_number + 1 === volume.volume_number,
              ) ?? null
              : null;
            const startingRecoveredSuccessor = busy &&
              volumeActionLock.current?.volumeId === volume.id &&
              volumeActionLock.current.action === "start";
            return (
            <SectionCard
              key={volume.id}
              title={`第 ${volume.volume_number} 卷 · ${volume.title || "未命名"}`}
              aside={<StatusBadge value={volume.status} />}
            >
              <div className="run-metrics">
                <span>
                  预估范围：{volume.estimated_chapter_start || "-"} -{" "}
                  {volume.estimated_chapter_end || "-"}
                </span>
                <span>
                  实际范围：{volume.actual_chapter_start || "-"} -{" "}
                  {volume.actual_chapter_end || "-"}
                </span>
                <span>
                  目标进度：
                  {Math.round(
                    (volume.progress?.volume_goal_progress || 0) * 100,
                  )}
                  %
                </span>
                <span>
                  未回收线程：{volume.progress?.unresolved_threads?.length || 0}
                </span>
              </div>
              <p className="muted">
                {volume.volume_goal || "当前卷尚未填写目标。"}
              </p>
              {recoverySourceVolume && (
                <p className="muted" role="status">
                  第 {volume.volume_number} 卷已从第 {recoverySourceVolume.volume_number} 卷的封存快照创建，但尚未开始。可在此卡片恢复启动。
                </p>
              )}
              {volume.source_snapshot && (
                <div className="continuity-reference">
                  <strong>承接快照</strong>
                  {volume.source_snapshot.available ? (
                    <>
                      <p>
                        {volume.source_snapshot.summary ||
                          "本卷从已封存的正式世界状态继续。"}
                      </p>
                      <div className="run-metrics">
                        <span>
                          来源卷：{volume.volume_number - 1} · 快照 v
                          {volume.source_snapshot.version}
                        </span>
                        <span>
                          采用章节：
                          {volume.source_snapshot.chapter_start || "-"}–
                          {volume.source_snapshot.chapter_end || "-"}（
                          {volume.source_snapshot.adopted_chapter_count || 0}{" "}
                          章）
                        </span>
                        <span>
                          确认事实：
                          {volume.source_snapshot.confirmed_fact_count || 0}
                        </span>
                        <span>
                          人物状态：
                          {volume.source_snapshot.character_count || 0}
                        </span>
                        <span>
                          活跃线程：
                          {volume.source_snapshot.active_thread_count || 0}
                        </span>
                      </div>
                      <code className="continuity-fingerprint">
                        快照 {volume.source_snapshot.id} · 状态指纹{" "}
                        {volume.source_snapshot.formal_world_fingerprint ||
                          volume.source_snapshot.source_fingerprint ||
                          "未提供"}
                      </code>
                      {Boolean(
                        volume.source_snapshot.next_volume_hooks?.length,
                      ) && (
                        <p>
                          承接钩子：
                          {volume.source_snapshot.next_volume_hooks
                            ?.map(String)
                            .join("；")}
                        </p>
                      )}
                    </>
                  ) : (
                    <p role="alert">承接快照不可读取，不能从此状态继续。</p>
                  )}
                </div>
              )}
              {volume.auto_cross_volume_checkpoint && (
                <div
                  className="cross-volume-checkpoint"
                  role="group"
                  aria-label={`第 ${volume.volume_number} 卷跨卷续写检查点`}
                >
                  <h3>跨卷续写检查点</h3>
                  <p>
                    沿用原自动运行与剩余预算。来源快照需与上一卷封存版本一致。
                  </p>
                  <div className="successor-contract-summary">
                    <div>
                      <small>下一卷目标</small>
                      <p>{volume.volume_goal || "待补"}</p>
                    </div>
                    <div>
                      <small>核心冲突</small>
                      <p>{volume.core_conflict || "待补"}</p>
                    </div>
                    <div>
                      <small>结束条件</small>
                      {volume.target_closing_state &&
                      Object.keys(volume.target_closing_state).length > 0 ? (
                        <pre>
                          {JSON.stringify(volume.target_closing_state, null, 2)}
                        </pre>
                      ) : volume.completion_conditions?.length ? (
                        <pre>
                          {JSON.stringify(volume.completion_conditions, null, 2)}
                        </pre>
                      ) : (
                        <p>待补</p>
                      )}
                    </div>
                  </div>
                  {volume.auto_cross_volume_checkpoint.missing_fields.length ? (
                    <>
                      <p className="field-error">
                        待补：
                        {volume.auto_cross_volume_checkpoint.missing_fields
                          .map((field) => missingFieldLabels[field] || field)
                          .join("、")}
                      </p>
                      {volume.source_snapshot?.available && (
                        <>
                          {editingVolumeId === volume.id ? (
                            <div className="form-grid successor-plan-form" aria-busy={busy}>
                              <label className="field full">
                                <span>下一卷目标</span>
                                <textarea
                                  value={planDraft.goal}
                                  disabled={busy}
                                  onChange={(event) => {
                                    setPlanDraftEditedScope(activePlanDraftStorageScope);
                                    setPlanDraft({
                                      ...planDraft,
                                      goal: event.target.value,
                                    });
                                  }}
                                />
                              </label>
                              <label className="field full">
                                <span>核心冲突</span>
                                <textarea
                                  value={planDraft.conflict}
                                  disabled={busy}
                                  onChange={(event) => {
                                    setPlanDraftEditedScope(activePlanDraftStorageScope);
                                    setPlanDraft({
                                      ...planDraft,
                                      conflict: event.target.value,
                                    });
                                  }}
                                />
                              </label>
                              <label className="field full">
                                <span>结束状态（JSON）</span>
                                <textarea
                                  value={planDraft.closingState}
                                  disabled={busy}
                                  onChange={(event) => {
                                    setPlanDraftEditedScope(activePlanDraftStorageScope);
                                    setPlanDraft({
                                      ...planDraft,
                                      closingState: event.target.value,
                                    });
                                  }}
                                  spellCheck={false}
                                  aria-describedby={`closing-state-help-${volume.id}`}
                                />
                                <small id={`closing-state-help-${volume.id}`}>
                                  填写能在正式人物、世界实体、故事线程或作品字段中核对的目标状态。
                                </small>
                              </label>
                              {planError && (
                                <p className="field-error" role="alert">
                                  {planError}
                                </p>
                              )}
                              {visiblePlanDraftStorageError && (
                                <p className="field-error" role="alert">
                                  {visiblePlanDraftStorageError}
                                </p>
                              )}
                              {busy && volumeActionLock.current?.action === "resume-save-plan" && (
                                <p className="muted field full" role="status">
                                  正在提交卷规划并恢复运行…
                                </p>
                              )}
                              <div className="row field full">
                                <button
                                  onClick={() =>
                                    void resumeSuccessorRun(volume, true)
                                  }
                                  disabled={busy}
                                >
                                  <Play size={15} />
                                  保存并从原检查点继续
                                </button>
                                <button
                                  className="secondary"
                                  onClick={() => {
                                    const key = volumePlanDraftStorageKey(params.id, volume.id, volume.auto_cross_volume_checkpoint);
                                    if (key) {
                                      try { window.sessionStorage.removeItem(key); } catch { /* Best effort cleanup. */ }
                                    }
                                    setPlanDraftStorageError(null);
                                    setPlanDraftEditedScope(null);
                                    setEditingVolumeId(null);
                                  }}
                                  disabled={busy}
                                >
                                  取消
                                </button>
                              </div>
                            </div>
                          ) : (
                            <button
                              className="secondary"
                              onClick={() => editSuccessorPlan(volume)}
                              disabled={busy}
                            >
                              补齐下一卷规划
                            </button>
                          )}
                        </>
                      )}
                    </>
                  ) : (
                    <>
                      <p>目标、冲突和结束状态已齐备。</p>
                      <button
                        onClick={() => void resumeSuccessorRun(volume, false)}
                        disabled={busy}
                      >
                        <Play size={15} />
                        从原检查点继续
                      </button>
                    </>
                  )}
                </div>
              )}
              <div className="row">
                {volume.status !== "SEALED" &&
                  !(
                    volume.auto_cross_volume_checkpoint &&
                    volume.status === "DRAFT"
                  ) && (
                    <button
                      onClick={() =>
                        void action(
                          volume,
                          volume.status === "DRAFT" ? "start" : "continue",
                        )
                      }
                      disabled={busy}
                    >
                      <Play size={15} />
                      {recoverySourceVolume
                        ? startingRecoveredSuccessor ? "正在启动已创建的下一卷…" : "启动已创建的下一卷"
                        : volume.status === "DRAFT" ? "开始本卷" : "继续本卷"}
                    </button>
                  )}
                {volume.status !== "SEALED" &&
                  !(
                    volume.auto_cross_volume_checkpoint &&
                    volume.status === "DRAFT"
                  ) && (
                    <button
                      className="secondary"
                      onClick={() =>
                        void action(volume, "extend", { window_size: 5 })
                      }
                      disabled={busy}
                    >
                      <Plus size={15} />
                      扩展当前卷
                    </button>
                  )}
                {volume.progress?.should_prepare_seal &&
                  volume.status !== "SEALED" &&
                  !(
                    volume.auto_cross_volume_checkpoint &&
                    volume.status === "DRAFT"
                  ) && (
                    sealConfirmationVolumeId === volume.id ? (
                      <div
                        className="preview-warning field full"
                        role="group"
                        aria-label={`第 ${volume.volume_number} 卷封存确认`}
                      >
                        <p>
                          确认封存第 {volume.volume_number} 卷？系统将保存不可变连续性快照，供后续卷承接。
                        </p>
                        <div className="row">
                          <button
                            onClick={() => confirmSeal(volume)}
                            disabled={busy}
                          >
                            <Lock size={15} />
                            {busy ? "正在封存…" : "确认封存"}
                          </button>
                          <button
                            className="secondary"
                            onClick={() => setSealConfirmationVolumeId(null)}
                            disabled={busy}
                          >
                            取消
                          </button>
                          {busy && (
                            <span className="muted" role="status">
                              正在封存本卷并保存连续性快照…
                            </span>
                          )}
                        </div>
                      </div>
                    ) : (
                      <button
                        className="secondary"
                        onClick={() => setSealConfirmationVolumeId(volume.id)}
                        disabled={busy}
                      >
                        <Lock size={15} />
                        封存本卷
                      </button>
                    )
                  )}
                {volume.status === "SEALED" &&
                  !draftSuccessor &&
                  !projectVolumes.some(
                    (candidate) =>
                      candidate.volume_number === volume.volume_number + 1 &&
                      candidate.auto_cross_volume_checkpoint?.status ===
                        "AWAITING_AUTHOR_PLAN",
                  ) && (
                    <>
                      <span className="muted">
                        <Lock size={14} />
                        已封存，仅可读取快照
                      </span>
                      <button
                        className="secondary"
                        onClick={() => void startNextVolume(volume)}
                        disabled={busy}
                      >
                        <ArrowRight size={15} />
                        开始下一卷并继续写作
                      </button>
                    </>
                  )}
                <Link
                  className="button secondary"
                  href={
                    "/projects/" +
                    params.id +
                    "/director/volume?volume=" +
                    volume.id
                  }
                >
                  查看导演台 <ArrowRight size={15} />
                </Link>
              </div>
              {volume.windows?.length ? (
                <div className="completed-chapters">
                  {volume.windows.map((window) => {
                    const chapterHref = continuityEvidenceChapterHref(
                      params.id,
                      window.start_chapter_number,
                    );
                    return (
                      <div className="row" key={window.id}>
                        <span>
                          窗口 {window.start_chapter_number}-
                          {window.end_chapter_number} · {window.status}
                        </span>
                        {chapterHref ? (
                          <Link className="button secondary" href={chapterHref}>
                            打开首章
                          </Link>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </SectionCard>
          );}) : (
            <p className="muted" role="status">
              没有匹配的卷。请更换关键词或
              <button type="button" className="secondary" onClick={() => setVolumeSearch("")}>
                清除搜索
              </button>
              。
            </p>
          )}
        </div>
      )}
    </main>
  );
}
