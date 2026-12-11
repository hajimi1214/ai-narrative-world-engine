"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Check, ChevronDown, ChevronRight, Download, FileText, Lock, RefreshCw, Save, Sparkles, WandSparkles } from "lucide-react";
import { api } from "../../../lib";
import { buildApprovedPlanExport, buildApprovedPlanMarkdown } from "../../../planning-export";
import { ErrorState, PageHeader, SectionCard, StatusBadge } from "../../../../components/ui/primitives";
import { planningEditorSnapshot } from "../../../planning-dirty";

type Chapter = { id: string; number: number; volume_number: number; arc_number: number; title: string; summary: string; objective: string; conflict: string; start_state: Record<string, unknown>; end_state: Record<string, unknown>; status: string; locked: boolean; pov_character_ref?: string; must_events: string[]; forbidden_events: string[]; allowed_reveals: string[]; forbidden_reveals: string[]; scene_beats: string[] };
type Volume = { id: string; number: number; title: string; summary: string; theme?: string; core_question?: string; major_conflict?: string; start_state?: Record<string, unknown>; end_state?: Record<string, unknown>; main_thread?: string; ending_turn?: string; foreshadowing?: string[]; start_chapter: number; end_chapter: number; arc_numbers: number[]; turning_points: string[] };
type Arc = { id: string; number: number; volume_number: number; title: string; goal: string; summary: string; core_question?: string; start_state?: Record<string, unknown>; end_state?: Record<string, unknown>; turning_points: string[]; thread_refs: string[] };
type Plan = { id: string; version: number; status: string; premise?: string; framing: Record<string, any>; macro_plan: Record<string, any>; volumes: Volume[]; arcs: Arc[]; chapters: Chapter[]; counts: Record<string, number> };
type PlanningDraftSaveStatus = "idle" | "waiting" | "saving" | "saved" | "failed";

function safePlanningProjectId(projectId: string) {
  return projectId.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "project";
}

const blank = { inspiration: "", genre: "", audience: "成人读者", target_chapters: 30, target_words_per_chapter: 3000, pov: "THIRD_PERSON_LIMITED", ending_known: true, tone: "克制、具体、有画面感", style_samples: "", forbidden_content: "" };
const lines = (value: string) => value.split(/\n|、|,/).map((item) => item.trim()).filter(Boolean);
const paragraphs = (value: string) => value.split(/\r?\n/).map((item) => item.trim()).filter(Boolean);
const stateText = (value?: Record<string, unknown>) => Object.entries(value || {}).map(([key, item]) => `${key}=${JSON.stringify(item)}`).join("\n");
const parseState = (value: string): Record<string, unknown> => {
  const result: Record<string, unknown> = {};
  for (const line of value.split("\n")) {
    const separator = line.indexOf("=");
    if (separator < 0) continue;
    const key = line.slice(0, separator).trim();
    if (!key) continue;
    const rawValue = line.slice(separator + 1).trim();
    try { result[key] = JSON.parse(rawValue); }
    catch { result[key] = rawValue; }
  }
  return result;
};
function isCurrentPlanningLoad(requestId: number, currentRequestId: number, projectId: string, currentProjectId: string) {
  return requestId === currentRequestId && projectId === currentProjectId;
}
function normalizePlanningSearch(value: string) {
  return value.toLowerCase().replace(/\s+/g, "");
}
function chapterMatchesPlanningNavigation(chapter: Chapter, query: string) {
  const normalizedQuery = normalizePlanningSearch(query);
  if (!normalizedQuery) return true;
  return [
    String(chapter.number),
    `第 ${chapter.number} 章`,
    chapter.title,
    chapter.summary,
    chapter.objective,
    chapter.conflict,
  ].some((value) => normalizePlanningSearch(String(value || "")).includes(normalizedQuery));
}
function filterPlanningNavigation(chapters: Chapter[], volumes: Volume[], arcs: Arc[], query: string) {
  const normalizedQuery = normalizePlanningSearch(query);
  const matchingVolumeNumbers = new Set(normalizedQuery
    ? volumes.filter((volume) => normalizePlanningSearch(volume.title).includes(normalizedQuery)).map((volume) => volume.number)
    : []);
  const matchingArcKeys = new Set(normalizedQuery
    ? arcs.filter((arc) => normalizePlanningSearch(arc.title).includes(normalizedQuery)).map((arc) => `${arc.volume_number}:${arc.number}`)
    : []);
  const visibleChapters = normalizedQuery
    ? chapters.filter((chapter) => chapterMatchesPlanningNavigation(chapter, normalizedQuery)
      || matchingVolumeNumbers.has(chapter.volume_number)
      || matchingArcKeys.has(`${chapter.volume_number}:${chapter.arc_number}`))
    : chapters;
  const visibleVolumes = normalizedQuery
    ? volumes.filter((volume) => matchingVolumeNumbers.has(volume.number)
      || visibleChapters.some((chapter) => chapter.volume_number === volume.number))
    : volumes;
  const visibleArcs = normalizedQuery
    ? arcs.filter((arc) => matchingVolumeNumbers.has(arc.volume_number)
      || matchingArcKeys.has(`${arc.volume_number}:${arc.number}`)
      || visibleChapters.some((chapter) => chapter.volume_number === arc.volume_number && chapter.arc_number === arc.number))
    : arcs;
  return { chapters: visibleChapters, volumes: visibleVolumes, arcs: visibleArcs, hasMatches: visibleVolumes.length > 0 };
}
const macroGroups = [
  { title: "故事驱动", description: "定义这本书为什么能持续推进。", fields: [["story_engine", "故事发动机", "full"], ["core_conflict", "主线冲突", ""], ["long_term_opposition", "长期对立", ""]] },
  { title: "人物与代价", description: "明确主角的去向和对手的目标。", fields: [["protagonist_endpoint", "主角终点", ""], ["antagonist_goal", "反派目标", ""]] },
  { title: "节奏与兑现", description: "把前期承诺、转折与结局串成一条线。", fields: [["first_thirty_chapter_promise", "前 30 章承诺", "full"], ["mid_late_turn", "中后期转折", ""], ["ending_payoff", "结局兑现", ""]] },
];

export default function PlanningPage({ params }: { params: { id: string } }) {
  const [plan, setPlan] = useState<Plan | null>(null); const [form, setForm] = useState(blank); const [premise, setPremise] = useState("");
  const formRef = useRef(form); formRef.current = form;
  const premiseRef = useRef(premise); premiseRef.current = premise;
  const [chapter, setChapter] = useState<Chapter | null>(null); const [volume, setVolume] = useState<Volume | null>(null); const [arc, setArc] = useState<Arc | null>(null); const [view, setView] = useState("macro"); const [open, setOpen] = useState<Record<number, boolean>>({}); const [navigationSearch, setNavigationSearch] = useState("");
  const [busy, setBusy] = useState(false); const [message, setMessage] = useState(""); const [error, setError] = useState("");
  const [loadError, setLoadError] = useState(""); const [loadPending, setLoadPending] = useState(true);
  const [draftSaveStatus, setDraftSaveStatus] = useState<PlanningDraftSaveStatus>("idle"); const [draftSaveError, setDraftSaveError] = useState("");
  const savedSnapshot = useRef(planningEditorSnapshot("setup", { form, premise }));
  const savedMacroPlan = useRef<Record<string, any>>({});
  const autosaveRevision = useRef(0);
  const autosavePendingSaves = useRef(new Map<string, number>());
  const autosaveNeedsReconcile = useRef(new Set<string>());
  const autosaveQueue = useRef<Promise<void>>(Promise.resolve());
  const currentProjectId = useRef(params.id); currentProjectId.current = params.id;
  const planningLoadRequest = useRef(0);
  const currentLocation = useRef("");
  const currentRouterState = useRef<unknown>(null);
  const [, setSnapshotVersion] = useState(0);
  const planRef = useRef(plan); planRef.current = plan;
  const currentSnapshot = planningEditorSnapshot(plan ? view : "setup", { plan, form, premise, volume, arc, chapter });
  const dirty = currentSnapshot !== savedSnapshot.current;
  const markSaved = (snapshot: string) => { savedSnapshot.current = snapshot; setSnapshotVersion((version) => version + 1); };
  const update = (key: string, value: any) => setForm((current) => ({ ...current, [key]: value }));
  const allowDiscard = () => !dirty || window.confirm("当前规划有未保存修改，确定放弃并继续吗？");
  const load = (confirmDiscard = true) => { if (confirmDiscard && !allowDiscard()) return; const projectId = params.id; const requestId = ++planningLoadRequest.current; const isCurrentRequest = () => isCurrentPlanningLoad(requestId, planningLoadRequest.current, projectId, currentProjectId.current); setBusy(true); setLoadPending(true); setLoadError(""); setError(""); setMessage(""); void Promise.all([api(`/projects/${projectId}/planning/plan`), api(`/projects/${projectId}`)]).then(([value, project]: [any, any]) => { if (!isCurrentRequest()) return; const next = value?.plan === null ? null : value as Plan; setPlan(next); if (next) { savedMacroPlan.current = next.macro_plan || {}; const nextChapter = next.chapters?.[0] || null; const nextVolume = next.volumes?.[0] || null; const nextArc = next.arcs?.[0] || null; setPremise(next.premise || ""); setForm({ ...blank, ...(next.framing || {}) }); setChapter(nextChapter); setVolume(nextVolume); setArc(nextArc); setView("macro"); markSaved(planningEditorSnapshot("macro", { plan: next, form: { ...blank, ...(next.framing || {}) }, premise: next.premise || "", chapter: nextChapter, volume: nextVolume, arc: nextArc })); return; } const recovered = project?.autonomy_settings?.planning_draft; if (recovered) { const nextForm = { ...blank, ...(recovered.form || {}) }; const nextPremise = recovered.premise || ""; setForm(nextForm); setPremise(nextPremise); setView("macro"); markSaved(planningEditorSnapshot("setup", { form: nextForm, premise: nextPremise })); return; } if (project?.story_seed) { const nextForm = { ...blank, inspiration: project.story_seed, genre: "东方玄幻悬疑 / 志怪推理长篇", target_chapters: 450, target_words_per_chapter: 2800, tone: "克制、具体、有画面感；短句为主，结论藏在动作里" }; setForm(nextForm); setPremise(project.story_seed); setView("macro"); markSaved(planningEditorSnapshot("setup", { form: nextForm, premise: project.story_seed })); setMessage("已从项目保存的长篇资料恢复填写内容。 "); return; } setForm(blank); setPremise(""); setView("macro"); markSaved(planningEditorSnapshot("setup", { form: blank, premise: "" })); }).catch((reason) => { if (isCurrentRequest()) setLoadError(reason instanceof Error ? reason.message : "无法读取规划"); }).finally(() => { if (isCurrentRequest()) { setBusy(false); setLoadPending(false); } }); };
  function queueSetupDraftSave(projectId: string, revision: number, snapshot: string, draftForm: typeof form, draftPremise: string) {
    autosavePendingSaves.current.set(projectId, (autosavePendingSaves.current.get(projectId) || 0) + 1);
    autosaveQueue.current = autosaveQueue.current.catch(() => undefined).then(async () => {
      const isCurrentSave = () => revision === autosaveRevision.current
        && projectId === currentProjectId.current
        && !planRef.current
        && snapshot === planningEditorSnapshot("setup", { form: formRef.current, premise: premiseRef.current });
      try {
        if (!isCurrentSave()) return;
        setDraftSaveStatus("saving");
        setDraftSaveError("");
        const project = await api(`/projects/${projectId}`) as any;
        if (!isCurrentSave()) return;
        autosaveNeedsReconcile.current.add(projectId);
        await api(`/projects/${projectId}`, {
          method: "PATCH",
          body: JSON.stringify({
            autonomy_settings: {
              ...(project.autonomy_settings || {}),
              planning_draft: { form: draftForm, premise: draftPremise, saved_at: new Date().toISOString() },
            },
          }),
        });
        if (!isCurrentSave()) return;
        autosaveNeedsReconcile.current.delete(projectId);
        markSaved(snapshot);
        setDraftSaveStatus("saved");
      } catch {
        if (!isCurrentSave()) return;
        setDraftSaveStatus("failed");
        setDraftSaveError("自动保存失败，当前输入仍保留。请重试保存。");
      } finally {
        const pendingCount = (autosavePendingSaves.current.get(projectId) || 1) - 1;
        if (pendingCount === 0) autosavePendingSaves.current.delete(projectId);
        else autosavePendingSaves.current.set(projectId, pendingCount);
      }
    });
  }
  useEffect(() => {
    if (plan || busy) return;
    const revision = ++autosaveRevision.current;
    const projectId = params.id;
    const snapshot = planningEditorSnapshot("setup", { form, premise });
    const pendingSaves = autosavePendingSaves.current.get(projectId) || 0;
    if (snapshot === savedSnapshot.current && pendingSaves === 0 && !autosaveNeedsReconcile.current.has(projectId)) {
      setDraftSaveStatus("idle");
      setDraftSaveError("");
      return;
    }
    setDraftSaveStatus("waiting");
    setDraftSaveError("");
    // A reverted snapshot must still follow an earlier PATCH that may already be in flight.
    const timer = window.setTimeout(() => queueSetupDraftSave(projectId, revision, snapshot, form, premise), 700);
    return () => window.clearTimeout(timer);
  }, [params.id, form, premise, plan, busy]);
  function retrySetupDraftSave() {
    if (planRef.current) return;
    const projectId = params.id;
    const draftForm = formRef.current;
    const draftPremise = premiseRef.current;
    const revision = ++autosaveRevision.current;
    const snapshot = planningEditorSnapshot("setup", { form: draftForm, premise: draftPremise });
    setDraftSaveStatus("saving");
    setDraftSaveError("");
    queueSetupDraftSave(projectId, revision, snapshot, draftForm, draftPremise);
  }
  useEffect(() => { load(false); return () => { planningLoadRequest.current += 1; autosaveRevision.current += 1; }; }, [params.id]);
  useEffect(() => {
    currentLocation.current = window.location.href;
    currentRouterState.current = window.history.state;
    const beforeUnload = (event: BeforeUnloadEvent) => { if (!dirty) return; event.preventDefault(); event.returnValue = ""; };
    const guardHistoryNavigation = (event: PopStateEvent) => {
      if (!dirty && !busy) return;
      if (!busy && window.confirm("当前规划有未保存修改，确定离开并放弃吗？")) return;
      event.stopImmediatePropagation();
      window.history.pushState(currentRouterState.current, "", currentLocation.current);
      currentRouterState.current = window.history.state;
      if (busy) setError("规划操作正在进行，请完成后再离开。");
    };
    const guardInternalNavigation = (event: MouseEvent) => {
      if ((!dirty && !busy) || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      const link = target.closest<HTMLAnchorElement>("a[href]");
      if (!link || link.hasAttribute("download") || link.target === "_blank") return;
      const destination = new URL(link.href, window.location.href);
      if (destination.origin === window.location.origin && destination.pathname !== window.location.pathname && (busy || (dirty && !allowDiscard()))) {
        event.preventDefault(); event.stopPropagation();
        if (busy) setError("规划操作正在进行，请完成后再离开。");
      }
    };
    window.addEventListener("beforeunload", beforeUnload);
    window.addEventListener("popstate", guardHistoryNavigation, true);
    document.addEventListener("click", guardInternalNavigation, true);
    return () => { window.removeEventListener("beforeunload", beforeUnload); window.removeEventListener("popstate", guardHistoryNavigation, true); document.removeEventListener("click", guardInternalNavigation, true); };
  }, [dirty, busy]);
  async function generate() {
    const projectId = params.id;
    const requestId = ++planningLoadRequest.current;
    const isCurrentRequest = () => isCurrentPlanningLoad(requestId, planningLoadRequest.current, projectId, currentProjectId.current);
    setBusy(true); setError("");
    try {
      const next = await api(`/projects/${projectId}/planning/generate`, { method: "POST", body: JSON.stringify({ framing: { ...form, target_chapters: Number(form.target_chapters), target_words_per_chapter: Number(form.target_words_per_chapter), style_samples: paragraphs(form.style_samples), forbidden_content: paragraphs(form.forbidden_content) }, premise: premise || null, style_guide: { tone: form.tone }, anti_ai_rules: { forbidden_patterns: ["首先其次最后", "不禁", "仿佛", "命运的齿轮"] } }) }) as Plan;
      if (!isCurrentRequest()) return;
      setPlan(next); savedMacroPlan.current = next.macro_plan || {}; setChapter(next.chapters?.[0] || null); setVolume(next.volumes?.[0] || null); setArc(next.arcs?.[0] || null); setView("macro"); markSaved(planningEditorSnapshot("macro", { plan: next })); setMessage(`第 ${next.version} 版整本规划已生成。`);
    } catch (reason) {
      if (isCurrentRequest()) setError(reason instanceof Error ? reason.message : "生成失败");
    } finally {
      if (isCurrentRequest()) setBusy(false);
    }
  }
  async function saveMacro() {
    if (!plan || plan.status === "APPROVED") return;
    const projectId = params.id;
    const requestId = ++planningLoadRequest.current;
    const isCurrentRequest = () => isCurrentPlanningLoad(requestId, planningLoadRequest.current, projectId, currentProjectId.current);
    setBusy(true); setError("");
    try {
      await api(`/projects/${projectId}/planning/plans/${plan.id}`, { method: "PATCH", body: JSON.stringify({ macro_plan: plan.macro_plan }) });
      if (!isCurrentRequest()) return;
      savedMacroPlan.current = plan.macro_plan; markSaved(planningEditorSnapshot("macro", { plan })); setMessage("整本故事规划已保存。");
    } catch (reason) {
      if (isCurrentRequest()) setError(reason instanceof Error ? reason.message : "保存失败；修改仍保留。");
    } finally {
      if (isCurrentRequest()) setBusy(false);
    }
  }
  async function saveChapter(lock = false) {
    if (!plan || !chapter || chapter.locked) return;
    const projectId = params.id;
    const requestId = ++planningLoadRequest.current;
    const isCurrentRequest = () => isCurrentPlanningLoad(requestId, planningLoadRequest.current, projectId, currentProjectId.current);
    setBusy(true); setError("");
    try {
      const next = await api(`/projects/${projectId}/planning/plans/${plan.id}/chapters/${chapter.id}`, { method: "PATCH", body: JSON.stringify(lock ? { ...chapter, locked: true, status: "LOCKED" } : chapter) }) as Chapter;
      if (!isCurrentRequest()) return;
      setChapter(next); setPlan({ ...plan, chapters: plan.chapters.map((item) => item.id === next.id ? next : item) }); markSaved(planningEditorSnapshot("chapter", { chapter: next })); setMessage(`第 ${next.number} 章任务单已${lock ? "保存并锁定" : "保存"}。`);
    } catch (reason) {
      if (isCurrentRequest()) setError(reason instanceof Error ? reason.message : "保存失败；修改仍保留。");
    } finally {
      if (isCurrentRequest()) setBusy(false);
    }
  }
  async function saveNode(kind: "volume" | "arc") {
    if (!plan || plan.status === "APPROVED") return;
    const node: any = kind === "volume" ? volume : arc;
    if (!node) return;
    const projectId = params.id;
    const requestId = ++planningLoadRequest.current;
    const isCurrentRequest = () => isCurrentPlanningLoad(requestId, planningLoadRequest.current, projectId, currentProjectId.current);
    setBusy(true); setError("");
    try {
      const next = await api(`/projects/${projectId}/planning/plans/${plan.id}/${kind === "volume" ? "volumes" : "arcs"}/${node.number}`, { method: "PATCH", body: JSON.stringify(node) }) as Plan;
      if (!isCurrentRequest()) return;
      setPlan(next); savedMacroPlan.current = next.macro_plan || {}; const savedNode = kind === "volume" ? next.volumes.find((item) => item.id === node.id) : next.arcs.find((item) => item.id === node.id); if (kind === "volume") setVolume(savedNode || node); else setArc(savedNode || node); markSaved(planningEditorSnapshot(kind, kind === "volume" ? { volume: savedNode || node } : { arc: savedNode || node })); setMessage(`${kind === "volume" ? "卷" : "故事弧"}规划已保存。`);
    } catch (reason) {
      if (isCurrentRequest()) setError(reason instanceof Error ? reason.message : "保存失败；修改仍保留。");
    } finally {
      if (isCurrentRequest()) setBusy(false);
    }
  }
  async function regenerate(scope: "volume" | "chapter") {
    if (!plan || !allowDiscard()) return;
    const projectId = params.id;
    const path = scope === "volume" && volume ? `/projects/${projectId}/planning/plans/${plan.id}/volumes/${volume.number}/regenerate` : chapter ? `/projects/${projectId}/planning/plans/${plan.id}/chapters/${chapter.id}/regenerate` : "";
    if (!path) return;
    const requestId = ++planningLoadRequest.current;
    const isCurrentRequest = () => isCurrentPlanningLoad(requestId, planningLoadRequest.current, projectId, currentProjectId.current);
    setBusy(true); setError("");
    try {
      const result = await api(path, { method: "POST", body: JSON.stringify({}) }) as any;
      if (!isCurrentRequest()) return;
      setPlan(result.plan); savedMacroPlan.current = result.plan.macro_plan || {}; const nextChapter = result.plan.chapters?.find((item: Chapter) => item.number === chapter?.number) || result.plan.chapters?.[0] || null; setChapter(nextChapter); if (scope === "volume") { const nextVolume = result.plan.volumes?.find((item: Volume) => item.id === volume?.id) || result.plan.volumes?.[0] || null; setVolume(nextVolume); setView("volume"); markSaved(planningEditorSnapshot("volume", { volume: nextVolume })); } else { setView("chapter"); markSaved(planningEditorSnapshot("chapter", { chapter: nextChapter })); } setMessage(`已生成第 ${result.plan.version} 版局部规划，影响 ${result.impact.affected_chapters.length} 个章节。`);
    } catch (reason) {
      if (isCurrentRequest()) setError(reason instanceof Error ? reason.message : "局部重做失败");
    } finally {
      if (isCurrentRequest()) setBusy(false);
    }
  }
  async function approve() {
    if (!plan) return;
    if (dirty) { setError("当前规划有未保存修改；请先保存或放弃修改，再审批。"); return; }
    const projectId = params.id;
    const requestId = ++planningLoadRequest.current;
    const isCurrentRequest = () => isCurrentPlanningLoad(requestId, planningLoadRequest.current, projectId, currentProjectId.current);
    setBusy(true); setError("");
    try {
      const next = await api(`/projects/${projectId}/planning/plans/${plan.id}/approve`, { method: "POST" }) as Plan;
      if (!isCurrentRequest()) return;
      setPlan(next); savedMacroPlan.current = next.macro_plan || {}; markSaved(planningEditorSnapshot("macro", { plan: next })); setMessage("规划已审批，可以进入章节写作阶段。");
    } catch (reason) {
      if (isCurrentRequest()) setError(reason instanceof Error ? reason.message : "审批失败");
    } finally {
      if (isCurrentRequest()) setBusy(false);
    }
  }
  function selectNode(nextView: "macro" | "volume" | "arc" | "chapter", node?: Volume | Arc | Chapter) {
    if (busy) return false;
    const sameNode = nextView === view && (nextView === "macro" || (node && (nextView === "volume" ? volume?.id : nextView === "arc" ? arc?.id : chapter?.id) === node.id));
    if (!sameNode && !allowDiscard()) return false;
    if (!sameNode) {
      if (dirty && view === "macro" && plan) setPlan({ ...plan, macro_plan: savedMacroPlan.current });
      if (nextView === "macro") markSaved(planningEditorSnapshot("macro", { plan }));
      if (nextView === "volume" && node) { setVolume(node as Volume); markSaved(planningEditorSnapshot("volume", { volume: node })); }
      if (nextView === "arc" && node) { setArc(node as Arc); markSaved(planningEditorSnapshot("arc", { arc: node })); }
      if (nextView === "chapter" && node) { setChapter(node as Chapter); markSaved(planningEditorSnapshot("chapter", { chapter: node })); }
      setView(nextView);
    }
    return true;
  }
  function downloadApprovedPlan() {
    setError(""); setMessage("");
    if (!plan || plan.status !== "APPROVED") { setError("仅已审批的全书规划可以导出。"); return; }
    try {
      const blob = new Blob([JSON.stringify(buildApprovedPlanExport(params.id, plan), null, 2)], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      const safeProjectId = safePlanningProjectId(params.id);
      anchor.href = url; anchor.download = `approved-story-plan-${safeProjectId}-v${plan.version}.json`;
      document.body.appendChild(anchor); anchor.click(); anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setMessage(`第 ${plan.version} 版已审批全书规划 JSON 已下载。`);
    } catch {
      setError("规划导出失败，请重试。");
    }
  }
  function downloadApprovedPlanMarkdown() {
    setError(""); setMessage("");
    if (!plan || plan.status !== "APPROVED") { setError("仅已审批的全书规划可以导出。"); return; }
    try {
      const blob = new Blob([buildApprovedPlanMarkdown(params.id, plan)], { type: "text/markdown;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url; anchor.download = `approved-story-plan-${safePlanningProjectId(params.id)}-v${plan.version}.md`;
      document.body.appendChild(anchor); anchor.click(); anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setMessage(`第 ${plan.version} 版已审批全书规划 Markdown 已下载。`);
    } catch {
      setError("规划 Markdown 导出失败，请重试。");
    }
  }
  const field = (label: string, value: any, onChange: (value: string) => void, full = false) => <label className={`field ${full ? "full" : ""}`}><span>{label}</span><textarea value={value || ""} onChange={(event) => onChange(event.target.value)} disabled={busy || (view === "chapter" && Boolean(chapter?.locked))} /></label>;
  const normalizedNavigationSearch = normalizePlanningSearch(navigationSearch);
  const filteredNavigation = filterPlanningNavigation(plan?.chapters || [], plan?.volumes || [], plan?.arcs || [], navigationSearch);
  const chapterList = (number: number, arcNumber?: number) => filteredNavigation.chapters.filter((item) => item.volume_number === number && (arcNumber === undefined || item.arc_number === arcNumber));
  return <main className="stack planning-page"><PageHeader title="整本规划" description="先确定故事承诺、故事弧和每章任务单，再进入正文生成。规划版本可回溯，锁定内容不会被静默改写。" action={<div className="row"><button className="secondary" onClick={() => load()} disabled={busy}><RefreshCw size={15} />刷新</button>{plan && <><button className="secondary" onClick={downloadApprovedPlan} disabled={busy || plan.status !== "APPROVED"}><Download size={15} />导出规划 JSON</button>{plan.status === "APPROVED" && <button className="secondary" onClick={downloadApprovedPlanMarkdown} disabled={busy}><FileText size={15} />导出规划 Markdown</button>}{plan.status !== "APPROVED" && <span className="muted" role="note">需先审批规划后导出。</span>}<button onClick={approve} disabled={busy || plan.status === "APPROVED"}><Check size={15} />{plan.status === "APPROVED" ? "已审批" : "审批规划"}</button></>}</div>} />
    {loadPending && <p className="muted" role="status">正在读取整本规划…</p>}{loadError && <ErrorState message={loadError} retry={() => load()} />}{error && <ErrorState message={error} retry={() => setError("")} />}{message && <div className="success-state"><Check size={16} />{message}</div>}{dirty && <div className="preview-warning" role="status">当前规划有未保存修改。切换节点、刷新或离开页面时会先提醒你。</div>}{!plan && draftSaveStatus !== "idle" && <div className="row" aria-live="polite"><span className={draftSaveStatus === "failed" ? "field-error" : "muted"} role={draftSaveStatus === "failed" ? "alert" : "status"}>{draftSaveStatus === "failed" ? draftSaveError : draftSaveStatus === "waiting" ? "有未保存修改，等待自动保存…" : draftSaveStatus === "saving" ? "正在保存初始设定草稿…" : "初始设定草稿已保存。"}</span>{draftSaveStatus === "failed" && <button type="button" className="secondary" onClick={retrySetupDraftSave}><RefreshCw size={15} />重试自动保存</button>}</div>}
    {!plan && <SectionCard title="从灵感开始" description="这里不填写正文，只填写会影响整本书的创作边界。"><div className="form-grid"><label className="field full"><span>一句话灵感</span><textarea value={form.inspiration} onChange={(event) => update("inspiration", event.target.value)} disabled={busy} placeholder="人物、欲望、阻力和代价是什么？" /></label><label className="field full"><span>故事种子 / 核心冲突</span><textarea value={premise} onChange={(event) => setPremise(event.target.value)} disabled={busy} placeholder="人物想要什么？谁在阻止？失败会失去什么？" /></label><label className="field"><span>类型 / 题材</span><input value={form.genre} onChange={(event) => update("genre", event.target.value)} disabled={busy} placeholder="悬疑、科幻、历史……" /></label><label className="field"><span>目标读者</span><input value={form.audience} onChange={(event) => update("audience", event.target.value)} disabled={busy} /></label><label className="field"><span>预计章节数</span><input type="number" min={3} max={500} value={form.target_chapters} onChange={(event) => update("target_chapters", event.target.value)} disabled={busy} /></label><label className="field"><span>每章目标字数</span><input type="number" min={500} max={20000} value={form.target_words_per_chapter} onChange={(event) => update("target_words_per_chapter", event.target.value)} disabled={busy} /></label><label className="field"><span>叙事视角</span><select value={form.pov} onChange={(event) => update("pov", event.target.value)} disabled={busy}><option value="THIRD_PERSON_LIMITED">第三人称限知</option><option value="FIRST_PERSON">第一人称</option><option value="THIRD_PERSON_OMNISCIENT">第三人称全知</option></select></label><label className="field"><span>整体文风</span><input value={form.tone} onChange={(event) => update("tone", event.target.value)} disabled={busy} /></label><label className="field full"><span>认可的文风样本 <small>每段一行，可选</small></span><textarea value={form.style_samples} onChange={(event) => update("style_samples", event.target.value)} disabled={busy} /></label><label className="field full"><span>禁止内容 <small>每项一行，可选</small></span><textarea value={form.forbidden_content} onChange={(event) => update("forbidden_content", event.target.value)} disabled={busy} /></label></div><div className="row"><button onClick={generate} disabled={busy || !form.inspiration.trim()}><Sparkles size={16} />{busy ? "正在规划……" : "用 DeepSeek 生成整本规划"}</button><span className="muted">不会生成正文，只生成可审阅的结构。</span></div></SectionCard>}
    {plan && <><SectionCard title={`第 ${plan.version} 版 · 整本规划`} aside={<StatusBadge value={plan.status} />}><div className="planning-summary"><div><small>卷</small><strong>{plan.counts?.volumes || 0}</strong></div><div><small>故事弧</small><strong>{plan.counts?.arcs || 0}</strong></div><div><small>首批章节任务</small><strong>{plan.counts?.chapters || 0} / {plan.framing?.target_chapters || 0}</strong></div><div><small>视角</small><strong>{plan.framing?.pov || "-"}</strong></div></div><p className="muted" style={{ marginTop: 14 }}>{plan.macro_plan?.logline || plan.macro_plan?.core_conflict || "整本规划已生成。"}</p></SectionCard><section className="planning-grid planning-workbench"><SectionCard title="规划导航" description="整本、卷和故事弧覆盖全书；首批章节任务会在后续检查点按窗口扩展。"><div className="plan-tree"><label className="field full"><span>搜索章节</span><input type="search" value={navigationSearch} onChange={(event) => setNavigationSearch(event.target.value)} placeholder="章节编号、标题、摘要、目标或冲突" /></label><button className={`tree-node ${view === "macro" ? "active" : ""}`} onClick={() => selectNode("macro")}>整本故事规划</button>{normalizedNavigationSearch && !filteredNavigation.hasMatches ? <div className="muted" role="status">没有匹配的章节。 <button type="button" className="secondary" onClick={() => setNavigationSearch("")}>清除搜索</button></div> : filteredNavigation.volumes.map((item) => { const isOpen = Boolean(normalizedNavigationSearch) || Boolean(open[item.number]); const childrenId = `plan-volume-${plan.id}-${item.number}-children`; return <div key={item.id}><button className="tree-node" aria-expanded={isOpen} aria-controls={childrenId} onClick={() => { if (selectNode("volume", item) && !normalizedNavigationSearch) setOpen((current) => ({ ...current, [item.number]: !current[item.number] })); }}>{isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}第 {item.number} 卷 · {item.title}</button><div id={childrenId} className="tree-children" style={{ display: isOpen ? undefined : "none" }}>{filteredNavigation.arcs.filter((arcItem) => arcItem.volume_number === item.number).map((arcItem) => <div key={arcItem.id}><button className="tree-node sub" onClick={() => selectNode("arc", arcItem)}>弧 {arcItem.number} · {arcItem.title}</button>{chapterList(item.number, arcItem.number).map((chapterItem) => <button className="tree-node leaf" key={chapterItem.id} onClick={() => selectNode("chapter", chapterItem)}>{chapterItem.locked ? <Lock size={12} /> : String(chapterItem.number).padStart(2, "0")} {chapterItem.title}</button>)}</div>)}</div></div>; })}</div></SectionCard><div className="planning-editor-stack"><SectionCard title={view === "macro" ? "整本故事" : view === "volume" ? `第 ${volume?.number} 卷` : view === "arc" ? `故事弧 · ${arc?.title}` : chapter ? `第 ${chapter.number} 章 · 任务单` : "选择章节"} action={view === "chapter" && chapter ? <Link className="button secondary" href={`/projects/${params.id}/chapters?chapter_number=${chapter.number}`}>打开章节工作台</Link> : undefined}>{view === "macro" && <div className="macro-editor">{macroGroups.map((group) => <section className="macro-group" key={group.title}><header><h3>{group.title}</h3><p>{group.description}</p></header><div className="form-grid">{group.fields.map(([key, label, full]) => <label className={`field ${full ? "full" : ""}`} key={key}><span>{label}</span><textarea value={plan.macro_plan?.[key] || ""} onChange={(event) => setPlan({ ...plan, macro_plan: { ...plan.macro_plan, [key]: event.target.value } })} disabled={busy || plan.status === "APPROVED"} /></label>)}</div></section>)}{plan.status === "APPROVED" && <p className="muted" role="note">此整本规划已审批，不能直接修改。</p>}<div className="planning-save-bar"><span>{plan.status === "APPROVED" ? "已审批的整本规划为只读。" : "修改只会在点击保存后写入当前规划版本。"}</span><button onClick={() => void saveMacro()} disabled={busy || plan.status === "APPROVED"}><Save size={15} />保存整本规划</button></div></div>}{view === "volume" && volume && <div className="form-grid">{field("卷标题", volume.title, (value) => setVolume({ ...volume, title: value }))}{field("卷主题", volume.theme, (value) => setVolume({ ...volume, theme: value }))}{field("核心问题", volume.core_question, (value) => setVolume({ ...volume, core_question: value }))}{field("主要冲突", volume.major_conflict, (value) => setVolume({ ...volume, major_conflict: value }))}{field("起点状态（每行 key=JSON 值；字符串加双引号）", stateText(volume.start_state), (value) => setVolume({ ...volume, start_state: parseState(value) }))}{field("终点状态（每行 key=JSON 值；字符串加双引号）", stateText(volume.end_state), (value) => setVolume({ ...volume, end_state: parseState(value) }))}{field("卷内主线", volume.main_thread, (value) => setVolume({ ...volume, main_thread: value }), true)}{field("卷末转折", volume.ending_turn, (value) => setVolume({ ...volume, ending_turn: value }), true)}{field("卷内伏笔和回收（每行一项）", (volume.foreshadowing || []).join("\n"), (value) => setVolume({ ...volume, foreshadowing: lines(value) }), true)}<div className="row"><button onClick={() => saveNode("volume")} disabled={busy}><Save size={15} />保存卷规划</button><button className="secondary" onClick={() => regenerate("volume")} disabled={busy}><WandSparkles size={15} />只重做这一卷</button></div></div>}{view === "arc" && arc && <div className="form-grid">{field("故事弧标题", arc.title, (value) => setArc({ ...arc, title: value }))}{field("弧目标", arc.goal, (value) => setArc({ ...arc, goal: value }))}{field("核心问题", arc.core_question, (value) => setArc({ ...arc, core_question: value }))}{field("起点状态（每行 key=JSON 值；字符串加双引号）", stateText(arc.start_state), (value) => setArc({ ...arc, start_state: parseState(value) }))}{field("终点状态（每行 key=JSON 值；字符串加双引号）", stateText(arc.end_state), (value) => setArc({ ...arc, end_state: parseState(value) }))}{field("转折点（每行一项）", (arc.turning_points || []).join("\n"), (value) => setArc({ ...arc, turning_points: lines(value) }))}{field("线程引用（每行一项）", (arc.thread_refs || []).join("\n"), (value) => setArc({ ...arc, thread_refs: lines(value) }))}<button onClick={() => saveNode("arc")} disabled={busy}><Save size={15} />保存故事弧</button></div>}{view === "chapter" && chapter && <div className="form-grid">{field("章节标题", chapter.title, (value) => setChapter({ ...chapter, title: value }))}{field("POV 角色 / 视角", chapter.pov_character_ref, (value) => setChapter({ ...chapter, pov_character_ref: value }))}{field("本章摘要", chapter.summary, (value) => setChapter({ ...chapter, summary: value }), true)}{field("章节目标", chapter.objective, (value) => setChapter({ ...chapter, objective: value }))}{field("核心冲突", chapter.conflict, (value) => setChapter({ ...chapter, conflict: value }))}{field("起始状态（每行 key=JSON 值；字符串加双引号）", stateText(chapter.start_state), (value) => setChapter({ ...chapter, start_state: parseState(value) }))}{field("结束状态（每行 key=JSON 值；字符串加双引号）", stateText(chapter.end_state), (value) => setChapter({ ...chapter, end_state: parseState(value) }))}{field("必须事件（每行一项）", (chapter.must_events || []).join("\n"), (value) => setChapter({ ...chapter, must_events: lines(value) }))}{field("禁止事件（每行一项）", (chapter.forbidden_events || []).join("\n"), (value) => setChapter({ ...chapter, forbidden_events: lines(value) }))}{field("允许揭示（每行一项）", (chapter.allowed_reveals || []).join("\n"), (value) => setChapter({ ...chapter, allowed_reveals: lines(value) }))}{field("禁止揭示（每行一项）", (chapter.forbidden_reveals || []).join("\n"), (value) => setChapter({ ...chapter, forbidden_reveals: lines(value) }))}{field("场景节拍（每行一项，建议 3-6 项）", (chapter.scene_beats || []).join("\n"), (value) => setChapter({ ...chapter, scene_beats: lines(value) }), true)}<div className="row">{!chapter.locked && <button onClick={() => saveChapter(false)} disabled={busy}><Save size={15} />保存任务单</button>}{!chapter.locked && <button className="secondary" onClick={() => saveChapter(true)} disabled={busy}><Lock size={15} />保存并锁定</button>}{!chapter.locked && <button className="secondary" onClick={() => regenerate("chapter")} disabled={busy}><WandSparkles size={15} />只重做本章</button>}{chapter.locked && <StatusBadge value="已锁定，不能直接修改" />}</div></div>}</SectionCard><SectionCard title="规划检查"><p className="muted">当前层级：{view === "macro" ? "整本故事" : view === "volume" ? "卷" : view === "arc" ? "故事弧" : "章节任务单"}。局部重做会产生新版本，旧版本可回溯；锁定章节不会被替换。</p></SectionCard></div></section></>}
  </main>;
}
