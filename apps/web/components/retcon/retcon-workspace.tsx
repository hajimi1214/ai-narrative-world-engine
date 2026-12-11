"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { useMutation, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query";
import { Download, Plus, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { api, ApiError } from "../../app/lib";
import { displayStatus, term } from "../../app/terminology";
import { EmptyState, ErrorState, LoadingState, PageHeader, SectionCard, StatusBadge } from "../ui/primitives";

function replaySessionHref(projectId: string, sessionId: unknown): string | null {
  return typeof sessionId === "string" && sessionId.trim()
    ? `/projects/${projectId}/retcon/replay/${sessionId}`
    : null;
}

function filterRetconRequests(items: any[], status: string) {
  return status === "all"
    ? items
    : items.filter((item) => (item.effective_status || item.status) === status);
}

function currentRetconRequestFilter(
  selection: { projectId: string; generation: number; value: string } | null,
  scope: { projectId: string; generation: number },
) {
  return selection?.projectId === scope.projectId && selection.generation === scope.generation
    ? selection.value
    : "all";
}

function safeRetconProjectId(projectId: string) {
  return projectId.replace(/[^a-zA-Z0-9_-]/g, "") || "project";
}

function downloadRetconImpactPlan(projectId: string, plan: any, items: any[]) {
  const blob = new Blob([JSON.stringify({ plan, items }, null, 2)], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `retcon-impact-plan-${safeRetconProjectId(projectId)}-v${plan.version}.json`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function RetconWorkspace({ projectId }: { projectId: string }) {
  const router=useRouter(); const client=useQueryClient(); const [open,setOpen]=useState(false); const [revisionId,setRevisionId]=useState(""); const [reason,setReason]=useState(""); const [rollbackId,setRollbackId]=useState<string | null>(null);
  const requestFilterScope = useRef({ projectId, generation: 0 });
  if (requestFilterScope.current.projectId !== projectId) {
    requestFilterScope.current = { projectId, generation: requestFilterScope.current.generation + 1 };
  }
  const [requestStatusSelection, setRequestStatusSelection] = useState(() => ({ ...requestFilterScope.current, value: "all" }));
  const requestStatusFilter = currentRetconRequestFilter(requestStatusSelection, requestFilterScope.current);
  const setRequestStatusFilter = (value: string) => setRequestStatusSelection({ ...requestFilterScope.current, value });
  const currentProjectId = useRef(projectId);
  currentProjectId.current = projectId;
  const revisions=useQuery({queryKey:["revisions",projectId],queryFn:()=>api(`/projects/${projectId}/revisions`) as Promise<any[]>}); const requests=useQuery({queryKey:["retcon-requests",projectId],queryFn:()=>api(`/projects/${projectId}/retcon/requests`) as Promise<any[]>}); const applications=useQuery({queryKey:["retcon-applications",projectId],queryFn:()=>api(`/projects/${projectId}/retcon/applications`) as Promise<any[]>});
  const create=useMutation({mutationFn:()=>api(`/projects/${projectId}/retcon/requests`,{method:"POST",body:JSON.stringify({source_revision_id:revisionId,reason})}),onSuccess:()=>{toast.success("历史改写请求已创建");setOpen(false);client.invalidateQueries({queryKey:["retcon-requests",projectId]})},onError:(e:Error)=>toast.error(`创建失败：${e.message}`)}); const analyze=useMutation({mutationKey:["retcon-analyze",projectId],mutationFn:(id:string)=>api(`/projects/${projectId}/retcon/requests/${id}/analyze`,{method:"POST"}),onSuccess:()=>{toast.success("影响分析完成");client.invalidateQueries({queryKey:["retcon-requests",projectId]})},onError:(e:Error)=>toast.error(`分析失败：${(e as ApiError).message||e.message}`)}); const abort=useMutation({mutationKey:["retcon-abort",projectId],mutationFn:(id:string)=>api(`/projects/${projectId}/retcon/requests/${id}/abort`,{method:"POST"}),onSuccess:()=>{toast.success("已放弃历史改写");client.invalidateQueries({queryKey:["retcon-requests",projectId]})},onError:(e:Error)=>toast.error(`放弃失败：${(e as ApiError).message||e.message}`)}); const pendingAnalyzes=useMutationState({filters:{mutationKey:["retcon-analyze",projectId],status:"pending"},select:(mutation)=>mutation.state.variables}) as string[]; const pendingAborts=useMutationState({filters:{mutationKey:["retcon-abort",projectId],status:"pending"},select:(mutation)=>mutation.state.variables}) as string[];
  const pendingReplayLocks = useRef(new Set<string>());
  const replay = useMutation({
    mutationKey: ["retcon-replay", projectId],
    mutationFn: (id: string) => api(`/projects/${projectId}/retcon/applications/${id}/replay-sessions`, { method: "POST" }) as Promise<{ id?: unknown }>,
    onSuccess: (session) => {
      if (currentProjectId.current !== projectId) return;
      const href = replaySessionHref(projectId, session?.id);
      if (!href) {
        toast.error("无法开始历史重演：未收到有效会话 ID，请重试。");
        return;
      }
      toast.success("历史重演已开始");
      router.push(href);
    },
    onError: (error: Error) => {
      if (currentProjectId.current === projectId) toast.error(`无法开始历史重演：${(error as ApiError).message || error.message}`);
    },
    onSettled: (_session, _error, applicationId) => {
      pendingReplayLocks.current.delete(`${projectId}\u0000${applicationId}`);
    },
  });
  const pendingReplayApplicationIds = useMutationState({
    filters: { mutationKey: ["retcon-replay", projectId], status: "pending" },
    select: (mutation) => mutation.state.variables,
  }) as string[];
  const requestItems = requests.data || [];
  const requestStatuses = Array.from(new Set(requestItems
    .map((item) => item.effective_status || item.status)
    .filter((status): status is string => typeof status === "string" && Boolean(status))));
  const visibleRequests = filterRetconRequests(requestItems, requestStatusFilter);
  const startReplay = (applicationId: string) => {
    const lockKey = `${projectId}\u0000${applicationId}`;
    if (pendingReplayApplicationIds.includes(applicationId) || pendingReplayLocks.current.has(lockKey)) return;
    pendingReplayLocks.current.add(lockKey);
    replay.mutate(applicationId);
  };
  const rollback=useMutation({mutationFn:(id:string)=>api(`/projects/${projectId}/retcon/applications/${id}/rollback`,{method:"POST"}),onSuccess:()=>{toast.success("历史修改已回滚，旧认知已重新启用");setRollbackId(null);client.invalidateQueries({queryKey:["retcon-applications",projectId]});client.invalidateQueries({queryKey:["retcon-requests",projectId]})},onError:(e:Error)=>toast.error(`回滚失败：${(e as ApiError).message||e.message}`)});
  if(revisions.isLoading||requests.isLoading)return <LoadingState/>; if(revisions.isError||requests.isError)return <ErrorState message="暂时无法读取历史改写数据。" retry={()=>{void revisions.refetch();void requests.refetch()}}/>;
  return <main className="stack"><PageHeader title="历史改写" description="预览修改世界事实后会影响哪些历史。" action={<button onClick={()=>setOpen(true)} disabled={create.isPending}><Plus size={15}/> {create.isPending?"正在创建…":"新建影响分析"}</button>}/><section className="preview-warning"><ShieldCheck size={18}/><span><strong>作者确认后才会修改正式世界。</strong> 应用后世界会暂停推进，等待未来的历史重演。</span></section><SectionCard title="历史改写请求">{requestItems.length > 0 && <div className="filter-chips" role="group" aria-label="筛选历史改写请求状态"><button type="button" className={requestStatusFilter === "all" ? "active" : "secondary"} aria-pressed={requestStatusFilter === "all"} onClick={() => setRequestStatusFilter("all")}>全部</button>{requestStatuses.map((status) => <button type="button" key={status} className={requestStatusFilter === status ? "active" : "secondary"} aria-pressed={requestStatusFilter === status} onClick={() => setRequestStatusFilter(status)}>{displayStatus(status)}</button>)}</div>}<div className="resource-list">{requestItems.length === 0 ? <EmptyState title="还没有历史改写请求" description="从已完成预览的世界修订开始，生成一份可审计的因果影响计划。"/> : visibleRequests.length > 0 ? visibleRequests.map(item=>{const actions=item.available_actions||[];const applied=item.effective_status==="APPLIED_PENDING_REPLAY"||item.effective_status==="ROLLED_BACK";return <article className="resource-row" key={item.id}><div><div className="resource-title">{applied?(item.effective_status==="ROLLED_BACK"?"已回滚":"已应用 · 等待历史重演"):item.effective_status==="STALE"?"计划已过期":item.latest_plan?.earliest_affected_sequence?`从场景 ${item.latest_plan.earliest_affected_sequence} 起`:"待分析的世界修改"}</div><small>{item.reason}</small></div><span>计划 v{item.current_plan_version||0}</span><StatusBadge value={displayStatus(item.effective_status||item.status)}/><div className="actions">{item.latest_plan&&<Link className="button secondary" href={`/projects/${projectId}/retcon/plans/${item.latest_plan.id}`}>查看影响</Link>}{actions.includes("ANALYZE")&&<button onClick={()=>analyze.mutate(item.id)} disabled={pendingAnalyzes.includes(item.id)}>{pendingAnalyzes.includes(item.id)?"正在分析…":"开始分析"}</button>}{actions.includes("REANALYZE")&&<button onClick={()=>analyze.mutate(item.id)} disabled={pendingAnalyzes.includes(item.id)}>{pendingAnalyzes.includes(item.id)?"正在重新分析…":"重新分析"}</button>}{actions.includes("ABORT")&&<button className="secondary" onClick={()=>abort.mutate(item.id)} disabled={pendingAborts.includes(item.id)}>{pendingAborts.includes(item.id)?"正在放弃…":"放弃修改"}</button>}</div></article>}) : <EmptyState title="没有匹配的历史改写请求" description="更改状态筛选，或清除筛选以查看全部请求。" action={<button type="button" className="secondary" onClick={() => setRequestStatusFilter("all")}>清除筛选</button>} />}</div></SectionCard><SectionCard title="已应用的历史修改"><div className="resource-list">{applications.isLoading?<p className="muted" role="status">正在读取已应用的历史修改…</p>:applications.isError?<div className="error-state" role="alert"><span>暂时无法读取已应用的历史修改。</span><button type="button" className="button secondary" onClick={()=>void applications.refetch()} disabled={applications.isFetching}>{applications.isFetching?"正在重试…":"重试"}</button></div>:applications.data?.length?applications.data.map((item:any)=><article className="resource-row" key={item.id}><div><div className="resource-title">{item.status==="ROLLED_BACK"?"已回滚":"已应用 · 等待历史重演"}</div><small>最早场景：{item.replay_summary?.earliest_affected_sequence??"暂无"} · 认知隔离：{(item.cognition_summary?.knowledge_count||0)+(item.cognition_summary?.memory_count||0)}</small></div><StatusBadge value={item.status}/><div className="actions">{item.status==="APPLIED_PENDING_REPLAY"&&<button onClick={()=>startReplay(item.id)} disabled={pendingReplayApplicationIds.includes(item.id)}>{pendingReplayApplicationIds.includes(item.id)?"正在启动…":"开始历史重演"}</button>}<Link className="button secondary" href={`/projects/${projectId}/retcon/plans/${item.retcon_plan_id}`}>查看影响</Link>{item.status==="APPLIED_PENDING_REPLAY"&&<button className="secondary" onClick={()=>setRollbackId(item.id)}>回滚本次历史修改</button>}</div></article>) : <p className="muted">还没有已应用的历史修改。</p>}</div></SectionCard>{open&&<div className="dialog-backdrop"><form className="dialog" role="dialog" aria-modal="true" aria-labelledby="retcon-create-dialog-title" aria-busy={create.isPending} onSubmit={e=>{e.preventDefault();if(!create.isPending)create.mutate()}}><header><h2 id="retcon-create-dialog-title">新建历史改写</h2><button className="secondary" type="button" aria-label="关闭新建历史改写" onClick={()=>setOpen(false)} disabled={create.isPending}>×</button></header>{create.isPending&&<p role="status">正在创建历史改写请求，请稍候。</p>}<label className="field"><span>选择已预览的世界修订</span><select required value={revisionId} onChange={e=>setRevisionId(e.target.value)} disabled={create.isPending}><option value="">请选择修订</option>{revisions.data?.filter(item=>item.status==="PREVIEWED").map(item=><option value={item.id} key={item.id}>{item.title}</option>)}</select></label><label className="field"><span>修改原因</span><textarea required value={reason} onChange={e=>setReason(e.target.value)} placeholder="说明为什么需要重新审视这段历史" disabled={create.isPending}/></label><footer><button className="secondary" type="button" onClick={()=>setOpen(false)} disabled={create.isPending}>取消</button><button disabled={create.isPending||!revisionId||!reason}>{create.isPending?"正在创建…":"创建请求"}</button></footer></form></div>}{rollbackId&&<div className="dialog-backdrop"><div className="dialog" aria-busy={rollback.isPending}><header><h2>回滚本次历史修改</h2><button className="secondary" type="button" aria-label="关闭回滚确认" onClick={()=>setRollbackId(null)} disabled={rollback.isPending}>×</button></header>{rollback.isPending&&<p role="status">正在回滚历史修改，请稍候。</p>}<p>这会恢复本次历史修改前的正式世界，并重新启用此前隔离的旧认知。</p><footer><button className="secondary" type="button" onClick={()=>setRollbackId(null)} disabled={rollback.isPending}>取消</button><button onClick={()=>rollback.mutate(rollbackId)} disabled={rollback.isPending}>确认回滚</button></footer></div></div>}</main>;
}

export function RetconPlanView({projectId,planId}:{projectId:string;planId:string}){
  const client=useQueryClient(); const [confirmOpen,setConfirmOpen]=useState(false); const [override,setOverride]=useState(false); const [overrideReason,setOverrideReason]=useState(""); const query=useQuery({queryKey:["retcon-plan",projectId,planId],queryFn:()=>api(`/projects/${projectId}/retcon/plans/${planId}`) as Promise<any>}); const apply=useMutation({mutationFn:()=>api(`/projects/${projectId}/retcon/requests/${query.data.plan.retcon_request_id}/apply`,{method:"POST",body:JSON.stringify({plan_id:planId,explicit_confirmation:true,author_override:override,author_override_reason:override?overrideReason:null})}),onSuccess:()=>{toast.success("历史修改已应用，等待历史重演");setConfirmOpen(false);client.invalidateQueries({queryKey:["retcon-plan",projectId,planId]});client.invalidateQueries({queryKey:["retcon-applications",projectId]})},onError:(e:Error)=>toast.error(`应用失败：${(e as ApiError).message||e.message}`)});
  const backToRetcon = <Link className="button secondary" href={`/projects/${projectId}/retcon`}>返回历史改写</Link>;
  if(query.isLoading)return <main className="stack">{backToRetcon}<LoadingState/></main>; if(query.isError)return <main className="stack">{backToRetcon}<ErrorState message="暂时无法读取影响计划。" retry={()=>void query.refetch()}/></main>;
  const plan=query.data.plan;const items=query.data.items||[];const grouped=(c:string)=>items.filter((i:any)=>i.classification===c);const classes=[["REPLAY_REQUIRED","需要重新演出"],["REBUILD_COGNITION","需要重建认知"],["REVALIDATE","需要重新验证"],["INVALIDATED","修改后将失效"]];
  const ranges=plan.impact_summary?.preserved_scene_ranges||[];
  const canApply=!plan.consumed&&plan.status==="READY"&&!plan.is_stale&&!items.some((item:any)=>item.classification==="REVALIDATE")&&!plan.validation_report?.issues?.some((issue:any)=>issue.severity==="BLOCKING");
  return <main className="stack"><PageHeader title="影响分析" description="这是一份历史依赖计划。应用前需要作者明确确认，应用后世界会暂停推进等待历史重演。" action={<span className="actions">{backToRetcon}<button className="secondary" type="button" onClick={()=>downloadRetconImpactPlan(projectId,plan,items)}><Download size={15}/>下载影响分析 JSON</button>{canApply&&<button onClick={()=>setConfirmOpen(true)} disabled={apply.isPending}>应用历史修改</button>}<StatusBadge value={plan.consumed?(plan.consumption_status==="ROLLED_BACK"?"已回滚":"已应用 · 等待历史重演"):plan.status==="BLOCKED"?"分析被阻断":plan.is_stale?"计划已过期":canApply?"可以应用":"不可应用"}/></span>}/><section className="preview-warning"><ShieldCheck size={18}/><span><strong>{plan.consumed?"该计划已作为历史证据冻结。":"作者确认后才会修改正式世界。"}</strong> 不会自动重演场景，也不会自动生成新的认知。</span></section>{plan.status==="BLOCKED"&&<section className="preview-warning"><strong>分析被阻断：</strong> {plan.validation_report?.issues?.filter((i:any)=>i.severity==="BLOCKING").map((i:any)=>i.message).join("；")||"无法生成可靠的影响计划。"}</section>}<section className="impact-summary"><div><small>最早受影响场景</small><strong>{plan.earliest_affected_sequence?`场景 ${plan.earliest_affected_sequence}`:"暂无明确边界"}</strong></div><div><small>需要重新演出</small><strong>{plan.impact_summary.replay_scene_count||0}</strong></div><div><small>可以保留</small><strong>{plan.impact_summary.preserved_scene_count||0}</strong></div></section>{ranges.length>0&&<SectionCard title="可以保留的历史"><p className="muted">共 {plan.impact_summary.preserved_scene_count} 个场景可以保留。</p>{ranges.map((r:any)=><div key={`${r.sequence_start}-${r.sequence_end}`}>场景 {r.sequence_start}{r.sequence_end!==r.sequence_start?`–${r.sequence_end}`:""}</div>)}</SectionCard>}{classes.map(([classification,title])=><SectionCard title={title} key={classification}>{grouped(classification).length?<div className="impact-list">{grouped(classification).map((item:any)=><article key={item.id}><strong>{term(item.resource_type)}</strong><p>{item.reason_summary}</p>{item.dependency_path?.length>1&&<div className="causal-path">{item.dependency_path.map((node:any,index:number)=><span key={`${node.id}-${index}`}>{term(node.type)}{index<item.dependency_path.length-1?" → ":""}</span>)}</div>}<details className="developer-data"><summary>开发者数据</summary><small>{item.reason_code} · {item.resource_id}</small></details></article>)}</div>:<p className="muted">没有该分类的影响对象。</p>}</SectionCard>)}<details className="developer-data"><summary>开发者数据</summary><pre>{JSON.stringify({plan,items},null,2)}</pre></details>{confirmOpen&&<div className="dialog-backdrop"><div className="dialog" aria-busy={apply.isPending}><header><h2>确认应用历史修改</h2><button className="secondary" type="button" onClick={()=>setConfirmOpen(false)} disabled={apply.isPending}>取消</button></header>{apply.isPending&&<p role="status">正在应用历史修改，请稍候。</p>}<p>应用后正式世界事实会发生变化，受影响人物认知将暂时失效，世界暂停推进等待历史重演。</p><ul><li>最早受影响场景：{plan.earliest_affected_sequence??"暂无"}</li><li>需要重演场景：{plan.impact_summary.replay_scene_count||0}</li><li>重建认知人物：{plan.impact_summary.affected_characters||0}</li><li>隔离 Knowledge：{plan.impact_summary.rebuild_knowledge_count||0}</li><li>隔离 Memory：{plan.impact_summary.rebuild_memory_count||0}</li><li>可保留场景：{plan.impact_summary.preserved_scene_count||0}</li></ul>{plan.apply_requirements?.author_override_required&&<><p><strong>这是核心/锁定世界规则，修改可能改变大量历史。</strong></p><label className="field"><span><input type="checkbox" checked={override} onChange={e=>setOverride(e.target.checked)}/> 我确认覆盖核心世界规则</span></label><label className="field"><span>覆盖原因</span><textarea value={overrideReason} onChange={e=>setOverrideReason(e.target.value)} /></label></>}<footer><button className="secondary" type="button" onClick={()=>setConfirmOpen(false)} disabled={apply.isPending}>取消</button><button disabled={apply.isPending||(plan.apply_requirements?.author_override_required&&(!override||!overrideReason.trim()))} onClick={()=>apply.mutate()}>{apply.isPending?"正在应用…":"确认应用历史修改"}</button></footer></div></div>}</main>;
}
