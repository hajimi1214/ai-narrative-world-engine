"use client";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { api, ApiError } from "../../../lib";
import { term } from "../../../terminology";
import { EmptyState, ErrorState, LoadingState } from "../../../../components/ui/primitives";

type RecoveryCandidateResponse = {
  candidate: { id: string; candidate_type?: string | null; status?: string | null; initial_error_code?: string | null; current_version_number?: number | string | null; source_trace_id?: string | null; created_at?: string };
  available_actions: string[];
};

function isRecoveryCandidateResponse(value: unknown): value is RecoveryCandidateResponse {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  if (!item.candidate || typeof item.candidate !== "object" || Array.isArray(item.candidate)) return false;
  const candidate = item.candidate as Record<string, unknown>;
  const textFields = [candidate.candidate_type, candidate.status, candidate.initial_error_code, candidate.source_trace_id];
  const version = candidate.current_version_number;
  return typeof candidate.id === "string" && candidate.id.length > 0 && candidate.id.trim() === candidate.id
    && Array.isArray(item.available_actions) && item.available_actions.every((action) => typeof action === "string")
    && textFields.every((field) => field === undefined || field === null || typeof field === "string")
    && (version === undefined || version === null || typeof version === "number" || typeof version === "string");
}

export default function RecoveryCandidatesPage({ params }: { params: { id: string } }) {
  const [items, setItems] = useState<RecoveryCandidateResponse[]>([]);
  const [filter, setFilter] = useState<"all" | "actionable">("all");
  const [search, setSearch] = useState("");
  const [loadState, setLoadState] = useState<{ projectId: string; status: "loading" | "failed" | "ready"; error?: string }>({ projectId: params.id, status: "loading" });
  const requestSequence = useRef(0);
  const loadController = useRef<AbortController | null>(null);
  const load = useCallback(async () => {
    const projectId = params.id;
    const requestId = ++requestSequence.current;
    loadController.current?.abort();
    const controller = new AbortController();
    loadController.current = controller;
    setItems([]);
    setLoadState({ projectId, status: "loading" });
    try {
      const response = await api(`/projects/${projectId}/recovery-candidates`, { signal: controller.signal });
      if (controller.signal.aborted || requestId !== requestSequence.current) return;
      if (!Array.isArray(response) || !response.every(isRecoveryCandidateResponse)) throw new Error("暂时无法读取恢复候选。");
      const nextItems = response;
      setItems(nextItems);
      setLoadState({ projectId, status: "ready" });
    } catch (reason) {
      if (controller.signal.aborted || requestId !== requestSequence.current) return;
      setLoadState({ projectId, status: "failed", error: reason instanceof ApiError ? reason.message : "暂时无法读取恢复候选。" });
    } finally {
      if (loadController.current === controller) loadController.current = null;
    }
  }, [params.id]);
  useEffect(() => {
    void load();
    return () => {
      requestSequence.current += 1;
      loadController.current?.abort();
      loadController.current = null;
    };
  }, [load]);
  useEffect(() => {
    setSearch("");
    setFilter("all");
  }, [params.id]);

  const state = loadState.projectId === params.id ? loadState : { projectId: params.id, status: "loading" as const };
  const normalizedSearch = search.trim().toLowerCase();
  const visibleItems = items.filter((item) => {
    const candidate = item.candidate;
    const matchesSearch = !normalizedSearch || [
      candidate.id,
      candidate.candidate_type,
      candidate.status,
      candidate.initial_error_code,
      candidate.source_trace_id,
    ].some((value) => typeof value === "string" && value.toLowerCase().includes(normalizedSearch));
    const matchesFilter = filter !== "actionable"
      || (Array.isArray(item.available_actions) && item.available_actions.length > 0);
    return matchesSearch && matchesFilter;
  });

  return <main className="stack"><header className="page-header"><div><h1>恢复中心</h1><p className="muted">这里只是在修改候选结果，不会直接修改正式世界。</p></div><button className="secondary" onClick={() => void load()} disabled={state.status === "loading"}><RefreshCw size={15} />刷新</button></header>{state.status === "loading" ? <LoadingState /> : state.status === "failed" ? <ErrorState message={state.error || "暂时无法读取恢复候选。"} retry={() => void load()} /> : items.length ? <section className="stack"><label className="field"><span>搜索恢复候选</span><input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="候选 ID、类型、状态、错误代码或来源追踪 ID" /></label><div className="filter-chips" role="group" aria-label="筛选恢复候选"><button type="button" className={filter === "all" ? "active" : "secondary"} aria-pressed={filter === "all"} onClick={() => setFilter("all")}>全部</button><button type="button" className={filter === "actionable" ? "active" : "secondary"} aria-pressed={filter === "actionable"} onClick={() => setFilter("actionable")}>可处理</button></div><small className="muted" role="status" aria-live="polite">匹配 {visibleItems.length} / {items.length} 个恢复候选</small>{visibleItems.length ? visibleItems.map((item) => <article className="panel" key={item.candidate.id}><h2>{term(item.candidate.candidate_type)} · {term(item.candidate.status)}</h2><p>初始错误：{term(item.candidate.initial_error_code)}</p><p>当前版本：{item.candidate.current_version_number} · 来源追踪：{item.candidate.source_trace_id}</p><p>可执行操作：{item.available_actions.map(term).join("、") || "-"}</p><Link className="button secondary" href={`/projects/${params.id}/recovery-candidates/${item.candidate.id}`}>查看详情</Link></article>) : normalizedSearch ? <EmptyState title="没有匹配结果" description="更换关键词，或清除搜索与筛选条件。" action={<button className="secondary" type="button" onClick={() => { setSearch(""); setFilter("all"); }}>清除搜索与筛选</button>} /> : <EmptyState title="当前没有可处理的恢复候选" description="所有候选当前都没有可执行操作。" />}</section> : <EmptyState title="当前没有待处理的恢复候选" description="发生可恢复的运行问题后，候选结果会显示在这里。" />}</main>;
}
