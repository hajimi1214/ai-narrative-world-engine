"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { zodResolver } from "@hookform/resolvers/zod";
import { ArrowRight, BookOpen, CheckCircle2, PenLine, Plus, Search, Sparkles, X } from "lucide-react";
import { toast } from "sonner";
import Link from "next/link";
import { api, ApiError } from "../../app/lib";
import { term } from "../../app/terminology";
import { DeveloperData, EmptyState, ErrorState, LoadingState, PageHeader, SectionCard, StatusBadge } from "../ui/primitives";

type Spec = { title: string; description: string; endpoint: string; fields: { key: string; label: string; type?: "text" | "textarea" | "select" | "number"; options?: string[]; required?: boolean }[]; itemTitle: (item: any) => string; itemMeta: (item: any) => string[] };
const specs: Record<string, Spec> = {
  characters: { title:"人物档案", description:"管理世界中的行动者、其当前目标与状态。", endpoint:"characters", fields:[{key:"name",label:"人物名称",required:true},{key:"profile",label:"人物简介",type:"textarea"},{key:"goals",label:"当前目标",type:"textarea"},{key:"active",label:"状态",type:"select",options:["true","false"]}], itemTitle:i=>i.name, itemMeta:i=>[i.current_state?.location_id ? `位置：${i.current_state.location_id}` : "位置尚未设定", i.goals?.current ? `目标：${i.goals.current}` : "当前目标尚未设定"] },
  "world-entities": { title:"世界百科", description:"小说世界中的地点、势力、组织、物品和其他实体。", endpoint:"world-entities", fields:[{key:"name",label:"实体名称",required:true},{key:"entity_type",label:"实体类型",type:"select",options:["CITY","LOCATION","SECT","FACTION","COUNTRY","ITEM","SYSTEM","HISTORY","CUSTOM"],required:true},{key:"profile",label:"基础描述",type:"textarea"},{key:"active",label:"状态",type:"select",options:["true","false"]}], itemTitle:i=>i.name, itemMeta:i=>[term(i.entity_type || "CUSTOM"), i.active === false ? "已停用" : "可用"] },
  canon: { title:"世界事实", description:"世界事实（Canon）是所有后续裁定与排演可依赖的真实设定。", endpoint:"canon", fields:[{key:"proposition",label:"事实陈述",type:"textarea",required:true},{key:"fact_type",label:"事实类型",type:"select",options:["WORLD_FACT","CORE_CANON","SECRET_CANON","TEMPORARY"],required:true},{key:"locked",label:"锁定状态",type:"select",options:["false","true"]},{key:"data",label:"结构化补充",type:"textarea"}], itemTitle:i=>i.proposition, itemMeta:i=>[i.fact_type, i.locked ? "已锁定" : "可编辑"] },
  "story-threads": { title:"剧情线程", description:"追踪正在推进的冲突、目标与未解问题。", endpoint:"story-threads", fields:[{key:"title",label:"线程标题",required:true},{key:"type",label:"线程类型",required:true},{key:"goal",label:"当前目标",type:"textarea"},{key:"weight",label:"权重",type:"number"}], itemTitle:i=>i.title, itemMeta:i=>[i.type, `进度 ${Math.round((i.progress || 0) * 100)}%`] },
  "writing-bibles": { title:"写作手册", description:"定义叙事风格与写作约束。", endpoint:"writing-bibles", fields:[{key:"version",label:"版本",type:"number",required:true},{key:"rules",label:"规则说明",type:"textarea"},{key:"active",label:"立即启用",type:"select",options:["true","false"]}], itemTitle:i=>`版本 ${i.version}`, itemMeta:i=>[i.active ? "当前启用" : "未启用"] },
  "anti-ai-bibles": { title:"反 AI 规则", description:"为未来写作系统提供可审计的表达与风险限制。", endpoint:"anti-ai-bibles", fields:[{key:"version",label:"版本",type:"number",required:true},{key:"writing_principles",label:"写作原则",type:"textarea"},{key:"active",label:"立即启用",type:"select",options:["true","false"]}], itemTitle:i=>`版本 ${i.version}`, itemMeta:i=>[i.active ? "当前启用" : "未启用"] },
};
function parseValue(key: string, value: string) { if (["profile","goals","data","rules"].includes(key)) return value.trim() ? { description:value } : {}; if (key === "writing_principles") return value.trim() ? value.split("\n").filter(Boolean) : []; if (key === "active" || key === "locked") return value === "true"; if (key === "version" || key === "weight") return Number(value); return value; }

function acquireResourceCreateLock(lock: { current: boolean }): boolean {
  if (lock.current) return false;
  lock.current = true;
  return true;
}

export function ResourceWorkspace({ projectId, resource }: { projectId: string; resource: string }) {
  if (resource === "chapters") return <ChapterWorkspace projectId={projectId} key={projectId} />;
  const spec = specs[resource];
  if (!spec) return <EmptyState title="页面尚未开放" description="该资源尚未提供普通工作台界面。" />;
  const queryClient = useQueryClient(); const [open, setOpen] = useState(false); const [editingThread, setEditingThread] = useState<any | null>(null); const [editError, setEditError] = useState(""); const [search, setSearch] = useState(""); const [filter, setFilter] = useState("全部"); const [storyThreadStatusFilter, setStoryThreadStatusFilter] = useState("全部");
  const createLockRef = useRef(false);
  const createTriggerRef = useRef<HTMLButtonElement>(null);
  const dialogTriggerRef = useRef<HTMLButtonElement | null>(null);
  const restoreCreateTriggerFocusRef = useRef(false);
  const schema = useMemo(() => z.object(Object.fromEntries(spec.fields.map((field) => [field.key, field.required ? z.string().trim().min(1, "请填写此字段") : z.string().optional()]))), [spec]);
  const form = useForm<any>({ resolver:zodResolver(schema), defaultValues:Object.fromEntries(spec.fields.map(field => [field.key, field.key === "entity_type" ? "CUSTOM" : field.key === "fact_type" ? "WORLD_FACT" : field.key === "active" ? "true" : field.key === "locked" ? "false" : field.key === "version" ? "1" : field.key === "weight" ? "1" : ""])) });
  const openCreateDialog = () => { dialogTriggerRef.current = createTriggerRef.current; setEditingThread(null); setEditError(""); form.reset(); setOpen(true); };
  const openThreadEditDialog = (thread: any, trigger: HTMLButtonElement) => {
    dialogTriggerRef.current = trigger;
    setEditingThread(thread);
    setEditError("");
    form.reset({ title: String(thread.title || ""), type: String(thread.type || ""), goal: String(thread.goal || ""), weight: String(thread.weight ?? 1) });
    setOpen(true);
  };
  const closeCreateDialog = useCallback(() => { restoreCreateTriggerFocusRef.current = true; setOpen(false); setEditingThread(null); }, []);
  const query = useQuery({ queryKey:["resource",projectId,spec.endpoint], queryFn:() => api(`/projects/${projectId}/${spec.endpoint}`) as Promise<any[]> });
  const create = useMutation({
    mutationFn: (value: any) => api(`/projects/${projectId}/${spec.endpoint}`, { method: "POST", body: JSON.stringify(Object.fromEntries(Object.entries(value).map(([key, item]) => [key, parseValue(key, String(item))]))) }),
    onSuccess: () => { toast.success(`${spec.title}创建成功`); queryClient.invalidateQueries({ queryKey: ["resource", projectId, spec.endpoint] }); closeCreateDialog(); form.reset(); },
    onError: (error: Error) => toast.error(`创建失败：${error.message}`),
    onSettled: () => { createLockRef.current = false; },
  });
  const updateThread = useMutation({
    mutationFn: ({ id, values }: { id: string; values: any }) => api(`/story-threads/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ title: String(values.title || "").trim(), type: String(values.type || "").trim(), goal: String(values.goal || ""), weight: Number(values.weight) }),
    }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["resource", projectId, spec.endpoint] });
      toast.success("剧情线程更新成功");
      closeCreateDialog();
      form.reset();
    },
    onError: (error: Error) => setEditError(`保存失败：${error.message}`),
    onSettled: () => { createLockRef.current = false; },
  });
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || create.isPending || updateThread.isPending) return;
      event.preventDefault();
      closeCreateDialog();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, create.isPending, updateThread.isPending, closeCreateDialog]);
  useEffect(() => {
    if (open || create.isPending || updateThread.isPending || !restoreCreateTriggerFocusRef.current) return;
    restoreCreateTriggerFocusRef.current = false;
    dialogTriggerRef.current?.focus();
  }, [open, create.isPending, updateThread.isPending]);
  if (query.isLoading) return <LoadingState />; if (query.isError) return <ErrorState message={(query.error as ApiError).message || "加载失败"} retry={() => query.refetch()} />;
  const types = resource === "world-entities" ? ["全部", ...Array.from(new Set((query.data || []).map((item:any) => term(item.entity_type))))] : resource === "canon" ? ["全部", ...Array.from(new Set((query.data || []).map((item:any) => term(item.fact_type))))] : resource === "story-threads" ? ["全部", ...Array.from(new Set((query.data || []).map((item:any) => item.type)))] : [];
  const threadStatuses = resource === "story-threads" ? Array.from(new Set((query.data || []).map((item:any) => item.status).filter((status:any) => typeof status === "string" && status))) : [];
  const items = (query.data || []).filter((item:any) => `${spec.itemTitle(item)} ${spec.itemMeta(item).join(" ")} ${resource === "world-entities" ? (typeof item.profile === "string" ? item.profile : typeof item.profile?.description === "string" ? item.profile.description : "") : ""}`.toLowerCase().includes(search.toLowerCase())).filter((item:any) => filter === "全部" || (resource === "story-threads" ? item.type === filter : term(item.entity_type || item.fact_type) === filter)).filter((item:any) => resource !== "story-threads" || storyThreadStatusFilter === "全部" || item.status === storyThreadStatusFilter);
  const detailHref = (item:any) => resource === "characters" ? `/projects/${projectId}/characters/${item.id}` : resource === "world-entities" ? `/projects/${projectId}/world-entities/${item.id}` : undefined;
  const dialogIsPending = create.isPending || updateThread.isPending;
  const submitDialog = (values: any) => {
    if (editingThread) {
      if (acquireResourceCreateLock(createLockRef)) {
        setEditError("");
        updateThread.mutate({ id: String(editingThread.id), values });
      }
      return;
    }
    if (acquireResourceCreateLock(createLockRef)) create.mutate(values);
  };
  return <><PageHeader title={spec.title} description={spec.description} action={<button ref={createTriggerRef} onClick={openCreateDialog} disabled={dialogIsPending}><Plus size={16} /> 新建</button>} /><SectionCard><div className="resource-toolbar"><div className="search-box"><Search size={16} /><input className="search-input" value={search} onChange={event => setSearch(event.target.value)} placeholder={`搜索${spec.title}`} aria-label={`搜索${spec.title}`} /></div><span className="muted">共 {items.length} 条</span></div>{types.length > 0 && <div className="filter-chips" role="group" aria-label="筛选资源类型">{types.map(type => <button type="button" key={type} className={filter === type ? "active" : "secondary"} aria-pressed={filter === type} onClick={() => setFilter(type)}>{resource === "story-threads" && type !== "全部" ? term(type) : type}</button>)}</div>}{resource === "story-threads" && threadStatuses.length > 0 && <div className="filter-chips" role="group" aria-label="筛选剧情线程状态"><button type="button" className={storyThreadStatusFilter === "全部" ? "active" : "secondary"} aria-pressed={storyThreadStatusFilter === "全部"} onClick={() => setStoryThreadStatusFilter("全部")}>全部状态</button>{threadStatuses.map(status => <button type="button" key={status} className={storyThreadStatusFilter === status ? "active" : "secondary"} aria-pressed={storyThreadStatusFilter === status} onClick={() => setStoryThreadStatusFilter(status)}>{term(status)}</button>)}</div>}{items.length === 0 ? (query.data?.length ? <EmptyState title="没有匹配结果" description="更换关键词，或清除搜索与筛选条件。" action={<button className="secondary" type="button" onClick={() => { setSearch(""); setFilter("全部"); if (resource === "story-threads") setStoryThreadStatusFilter("全部"); }}>清除搜索与筛选</button>} /> : <EmptyState title={`还没有${spec.title}`} description={resource === "story-threads" ? "剧情线程用于记录世界中尚未解决的问题、冲突和目标。" : "创建第一条信息，让世界拥有可被裁定的基础。"} />) : <div className="resource-list">{items.map((item:any) => <article className="resource-row" key={item.id}><div><div className="resource-title">{detailHref(item) ? <Link href={detailHref(item)!}>{spec.itemTitle(item)}</Link> : spec.itemTitle(item)}</div><small>{spec.itemMeta(item)[1] || ""}</small></div><span>{spec.itemMeta(item)[0]}</span><StatusBadge value={term(item.status || (item.active === false ? "PAUSED" : item.locked ? "LOCKED" : "ACTIVE"))} /><div className="actions">{resource === "story-threads" && <button type="button" className="secondary" aria-label={`编辑剧情线程 ${item.title}`} onClick={event => openThreadEditDialog(item, event.currentTarget)} disabled={dialogIsPending}><PenLine size={15} />编辑</button>}{detailHref(item) ? <Link className="button secondary" href={detailHref(item)!}>查看详情</Link> : <details><summary>开发者数据</summary><DeveloperData value={item} /></details>}</div></article>)}</div>}</SectionCard>{open && <div className="dialog-backdrop"><form className="dialog" role="dialog" aria-modal="true" aria-labelledby="resource-create-dialog-title" onSubmit={form.handleSubmit(submitDialog)}><header><h2 id="resource-create-dialog-title">{editingThread ? "编辑剧情线程" : `新建${spec.title}`}</h2><button className="secondary" type="button" aria-label="关闭" onClick={closeCreateDialog} disabled={dialogIsPending}><X size={16} /></button></header><div className="form-grid">{spec.fields.map(field => <label className={`field ${field.type === "textarea" ? "full" : ""}`} key={field.key}><span>{field.label}</span>{field.type === "textarea" ? <textarea {...form.register(field.key)} disabled={dialogIsPending} /> : field.type === "select" ? <select {...form.register(field.key)} disabled={dialogIsPending}>{field.options?.map(option => <option key={option} value={option}>{option === "true" ? "是" : option === "false" ? "否" : term(option)}</option>)}</select> : <input type={field.type || "text"} {...form.register(field.key)} disabled={dialogIsPending} />}{form.formState.errors[field.key] && <small className="field-error">{String(form.formState.errors[field.key]?.message)}</small>}</label>)}</div>{editingThread && <><div className="form-grid"><label className="field"><span>当前状态（只读）</span><input value={term(editingThread.status || "OPEN")} readOnly /></label><label className="field"><span>当前进度（只读）</span><input value={`${Math.round((Number(editingThread.progress) || 0) * 100)}%`} readOnly /></label></div>{editError && <p className="field-error" role="alert">{editError}</p>}</>}<footer><button className="secondary" type="button" onClick={closeCreateDialog} disabled={dialogIsPending}>取消</button><button disabled={dialogIsPending}>{dialogIsPending ? "正在保存…" : editingThread ? "保存更改" : "创建"}</button></footer></form></div>}</>;
}

function isCurrentChapterSelection(requestId: number, currentRequestId: number, requestProjectId: string, currentProjectId: string, chapterId: string, currentChapterId: string | null) {
  return requestId === currentRequestId && requestProjectId === currentProjectId && chapterId === currentChapterId;
}

function isCurrentChapterRender(requestId: number, currentRequestId: number, requestProjectId: string, currentProjectId: string, chapterId: string, currentChapterId: string | null) {
  return isCurrentChapterSelection(requestId, currentRequestId, requestProjectId, currentProjectId, chapterId, currentChapterId);
}

function isCurrentChapterAdoption(requestId: number, currentRequestId: number, requestProjectId: string, currentProjectId: string, chapterId: string, currentChapterId: string | null) {
  return isCurrentChapterSelection(requestId, currentRequestId, requestProjectId, currentProjectId, chapterId, currentChapterId);
}

function ChapterWorkspace({ projectId }: { projectId: string }) {
  const chapters = useQuery({ queryKey: ["chapters", projectId], queryFn: () => api(`/projects/${projectId}/chapters`) as Promise<any[]> });
  const [selected, setSelected] = useState<any>(); const [draft, setDraft] = useState<any>(); const [message, setMessage] = useState("");
  const [adoptionRefreshError, setAdoptionRefreshError] = useState("");
  const [chapterDraftStatus, setChapterDraftStatus] = useState<"idle" | "loading" | "empty" | "ready" | "error">("idle");
  const [chapterDraftError, setChapterDraftError] = useState("");
  const [renderingChapterId, setRenderingChapterId] = useState<string | null>(null);
  const [adoptingChapterId, setAdoptingChapterId] = useState<string | null>(null);
  const selectionRequest = useRef(0); const currentProjectId = useRef(projectId); currentProjectId.current = projectId; const selectedChapterId = useRef<string | null>(null);
  const renderRequest = useRef(0); const renderInFlight = useRef(new Set<string>());
  const adoptRequest = useRef(0); const adoptInFlight = useRef(new Set<string>());
  useEffect(() => () => { selectionRequest.current += 1; renderRequest.current += 1; adoptRequest.current += 1; selectedChapterId.current = null; }, []);
  async function selectChapter(chapter: any) {
    const requestId = ++selectionRequest.current; const requestProjectId = projectId; const chapterId = String(chapter.id);
    if (selectedChapterId.current === chapterId && renderInFlight.current.has(chapterId)) return;
    renderRequest.current += 1; adoptRequest.current += 1;
    selectedChapterId.current = chapterId; setSelected(chapter); setDraft(undefined); setMessage(""); setAdoptionRefreshError(""); setChapterDraftStatus("loading"); setChapterDraftError("");
    setRenderingChapterId(renderInFlight.current.has(chapterId) ? chapterId : null);
    setAdoptingChapterId(adoptInFlight.current.has(chapterId) ? chapterId : null);
    const isCurrentSelection = () => isCurrentChapterSelection(requestId, selectionRequest.current, requestProjectId, currentProjectId.current, chapterId, selectedChapterId.current);
    try {
      const drafts = await api(`/projects/${requestProjectId}/chapters/${chapterId}/writer/drafts`) as any[];
      if (!isCurrentSelection()) return;
      if (!drafts[0]) { setChapterDraftStatus("empty"); return; }
      const nextDraft = await api(`/projects/${requestProjectId}/chapters/${chapterId}/writer/drafts/${drafts[0].id}`) as any;
      if (isCurrentSelection()) {
        setDraft(nextDraft || undefined);
        setChapterDraftStatus(nextDraft ? "ready" : "empty");
      }
    } catch {
      if (isCurrentSelection()) { setDraft(undefined); setChapterDraftStatus("error"); setChapterDraftError("无法读取章节草稿。"); }
    }
  }
  async function render() {
    if (!selected || chapterDraftStatus === "loading" || chapterDraftError) return;
    const chapterId = String(selected.id);
    if (renderInFlight.current.has(chapterId)) return;
    const requestProjectId = projectId;
    const requestId = ++renderRequest.current;
    renderInFlight.current.add(chapterId);
    setRenderingChapterId(chapterId); setMessage("");
    const isCurrentRender = () => isCurrentChapterRender(requestId, renderRequest.current, requestProjectId, currentProjectId.current, chapterId, selectedChapterId.current);
    try {
      const nextDraft = await api(`/projects/${requestProjectId}/chapters/${chapterId}/writer/render`, { method: "POST", body: JSON.stringify({ client_request_id: `ui-${Date.now()}` }) });
      if (!isCurrentRender()) return;
      setDraft(nextDraft); setChapterDraftStatus("ready"); setChapterDraftError(""); setMessage("正文草稿已生成。采用前，它仍只是可追溯的章节投影。");
    } catch (error) {
      if (isCurrentRender()) toast.error(error instanceof Error ? error.message : "生成失败");
    } finally {
      renderInFlight.current.delete(chapterId);
      if (currentProjectId.current === requestProjectId && selectedChapterId.current === chapterId) setRenderingChapterId(null);
    }
  }
  async function adopt() {
    if (!selected || !draft) return;
    const chapterId = String(selected.id);
    if (adoptInFlight.current.has(chapterId)) return;
    const chapterNumber = selected.number;
    const requestProjectId = projectId;
    const draftId = draft.id;
    const requestId = ++adoptRequest.current;
    adoptInFlight.current.add(chapterId);
    setAdoptingChapterId(chapterId); setMessage(""); setAdoptionRefreshError("");
    const isCurrentAdoption = () => isCurrentChapterAdoption(requestId, adoptRequest.current, requestProjectId, currentProjectId.current, chapterId, selectedChapterId.current);
    try {
      await api(`/projects/${requestProjectId}/chapters/${chapterId}/writer/drafts/${draftId}/adopt`, { method: "POST", body: JSON.stringify({ replace_title: false }) });
      if (!isCurrentAdoption()) return;
      setMessage(`第 ${chapterNumber} 章草稿已采用为当前章节正文。`);
      try {
        const refreshed = await chapters.refetch();
        if (isCurrentAdoption()) setAdoptionRefreshError(refreshed.isError ? "草稿已采用，但章节列表刷新失败。请重试刷新以查看最新状态。" : "");
      } catch {
        if (isCurrentAdoption()) setAdoptionRefreshError("草稿已采用，但章节列表刷新失败。请重试刷新以查看最新状态。");
      }
    } catch (error) {
      if (isCurrentAdoption()) toast.error(error instanceof Error ? error.message : "采用失败");
    } finally {
      adoptInFlight.current.delete(chapterId);
      if (requestProjectId === currentProjectId.current && selectedChapterId.current === chapterId) {
        setAdoptingChapterId(adoptInFlight.current.has(chapterId) ? chapterId : null);
      }
    }
  }
  if (chapters.isLoading) return <LoadingState />; if (chapters.isError && !chapters.data) return <ErrorState message="无法读取章节结构。" retry={() => void chapters.refetch()} />;
  const rows = (chapters.data || []).filter((chapter: any) => chapter.active !== false).sort((a: any, b: any) => (a.number || 0) - (b.number || 0));
  const chapterListRefreshError = adoptionRefreshError || (chapters.isError ? "章节列表刷新失败，当前显示的是上次读取结果。" : "");
  return <main className="chapter-workspace"><PageHeader title="章节工作台" description="正文是正式场景的可追溯投影；渲染和采用不会改写世界真相。" />{message && <div className="success-state"><CheckCircle2 size={17} />{message}</div>}{chapterListRefreshError && <div className="preview-warning" role="alert"><span>{chapterListRefreshError}</span><button type="button" className="secondary" disabled={chapters.isFetching} onClick={() => { setAdoptionRefreshError(""); void chapters.refetch(); }}>重试刷新</button></div>}<div className="chapter-grid"><section className="chapter-list-panel"><div className="section-heading"><h2>章节结构</h2><span className="muted">{rows.length} 章</span></div>{rows.length ? rows.map((chapter: any) => <button type="button" className={`chapter-row ${selected?.id === chapter.id ? "active" : ""}`} key={chapter.id} onClick={() => void selectChapter(chapter)}><span>{String(chapter.number || 0).padStart(2, "0")}</span><div><strong>{chapter.title || `第 ${chapter.number} 章`}</strong><small>{chapter.structure_status === "SEALED" ? "已封存结构" : "开放结构"} · {chapter.source_scene_ids?.length || 0} 场景</small></div><ArrowRight size={15} /></button>) : <EmptyState title="还没有可写章节" description="正式场景逐渐形成后，结构投影会生成章节。" />}</section><section className="chapter-editor-panel">{!selected ? <div className="chapter-placeholder"><BookOpen size={30} /><strong>选择一个章节</strong><p>查看正式场景来源、当前正文投影与质量状态。</p></div> : <><div className="chapter-editor-header"><div><p className="eyebrow">CHAPTER {String(selected.number || 0).padStart(2, "0")}</p><h2>{selected.title || `第 ${selected.number} 章`}</h2><p>结构状态：{selected.structure_status === "SEALED" ? "已封存" : "开放"}</p></div><StatusBadge value={term(selected.structure_status || selected.status)} /></div><div className="chapter-source-strip"><span><Sparkles size={15} />{selected.source_scene_ids?.length || 0} 个正式场景来源</span><span>{selected.word_count || draft?.word_count || 0} 字</span></div>{draft ? <article className="prose-preview"><h3>{draft.chapter_title || draft.title_candidate || selected.title || `第 ${selected.number} 章`}</h3><p>{draft.prose || draft.content || "草稿未包含正文。"}</p></article> : chapterDraftStatus === "loading" ? <div className="chapter-placeholder compact" role="status"><PenLine /><strong>正在读取章节草稿…</strong></div> : chapterDraftError ? <div className="chapter-placeholder compact" role="alert"><PenLine /><strong>{chapterDraftError}</strong><button type="button" className="secondary" onClick={() => void selectChapter(selected)}>重试读取</button></div> : chapterDraftStatus === "empty" ? <div className="chapter-placeholder compact"><PenLine /><strong>尚无正文草稿</strong><p>使用 Writer 根据正式场景来源生成投影正文。</p></div> : null}<div className="chapter-actions"><button onClick={render} disabled={renderingChapterId === String(selected.id) || chapterDraftStatus === "loading" || Boolean(chapterDraftError)}><Sparkles size={16} />{renderingChapterId === String(selected.id) ? "正在生成…" : "生成正文草稿"}</button><button className="secondary" disabled={!draft || draft.status !== "VALIDATED" || adoptingChapterId === String(selected.id)} onClick={adopt}><CheckCircle2 size={16} />{adoptingChapterId === String(selected.id) ? "正在采用…" : "采用当前草稿"}</button></div></>}</section></div></main>;
}
