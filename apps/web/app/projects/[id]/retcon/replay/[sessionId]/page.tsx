"use client";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { api } from "../../../../../lib";

export default function ReplayWorkspace({ params }: { params: { id: string; sessionId: string } }) {
  const client = useQueryClient(); const [confirm, setConfirm] = useState(false); const [stepError, setStepError] = useState(""); const [commitError, setCommitError] = useState("");
  const query = useQuery({ queryKey: ["replay-session", params.id, params.sessionId], queryFn: () => api(`/projects/${params.id}/retcon/replay-sessions/${params.sessionId}`) as Promise<any> });
  const step = useMutation({ mutationFn: () => api(`/projects/${params.id}/retcon/replay-sessions/${params.sessionId}/step`, { method: "POST" }), onMutate: () => setStepError(""), onSuccess: () => { setStepError(""); client.invalidateQueries({ queryKey: ["replay-session", params.id, params.sessionId] }); }, onError: (reason) => setStepError(reason instanceof Error && reason.message ? reason.message : "执行下一步失败，请重试。") });
  const commit = useMutation({ mutationFn: () => api(`/projects/${params.id}/retcon/replay-sessions/${params.sessionId}/commit`, { method: "POST", body: JSON.stringify({ explicit_confirmation: true }) }), onMutate: () => setCommitError(""), onSuccess: () => { setConfirm(false); client.invalidateQueries({ queryKey: ["replay-session", params.id, params.sessionId] }); }, onError: () => setCommitError("采用新的历史失败，请重试。") });
  if (query.isLoading) return <main className="stack"><p>正在读取历史重演状态……</p></main>;
  if (query.isError) return <main className="stack"><section className="preview-warning" role="alert"><span>暂时无法读取历史重演状态。</span><button type="button" className="secondary" onClick={() => void query.refetch()} disabled={query.isFetching}>{query.isFetching ? "正在重试…" : "重试"}</button></section></main>;
  const data = query.data; const total = data.queue?.length || 0; const ready = data.cursor >= total && data.status === "RUNNING"; const terminal = ["COMPLETED", "ABORTED", "BLOCKED"].includes(data.status);
  return <main className="stack"><header className="page-header"><div><h1>历史重演</h1><p>按照冻结的因果计划逐场验证和重演历史。</p></div><span className="status-badge">{data.status === "BLOCKED" ? "重演已阻断" : data.status === "COMPLETED" ? "重演已完成" : data.status === "ABORTED" ? "重演已中止" : `${data.cursor} / ${total}`}</span></header>
    {data.status === "BLOCKED" && <section className="preview-warning"><strong>历史重演已停止</strong><p>{data.failure_report?.code || "需要人工检查"}</p></section>}
    {data.status === "COMPLETED" && <p className="success-note" role="status">历史重演已完成。</p>}
    {data.status === "ABORTED" && <p className="preview-warning" role="status">历史重演已中止。</p>}
    {terminal && <p><Link className="button secondary" href={`/projects/${params.id}/retcon`}>返回历史改写列表</Link></p>}
    <section className="section-card"><h2>重演队列</h2><div className="resource-list">{(data.queue || []).map((item: any, index: number) => <article className="resource-row" key={`${item.scene_id}-${index}`}><div><strong>场景 {item.sequence}</strong><small>{item.mode === "REPLAY" ? "重新演出" : "验证保留"} · {item.reason}</small></div><span>{index < data.cursor ? "已完成" : index === data.cursor ? "当前" : "等待"}</span></article>)}</div></section>
    {stepError && <p className="field-error" role="alert">{stepError}</p>}
    <div className="actions">{!terminal && !ready && <button onClick={() => step.mutate()} disabled={step.isPending}>{step.isPending ? "正在执行下一步…" : stepError ? "重试下一步" : "执行下一步"}</button>}{ready && <button onClick={() => setConfirm(true)}>采用新的历史</button>}</div>
    {confirm && <div className="dialog-backdrop"><div className="dialog" aria-busy={commit.isPending}><h2>确认采用新的历史</h2>{commit.isPending && <p role="status">正在采用新的历史，请稍候。</p>}<p>这会激活新的场景历史，并解除当前世界的等待重演状态。</p>{commitError && <p className="field-error" role="alert">{commitError}</p>}<footer><button className="secondary" type="button" onClick={() => setConfirm(false)} disabled={commit.isPending}>取消</button><button type="button" onClick={() => commit.mutate()} disabled={commit.isPending}>{commit.isPending ? "正在采用…" : "确认采用"}</button></footer></div></div>}
  </main>;
}
