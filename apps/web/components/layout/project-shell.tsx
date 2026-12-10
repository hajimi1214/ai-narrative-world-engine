"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState, type ComponentType, type ReactNode } from "react";
import { Archive, BookOpen, BrainCircuit, ChevronLeft, ChevronRight, CircleDot, Compass, FileText, Landmark, Menu, PlayCircle, Save, Settings, ShieldAlert, Sparkles, Users, Workflow, Wrench, History, PenLine } from "lucide-react";
import { api } from "../../app/lib";
import { displayStatus } from "../../app/terminology";
import { AiLivePanel } from "../live/ai-live-panel";

type NavItem = readonly [string, string, ComponentType<{ size?: number }>, boolean?];
type NavGroup = { label: string; items: readonly NavItem[] };

const groups: readonly NavGroup[] = [
  { label: "世界", items: [["世界总览", "", Compass], ["世界实体", "world-entities", Landmark], ["世界事实", "canon", BookOpen]] },
  { label: "人物", items: [["人物档案", "characters", Users]] },
  { label: "剧情", items: [["自动导演", "director/auto", Sparkles], ["整本规划", "planning", BookOpen], ["卷总览", "volumes", BookOpen], ["跨卷连续性", "continuity", History], ["当前卷导演", "director/volume", Sparkles], ["剧情线程", "story-threads", Workflow], ["导演台", "director", Sparkles], ["世界运行", "world-run", PlayCircle]] },
  { label: "写作", items: [["章节工作台", "chapters", PenLine], ["离线写作笺", "offline-notes", FileText], ["写作手册", "writing-bibles", FileText], ["反 AI 规则", "anti-ai-bibles", ShieldAlert]] },
  { label: "作品安全", items: [["小说安全", "safety", Archive], ["异常修复", "recovery-candidates", Wrench], ["历史改写", "retcon", History]] },
  { label: "设置", items: [["模型配置", "model-config", Settings]] },
] as const;

function activeNavigationHref(pathname: string, hrefs: readonly string[]) {
  let activeHref: string | null = null;
  for (const href of hrefs) {
    if ((pathname === href || pathname.startsWith(`${href}/`)) && (!activeHref || href.length > activeHref.length)) {
      activeHref = href;
    }
  }
  return activeHref;
}

export function projectStatusLabel(status?: string | null) {
  return status === "ACTIVE" ? "已启用" : displayStatus(status);
}

type ProjectLoadState =
  | { projectId: string; status: "loading" }
  | { projectId: string; status: "failed" }
  | { projectId: string; status: "ready"; project: any };

function isCurrentProjectLoad(requestId: number, currentRequestId: number, requestProjectId: string, currentProjectId: string) {
  return requestId === currentRequestId && requestProjectId === currentProjectId;
}

export function ProjectShell({ projectId, children }: { projectId: string; children: ReactNode }) {
  const pathname = usePathname(); const [collapsed, setCollapsed] = useState(false); const [drawer, setDrawer] = useState(false); const [projectLoadState, setProjectLoadState] = useState<ProjectLoadState>({ projectId: "", status: "loading" }); const [projectRetry, setProjectRetry] = useState(0); const [savedAt, setSavedAt] = useState<number | null>(null);
  const menuRef = useRef<HTMLButtonElement>(null);
  const projectLoadSequence = useRef(0);
  const currentProjectId = useRef(projectId);
  currentProjectId.current = projectId;
  const projectState = projectLoadState.projectId === projectId ? projectLoadState : { projectId, status: "loading" as const };
  const project = projectState.status === "ready" ? projectState.project : undefined;
  useEffect(() => {
    const controller = new AbortController();
    const requestId = ++projectLoadSequence.current;
    setCollapsed(localStorage.getItem("nwe-sidebar-collapsed") === "true");
    setProjectLoadState({ projectId, status: "loading" });
    api(`/projects/${projectId}`, { signal: controller.signal })
      .then((value) => {
        if (controller.signal.aborted || !isCurrentProjectLoad(requestId, projectLoadSequence.current, projectId, currentProjectId.current)) return;
        setProjectLoadState({ projectId, status: "ready", project: value });
      })
      .catch(() => {
        if (controller.signal.aborted || !isCurrentProjectLoad(requestId, projectLoadSequence.current, projectId, currentProjectId.current)) return;
        setProjectLoadState({ projectId, status: "failed" });
      });
    return () => {
      controller.abort();
      if (projectLoadSequence.current === requestId) projectLoadSequence.current += 1;
    };
  }, [projectId, projectRetry]);
  useEffect(() => {
    if (!drawer) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); setDrawer(false); menuRef.current?.focus(); }
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [drawer]);
  const draftKey = () => `nwe-page-draft:${projectId}:${pathname}`;
  const editableFields = () => Array.from(document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(".main-content input, .main-content textarea, .main-content select")).filter((field) => {
    const inputType = field instanceof HTMLInputElement ? field.type : "";
    return !field.disabled && !field.closest("[data-no-page-draft]") && !["password", "file", "hidden", "submit", "button", "reset"].includes(inputType);
  });
  const savePageDraft = () => {
    const fields = editableFields();
    const values = fields.map((field, index) => ({
      key: `${index}:${field.tagName}:${field instanceof HTMLInputElement ? field.type : "value"}`,
      value: field.value,
      checked: field instanceof HTMLInputElement ? field.checked : undefined,
    }));
    const draft = { version: 1, saved_at: new Date().toISOString(), values };
    if (values.length) {
      localStorage.setItem(draftKey(), JSON.stringify(draft));
      const autonomySettings = { ...(project?.autonomy_settings || {}), page_drafts: { ...(project?.autonomy_settings?.page_drafts || {}), [pathname]: draft } };
      const saveProjectId = projectId;
      void api(`/projects/${saveProjectId}`, { method: "PATCH", body: JSON.stringify({ autonomy_settings: autonomySettings }) })
        .then((value) => {
          if (currentProjectId.current !== saveProjectId) return;
          setProjectLoadState((state) => state.projectId === saveProjectId && state.status === "ready" ? { projectId: saveProjectId, status: "ready", project: value } : state);
        })
        .catch(() => undefined);
    }
    setSavedAt(Date.now());
  };
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const raw = localStorage.getItem(draftKey()) || (project?.autonomy_settings?.page_drafts?.[pathname] ? JSON.stringify(project.autonomy_settings.page_drafts[pathname]) : null);
      if (!raw) return;
      try {
        const draft = JSON.parse(raw) as { values?: Array<{ key: string; value: string; checked?: boolean }> };
        const saved = new Map((draft.values || []).map((item) => [item.key, item]));
        editableFields().forEach((field, index) => {
          const item = saved.get(`${index}:${field.tagName}:${field instanceof HTMLInputElement ? field.type : "value"}`);
          if (!item) return;
          if (field instanceof HTMLInputElement && ["checkbox", "radio"].includes(field.type)) {
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "checked")?.set;
            setter?.call(field, Boolean(item.checked));
          } else {
            const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : field instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
            Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(field, item.value);
          }
          field.dispatchEvent(new Event("input", { bubbles: true }));
          field.dispatchEvent(new Event("change", { bubbles: true }));
        });
      } catch { localStorage.removeItem(draftKey()); }
    }, 100);
    const saveBeforeExit = () => savePageDraft();
    window.addEventListener("beforeunload", saveBeforeExit);
    return () => { window.clearTimeout(timer); window.removeEventListener("beforeunload", saveBeforeExit); };
  }, [pathname, projectId, project]);
  function toggle() { const next = !collapsed; setCollapsed(next); localStorage.setItem("nwe-sidebar-collapsed", String(next)); }
  const navHrefs = groups.flatMap(({ items }) => items.filter(([, , , disabled]) => !disabled).map(([, route]) => `/projects/${projectId}${route ? `/${route}` : ""}`));
  const activeHref = activeNavigationHref(pathname, navHrefs);
  const nav = <nav className="sidebar-nav" aria-label="项目导航">{groups.map((group) => <div className="nav-group" key={group.label}><span className="nav-label">{group.label}</span>{group.items.map(([name, route, Icon, disabled]) => { const href = `/projects/${projectId}${route ? `/${route}` : ""}`; const active = href === activeHref; return disabled ? <span className="nav-item disabled" title="规划中" key={route}><Icon size={18} /><b>{name}</b></span> : <Link className={`nav-item ${active ? "active" : ""}`} href={href} key={route} aria-label={name} title={name} aria-current={active ? "page" : undefined} onClick={() => { savePageDraft(); setDrawer(false); }}><Icon size={18} aria-hidden="true" /><b>{name}</b></Link>; })}</div>)}</nav>;
  return <div className={`app-shell ${collapsed ? "sidebar-collapsed" : ""}`}><aside id="project-navigation" className={`sidebar ${drawer ? "drawer-open" : ""}`}><div className="brand-lockup"><BrainCircuit size={24} /><div><strong>AI 自演小说世界引擎</strong><small>Narrative World Engine</small></div></div>{nav}<button className="collapse-button" title={collapsed ? "展开侧边栏" : "收起侧边栏"} onClick={toggle} aria-label={collapsed ? "展开侧边栏" : "收起侧边栏"}>{collapsed ? <ChevronRight size={18} /> : <ChevronLeft size={18} />}</button></aside>{drawer && <button className="drawer-backdrop" aria-label="关闭菜单" onClick={() => setDrawer(false)} /> }<div className="work-area"><header className="workspace-topbar"><button ref={menuRef} className="mobile-menu" aria-label={drawer ? "关闭导航" : "打开导航"} aria-expanded={drawer} aria-controls="project-navigation" onClick={() => setDrawer((value) => !value)}><Menu size={20} /></button><div className="breadcrumb"><Link href="/">项目</Link><span>/</span>{projectState.status === "ready" ? <strong>{project?.name || "未命名项目"}</strong> : projectState.status === "failed" ? <span role="alert"><span>无法读取项目。</span> <button type="button" className="secondary" onClick={() => { setProjectLoadState({ projectId, status: "loading" }); setProjectRetry((value) => value + 1); }}>重试</button></span> : <strong role="status">加载项目…</strong>}</div><div className="workspace-topbar-actions"><div className="world-status"><span><CircleDot size={14} /> {projectStatusLabel(project?.status)}</span><span>世界时间：{project?.current_world_time || "尚未建立世界时间"}</span></div><button className="secondary page-draft-save" onClick={savePageDraft} title="将本页尚未提交的表单保存到本地和当前项目" aria-label="保存本页表单草稿"><Save size={15} aria-hidden="true" /><span className="page-draft-save-label">{savedAt ? "已保存" : "保存此页"}</span></button><AiLivePanel projectId={projectId} /></div></header><main className="main-content">{children}</main></div></div>;
}
