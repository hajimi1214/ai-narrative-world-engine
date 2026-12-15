"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { BookOpen, Brain, BriefcaseBusiness, HeartHandshake, MessageCircle, Package, Save, Sparkles, UserRound } from "lucide-react";
import Link from "next/link";
import { api } from "../../app/lib";
import { displayStatus, term } from "../../app/terminology";
import { DeveloperData, EmptyState, ErrorState, LoadingState, PageHeader, SectionCard, StatusBadge } from "../ui/primitives";

const tabs = [["overview", "概览", UserRound], ["voice", "表达声线", MessageCircle], ["knowledge", "认知", Brain], ["memory", "记忆", BookOpen], ["relationships", "关系", HeartHandshake], ["abilities", "能力", Sparkles], ["inventory", "物品", Package], ["arc", "人物弧", BriefcaseBusiness], ["developer", "开发者数据", UserRound]] as const;
type CharacterTab = (typeof tabs)[number][0];
export function characterTabKeyboardTarget(currentTab: CharacterTab, key: string): CharacterTab | null {
  if (key === "Home") return tabs[0][0];
  if (key === "End") return tabs[tabs.length - 1][0];
  if (key !== "ArrowLeft" && key !== "ArrowRight") return null;
  const currentIndex = tabs.findIndex(([tabKey]) => tabKey === currentTab);
  return tabs[(currentIndex + (key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length][0];
}
const present = (value: unknown) => value === null || value === undefined || value === "" ? "-" : typeof value === "object" ? "-" : String(value);
const lines = (value: unknown) => Array.isArray(value) ? value.join("\n") : "";
const lineItems = (value: string) => value.split(/\r?\n/).map((item) => item.trim()).filter(Boolean);
type VoiceDraft = { register: string; diction: string; sentence_length: string; rhythm: string; directness: string; metaphor_style: string; dialogue_habits: string; verbal_tics: string; avoid: string };
const emptyVoice: VoiceDraft = { register: "", diction: "", sentence_length: "", rhythm: "", directness: "", metaphor_style: "", dialogue_habits: "", verbal_tics: "", avoid: "" };
const voiceProfileValue = (draft: VoiceDraft) => Object.fromEntries(Object.entries({
  register: draft.register.trim(), diction: draft.diction.trim(), sentence_length: draft.sentence_length.trim(), rhythm: draft.rhythm.trim(),
  directness: draft.directness.trim(), metaphor_style: draft.metaphor_style.trim(), dialogue_habits: lineItems(draft.dialogue_habits),
  verbal_tics: lineItems(draft.verbal_tics), avoid: lineItems(draft.avoid),
}).filter(([, value]) => Array.isArray(value) ? value.length > 0 : Boolean(value)));
const voiceProfileSnapshot = (draft: VoiceDraft) => JSON.stringify(voiceProfileValue(draft));

export function isCharacterInProject(item: unknown, projectId: string, characterId: string) {
  if (!projectId.trim() || !characterId.trim() || !item || typeof item !== "object" || Array.isArray(item)) return false;
  const character = item as Record<string, unknown>;
  return typeof character.id === "string" && Boolean(character.id.trim()) && character.id === characterId
    && typeof character.project_id === "string" && character.project_id === projectId;
}

export function filterCharacterMemories(items: any[], query: string) {
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) return items;
  return items.filter((item) => item && [item.content, item.happened_at]
    .some((value) => typeof value === "string" && value.toLowerCase().includes(normalizedQuery)));
}

export function CharacterDetail({ projectId, characterId }: { projectId: string; characterId: string }) {
  const [tab, setTab] = useState<CharacterTab>("overview");
  const [profileFieldsExpanded, setProfileFieldsExpanded] = useState(false);
  const [memoryFilter, setMemoryFilter] = useState({ projectId, characterId, query: "" });
  const [voiceDraft, setVoiceDraft] = useState<VoiceDraft>(emptyVoice);
  const [voiceSavedSnapshot, setVoiceSavedSnapshot] = useState(voiceProfileSnapshot(emptyVoice));
  const [voiceSaving, setVoiceSaving] = useState(false);
  const [voiceMessage, setVoiceMessage] = useState("");
  const [voiceError, setVoiceError] = useState("");
  const currentProjectId = useRef(projectId);
  const currentCharacterId = useRef(characterId);
  const tabListId = useId();
  const profileFieldsId = useId();
  const tabRefs = useRef(new Map<CharacterTab, HTMLButtonElement>());
  currentProjectId.current = projectId;
  currentCharacterId.current = characterId;
  const voiceDraftCharacterId = useRef(characterId);
  const voiceDraftProjectId = useRef(projectId);
  const voiceSaveRequest = useRef(0);
  const voiceSaveLock = useRef<{ projectId: string; characterId: string; requestId: number } | null>(null);
  const queryClient = useQueryClient();
  const character = useQuery({ queryKey:["character", projectId, characterId], queryFn:() => api(`/characters/${characterId}`) as Promise<any> });
  const data = character.data;
  const characterBelongsToProject = isCharacterInProject(data, projectId, characterId);
  const memoryQuery = memoryFilter.projectId === projectId && memoryFilter.characterId === characterId ? memoryFilter.query : "";
  const hasMemoryFilter = memoryQuery.trim().length > 0;
  const backToLibrary = <Link className="button secondary" href={`/projects/${projectId}/characters`}>返回人物库</Link>;
  const knowledge = useQuery({ queryKey:["knowledge", projectId, characterId], queryFn:() => api(`/characters/${characterId}/knowledge`) as Promise<any[]>, enabled: characterBelongsToProject });
  const memories = useQuery({ queryKey:["memories", projectId, characterId], queryFn:() => api(`/characters/${characterId}/memories`) as Promise<any[]>, enabled: characterBelongsToProject });
  const visibleMemories = filterCharacterMemories(memories.data || [], memoryQuery);
  useEffect(() => {
    setMemoryFilter({ projectId, characterId, query: "" });
    setProfileFieldsExpanded(false);
  }, [projectId, characterId]);
  useEffect(() => {
    voiceSaveRequest.current += 1;
    setVoiceSaving(false);
    setVoiceMessage(""); setVoiceError("");
    return () => {
      voiceSaveRequest.current += 1;
      if (voiceSaveLock.current?.projectId === projectId && voiceSaveLock.current.characterId === characterId) {
        voiceSaveLock.current = null;
      }
    };
  }, [projectId, characterId]);
  useEffect(() => {
    if (!characterBelongsToProject) return;
    voiceDraftProjectId.current = projectId;
    voiceDraftCharacterId.current = characterId;
    const profile = data.voice_profile || {};
    setVoiceDraft({
      register: String(profile.register || ""),
      diction: String(profile.diction || ""),
      sentence_length: String(profile.sentence_length || ""),
      rhythm: String(profile.rhythm || ""),
      directness: String(profile.directness || ""),
      metaphor_style: String(profile.metaphor_style || ""),
      dialogue_habits: lines(profile.dialogue_habits),
      verbal_tics: lines(profile.verbal_tics),
      avoid: lines(profile.avoid),
    });
    setVoiceSavedSnapshot(voiceProfileSnapshot({
      register: String(profile.register || ""),
      diction: String(profile.diction || ""),
      sentence_length: String(profile.sentence_length || ""),
      rhythm: String(profile.rhythm || ""),
      directness: String(profile.directness || ""),
      metaphor_style: String(profile.metaphor_style || ""),
      dialogue_habits: lines(profile.dialogue_habits),
      verbal_tics: lines(profile.verbal_tics),
      avoid: lines(profile.avoid),
    }));
  }, [projectId, characterId, data, characterBelongsToProject]);
  const voiceDraftMatchesCurrentCharacter = voiceDraftProjectId.current === projectId && voiceDraftCharacterId.current === characterId;
  const voiceDirty = voiceDraftMatchesCurrentCharacter
    && voiceProfileSnapshot(voiceDraft) !== voiceSavedSnapshot;
  useEffect(() => {
    if (!voiceDirty) return;

    let currentLocation = window.location.href;
    let currentHistoryState = window.history.state;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    const guardHistoryNavigation = (event: PopStateEvent) => {
      if (window.confirm("表达声线有未保存修改，确定离开并放弃吗？")) {
        currentLocation = window.location.href;
        currentHistoryState = window.history.state;
        return;
      }

      event.stopImmediatePropagation();
      window.history.pushState(currentHistoryState, "", currentLocation);
      currentLocation = window.location.href;
      currentHistoryState = window.history.state;
    };
    const guardInternalNavigation = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      const link = target.closest<HTMLAnchorElement>("a[href]");
      if (!link || link.hasAttribute("download") || (link.target && link.target.toLowerCase() !== "_self")) return;

      const destination = new URL(link.href, window.location.href);
      const currentPathAndSearch = `${window.location.pathname}${window.location.search}`;
      const destinationPathAndSearch = `${destination.pathname}${destination.search}`;
      if (destination.origin !== window.location.origin || destinationPathAndSearch === currentPathAndSearch) return;
      if (window.confirm("表达声线有未保存修改，确定离开并放弃吗？")) return;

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
  }, [voiceDirty]);
  if (character.isLoading) return <main className="stack">{backToLibrary}<LoadingState /></main>;
  if (character.isError || !characterBelongsToProject) return <main className="stack">{backToLibrary}<ErrorState message="暂时无法读取人物数据。" retry={() => void character.refetch()} /></main>;
  if (tab === "voice" && !voiceDraftMatchesCurrentCharacter) return <main className="stack">{backToLibrary}<LoadingState /></main>;
  async function saveVoiceProfile() {
    if (!characterBelongsToProject || !voiceDraftMatchesCurrentCharacter) return;
    const requestProjectId = projectId;
    const requestCharacterId = characterId;
    const existingLock = voiceSaveLock.current;
    if (existingLock?.projectId === requestProjectId && existingLock.characterId === requestCharacterId) return;
    const requestId = ++voiceSaveRequest.current;
    const requestLock = { projectId: requestProjectId, characterId: requestCharacterId, requestId };
    voiceSaveLock.current = requestLock;
    const isCurrentRequest = () => requestId === voiceSaveRequest.current
      && requestProjectId === currentProjectId.current && requestCharacterId === currentCharacterId.current;
    setVoiceSaving(true); setVoiceMessage(""); setVoiceError("");
    const profile = voiceProfileValue(voiceDraft);
    try {
      await api(`/characters/${requestCharacterId}`, { method: "PATCH", body: JSON.stringify({ voice_profile: profile }) });
      await queryClient.invalidateQueries({ queryKey: ["character", requestProjectId, requestCharacterId] });
      if (!isCurrentRequest()) return;
      setVoiceSavedSnapshot(JSON.stringify(profile));
      setVoiceMessage("表达声线已保存。之后写作将把这些设定作为对白风格参考。");
    } catch (reason) {
      if (isCurrentRequest()) setVoiceError(reason instanceof Error ? reason.message : "保存表达声线失败。");
    } finally {
      if (voiceSaveLock.current === requestLock) voiceSaveLock.current = null;
      if (isCurrentRequest()) setVoiceSaving(false);
    }
  }
  const facts = [["当前位置", data.current_state?.location_id], ["当前目标", data.goals?.current], ["当前情绪", data.emotional_state?.current || data.emotional_state?.mood], ["身体状态", data.physical_state?.status]];
  const profileFields = Object.entries(data.profile || {}).filter(([, value]) => typeof value !== "object");
  const visibleProfileFields = profileFieldsExpanded ? profileFields : profileFields.slice(0, 8);
  const renderList = (title:string, records:unknown, empty:string) => <SectionCard title={title}>{Array.isArray(records) && records.length ? <div className="detail-list">{records.map((item:any, index) => <div className="detail-line" key={item.id || index}><strong>{item.name || item.title || item.description || String(item)}</strong>{typeof item === "object" && <span>{present(item.status || item.cost || item.quantity)}</span>}</div>)}</div> : <EmptyState title={empty} description="随着世界演出和角色发展，这里会逐步出现记录。" />}</SectionCard>;
  return <main className="stack">
    <PageHeader title={data.name} description={data.profile?.role || data.profile?.identity || "人物档案"} action={<div className="row">{backToLibrary}<StatusBadge value={displayStatus(data.active === false ? "PAUSED" : "ACTIVE")} /></div>} />
    <section className="character-hero"><div className="avatar-placeholder" aria-hidden="true">{data.name?.slice(0, 1)}</div><div className="state-grid">{facts.map(([label, value]) => <div key={label}><small>{label}</small><strong>{present(value)}</strong></div>)}</div></section>
    <nav className="detail-tabs" role="tablist" aria-label="人物详情导航" onKeyDown={(event) => {
      const nextTab = characterTabKeyboardTarget(tab, event.key);
      if (!nextTab) return;
      event.preventDefault();
      setTab(nextTab);
      tabRefs.current.get(nextTab)?.focus();
    }}>{tabs.map(([key, label, Icon]) => <button key={key} ref={(element) => { if (element) tabRefs.current.set(key, element); }} type="button" role="tab" id={`${tabListId}-tab-${key}`} aria-selected={tab === key} aria-controls={`${tabListId}-panel-${key}`} tabIndex={tab === key ? 0 : -1} className={tab === key ? "active" : ""} onClick={() => setTab(key)}><Icon size={15} /> {label}</button>)}</nav>
    <div role="tabpanel" id={`${tabListId}-panel-overview`} aria-labelledby={`${tabListId}-tab-overview`} tabIndex={0} hidden={tab !== "overview"}>{tab === "overview" && <SectionCard title="人物概览"><p>{data.profile?.description || data.profile?.summary || "暂无人物简介。"}</p><div id={profileFieldsId} className="key-value-grid">{visibleProfileFields.map(([key, value]) => <div key={key}><small>{key}</small><span>{String(value)}</span></div>)}</div>{profileFields.length > 8 && <button type="button" className="secondary" aria-expanded={profileFieldsExpanded} aria-controls={profileFieldsId} onClick={() => setProfileFieldsExpanded((expanded) => !expanded)}>{profileFieldsExpanded ? "收起" : "显示全部"}</button>}</SectionCard>}</div>
    <div role="tabpanel" id={`${tabListId}-panel-voice`} aria-labelledby={`${tabListId}-tab-voice`} tabIndex={0} hidden={tab !== "voice"}>{tab === "voice" && <SectionCard title="表达声线" description="只描述角色说话时的语域、节奏和措辞，不填写具体台词、剧情内容或秘密。Writer 会把这些设定作为对白风格参考，不会当成故事事实，也不会强迫角色重复口头禅。">{Boolean(data) && voiceProfileSnapshot(voiceDraft) !== voiceSavedSnapshot && <p className="preview-warning" role="status">有未保存的表达声线修改。</p>}<div className="form-grid">
      <label className="field"><span>语域与场合</span><textarea value={voiceDraft.register} onChange={(event) => setVoiceDraft({ ...voiceDraft, register: event.target.value })} placeholder="例如：对长辈客气，工作时简短清楚" disabled={voiceSaving} /></label>
      <label className="field"><span>常用措辞</span><textarea value={voiceDraft.diction} onChange={(event) => setVoiceDraft({ ...voiceDraft, diction: event.target.value })} placeholder="例如：偏具体名词，不用网络流行语" disabled={voiceSaving} /></label>
      <label className="field"><span>句子长度</span><input value={voiceDraft.sentence_length} onChange={(event) => setVoiceDraft({ ...voiceDraft, sentence_length: event.target.value })} placeholder="例如：平时短句，解释时会补充缘由" disabled={voiceSaving} /></label>
      <label className="field"><span>表达节奏</span><input value={voiceDraft.rhythm} onChange={(event) => setVoiceDraft({ ...voiceDraft, rhythm: event.target.value })} placeholder="例如：先停顿，再给结论" disabled={voiceSaving} /></label>
      <label className="field"><span>直接程度</span><input value={voiceDraft.directness} onChange={(event) => setVoiceDraft({ ...voiceDraft, directness: event.target.value })} placeholder="例如：回避冲突时绕开问题" disabled={voiceSaving} /></label>
      <label className="field"><span>比喻习惯</span><input value={voiceDraft.metaphor_style} onChange={(event) => setVoiceDraft({ ...voiceDraft, metaphor_style: event.target.value })} placeholder="例如：只用与修复工作相关的比喻" disabled={voiceSaving} /></label>
      <label className="field full"><span>对白习惯 <small>每项一行</small></span><textarea value={voiceDraft.dialogue_habits} onChange={(event) => setVoiceDraft({ ...voiceDraft, dialogue_habits: event.target.value })} disabled={voiceSaving} /></label>
      <label className="field full"><span>可选口头表达 <small>每项一行，避免每句都重复</small></span><textarea value={voiceDraft.verbal_tics} onChange={(event) => setVoiceDraft({ ...voiceDraft, verbal_tics: event.target.value })} disabled={voiceSaving} /></label>
      <label className="field full"><span>不符合该人物的表达 <small>每项一行</small></span><textarea value={voiceDraft.avoid} onChange={(event) => setVoiceDraft({ ...voiceDraft, avoid: event.target.value })} disabled={voiceSaving} /></label>
    </div>{voiceError && <div className="error-state" role="alert"><span>{voiceError}</span><button type="button" className="button secondary" onClick={() => void saveVoiceProfile()}>重试保存</button></div>}{voiceMessage && <p className="success-note" role="status">{voiceMessage}</p>}<button onClick={() => void saveVoiceProfile()} disabled={voiceSaving || voiceProfileSnapshot(voiceDraft) === voiceSavedSnapshot}><Save size={15} />{voiceSaving ? "正在保存…" : voiceProfileSnapshot(voiceDraft) === voiceSavedSnapshot ? "已保存" : "保存表达声线"}</button></SectionCard>}</div>
    <div role="tabpanel" id={`${tabListId}-panel-knowledge`} aria-labelledby={`${tabListId}-tab-knowledge`} tabIndex={0} hidden={tab !== "knowledge"}>{tab === "knowledge" && <SectionCard title="人物认知">{knowledge.isLoading ? <LoadingState /> : knowledge.isError ? <ErrorState message="暂时无法读取人物认知。" retry={() => void knowledge.refetch()} /> : <div className="knowledge-grid">{["KNOWN", "SUSPECTED", "FALSE_BELIEF"].map(status => <div key={status}><h3>{term(status)}</h3>{knowledge.data?.filter(item => item.status === status).length ? knowledge.data.filter(item => item.status === status).map(item => <p className="knowledge-line" key={item.id}><strong>{item.proposition}</strong><small>可信度：{present(item.confidence)} · 来源：{present(item.source)}</small></p>) : <p className="muted">暂无记录</p>}</div>)}</div>}</SectionCard>}</div>
    <div role="tabpanel" id={`${tabListId}-panel-memory`} aria-labelledby={`${tabListId}-tab-memory`} tabIndex={0} hidden={tab !== "memory"}>{tab === "memory" && <SectionCard title="人物记忆">{memories.isLoading ? <LoadingState /> : memories.isError ? <ErrorState message="暂时无法读取人物记忆。" retry={() => void memories.refetch()} /> : <div className="stack"><label className="field"><span>筛选人物记忆</span><input type="search" aria-label="筛选人物记忆" placeholder="内容或发生时间" value={memoryQuery} onChange={(event) => setMemoryFilter({ projectId, characterId, query: event.target.value })} /></label>{memories.data?.length ? <><p role="status" aria-live="polite">显示 {visibleMemories.length} / {memories.data.length} 条记忆</p>{hasMemoryFilter && <button type="button" className="secondary" onClick={() => setMemoryFilter({ projectId, characterId, query: "" })}>清除筛选</button>}{visibleMemories.length ? <div className="memory-list">{visibleMemories.map(item => <article key={item.id}><div><strong>{item.content}</strong><small>{item.happened_at || "时间未记录"}</small></div><span title={`重要度 ${item.importance || 0}`}>{"★".repeat(Math.max(0, Math.min(5, Math.round(item.importance || 0)))) || "-"}</span></article>)}</div> : <EmptyState title="没有匹配结果" description="更换关键词，或清除筛选条件。" />}</> : <EmptyState title="暂无记忆记录" description="人物经历过可沉淀的事件后，记忆会出现在这里。" />}</div>}</SectionCard>}</div>
    <div role="tabpanel" id={`${tabListId}-panel-relationships`} aria-labelledby={`${tabListId}-tab-relationships`} tabIndex={0} hidden={tab !== "relationships"}>{tab === "relationships" && renderList("人物关系", Object.entries(data.relationships || {}).map(([name, value]) => ({ name, description: typeof value === "object" ? JSON.stringify(value) : value })), "暂无关系记录")}</div>
    <div role="tabpanel" id={`${tabListId}-panel-abilities`} aria-labelledby={`${tabListId}-tab-abilities`} tabIndex={0} hidden={tab !== "abilities"}>{tab === "abilities" && renderList("能力", data.abilities, "暂无能力记录")}</div>
    <div role="tabpanel" id={`${tabListId}-panel-inventory`} aria-labelledby={`${tabListId}-tab-inventory`} tabIndex={0} hidden={tab !== "inventory"}>{tab === "inventory" && renderList("物品", data.inventory, "暂无物品记录")}</div>
    <div role="tabpanel" id={`${tabListId}-panel-arc`} aria-labelledby={`${tabListId}-tab-arc`} tabIndex={0} hidden={tab !== "arc"}>{tab === "arc" && <EmptyState title="当前还没有人物弧记录" description="人物弧会在后续剧情与正式场景中逐步沉淀。" />}</div>
    <div role="tabpanel" id={`${tabListId}-panel-developer`} aria-labelledby={`${tabListId}-tab-developer`} tabIndex={0} hidden={tab !== "developer"}>{tab === "developer" && <DeveloperData value={data} label="人物原始数据" />}</div>
  </main>;
}
