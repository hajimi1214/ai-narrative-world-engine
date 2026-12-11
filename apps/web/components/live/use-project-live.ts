"use client";

import { useEffect, useRef, useState } from "react";
import { api, apiUrl } from "../../app/lib";
import type { RunSummary } from "../../app/run-recovery";
import { createLivePoller, type LiveSyncState } from "./live-poller";

export type Trace = { id: string; stage?: string; status?: string; model?: string | null; latency_ms?: number | null; error_code?: string | null; created_at?: string | null; completed_at?: string | null; source_type?: string | null; validation_report?: { live_phase?: string; live_message?: string; generation_warning?: string } };
export type AutoRun = RunSummary & { updated_at?: string; steps?: Array<{ id: string; stage?: string; status?: string; error_code?: string; started_at?: string; completed_at?: string; usage_metrics?: { model?: string; latency_ms?: number } }> };
export type LiveSession = { id: string; label: string; model?: string | null; phase: string; message: string; preview: string; total_chars: number; status: string; started_at: string; updated_at: string; completed_at?: string | null; error_code?: string | null };

type ProjectLiveSnapshot = {
  projectId: string;
  execution: Trace[];
  autoRuns: AutoRun[];
  liveSessions: LiveSession[];
  sync: LiveSyncState;
  streamState: "paused" | "connecting" | "live" | "recovering";
  lastStreamAt: number | null;
};

function emptyProjectLiveSnapshot(projectId: string): ProjectLiveSnapshot {
  return {
    projectId,
    execution: [],
    autoRuns: [],
    liveSessions: [],
    sync: { status: "paused", lastUpdatedAt: null, retryAt: null, failures: 0 },
    streamState: "connecting",
    lastStreamAt: null,
  };
}

export function useProjectLive(projectId: string) {
  const [snapshot, setSnapshot] = useState(() => emptyProjectLiveSnapshot(projectId));
  const visibleSnapshot = snapshot.projectId === projectId ? snapshot : emptyProjectLiveSnapshot(projectId);
  const pollerRef = useRef<ReturnType<typeof createLivePoller> | null>(null);

  useEffect(() => {
    let alive = true;
    let liveRevision = 0;
    let stream: EventSource | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    setSnapshot(emptyProjectLiveSnapshot(projectId));
    const updateSnapshot = (update: (current: ProjectLiveSnapshot) => ProjectLiveSnapshot) => {
      if (!alive) return;
      setSnapshot((current) => {
        if (!alive) return current;
        return update(current.projectId === projectId ? current : emptyProjectLiveSnapshot(projectId));
      });
    };
    const poller = createLivePoller({
      onState: (state) => updateSnapshot((current) => ({ ...current, sync: state })),
      load: async (signal) => {
        const revisionAtStart = liveRevision;
        const results = await Promise.allSettled([
          api(`/projects/${projectId}/execution-traces?limit=18`, { signal }) as Promise<Trace[]>,
          api(`/projects/${projectId}/auto-director/runs?limit=3&step_limit=24`, { signal }) as Promise<AutoRun[]>,
          api(`/projects/${projectId}/ai-live`, { signal }) as Promise<LiveSession[]>,
        ]);
        if (!alive || signal.aborted) return;
        updateSnapshot((current) => ({
          ...current,
          execution: results[0].status === "fulfilled" && Array.isArray(results[0].value) ? results[0].value : current.execution,
          autoRuns: results[1].status === "fulfilled" && Array.isArray(results[1].value) ? results[1].value : current.autoRuns,
          // A newer SSE snapshot must not be replaced by a slower HTTP response.
          liveSessions: results[2].status === "fulfilled" && Array.isArray(results[2].value) && liveRevision === revisionAtStart ? results[2].value : current.liveSessions,
        }));
        if (results.some((result) => result.status === "rejected" || !Array.isArray(result.value))) throw new Error("LIVE_SYNC_INCOMPLETE");
      },
    });
    pollerRef.current = poller;
    const clearReconnectTimer = () => {
      if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    };
    const closeStream = () => { stream?.close(); stream = null; };
    const scheduleReconnect = () => {
      if (!alive || document.hidden || stream || reconnectTimer !== undefined) return;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = undefined;
        if (!alive || document.hidden) return;
        connectStream();
      }, 1000);
    };
    const connectStream = () => {
      if (stream || !alive || document.hidden) return;
      if (typeof EventSource === "undefined") { updateSnapshot((current) => ({ ...current, streamState: "recovering" })); return; }
      updateSnapshot((current) => ({ ...current, streamState: "connecting" }));
      let connection: EventSource;
      try { connection = new EventSource(`${apiUrl}/projects/${projectId}/ai-live/stream`); }
      catch { updateSnapshot((current) => ({ ...current, streamState: "recovering" })); scheduleReconnect(); return; }
      stream = connection;
      connection.onopen = () => {
        if (alive && stream === connection) {
          clearReconnectTimer();
          updateSnapshot((current) => ({ ...current, streamState: "live" }));
        }
      };
      connection.onerror = () => {
        if (!alive || stream !== connection) return;
        connection.close();
        stream = null;
        updateSnapshot((current) => ({ ...current, streamState: "recovering" }));
        scheduleReconnect();
      };
      connection.addEventListener("snapshot", (event: Event) => {
        if (!alive || document.hidden || stream !== connection) return;
        try {
          const sessions = JSON.parse((event as MessageEvent).data).sessions;
          if (!Array.isArray(sessions)) throw new Error("INVALID_LIVE_SNAPSHOT");
          liveRevision += 1;
          clearReconnectTimer();
          updateSnapshot((current) => ({ ...current, liveSessions: sessions, lastStreamAt: Date.now(), streamState: "live" }));
        } catch { updateSnapshot((current) => ({ ...current, streamState: "recovering" })); }
      });
    };
    const visibilityChanged = () => {
      poller.setPaused(document.hidden);
      if (document.hidden) { clearReconnectTimer(); closeStream(); updateSnapshot((current) => ({ ...current, streamState: "paused" })); }
      else connectStream();
    };
    document.addEventListener("visibilitychange", visibilityChanged);
    visibilityChanged();
    return () => {
      alive = false;
      poller.dispose();
      if (pollerRef.current === poller) pollerRef.current = null;
      document.removeEventListener("visibilitychange", visibilityChanged);
      clearReconnectTimer();
      closeStream();
    };
  }, [projectId]);

  return {
    execution: visibleSnapshot.execution,
    autoRuns: visibleSnapshot.autoRuns,
    liveSessions: visibleSnapshot.liveSessions,
    sync: visibleSnapshot.sync,
    streamState: visibleSnapshot.streamState,
    lastStreamAt: visibleSnapshot.lastStreamAt,
    refresh: () => { if (snapshot.projectId === projectId) pollerRef.current?.refresh(); },
  };
}
