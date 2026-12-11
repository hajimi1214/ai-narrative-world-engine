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

type LegacyPageDraft = {
  version: 1;
  saved_at: string;
  values: Array<{ key: string; value: string; checked?: boolean }>;
};

type PageDraft = Omit<LegacyPageDraft, "version"> & {
  version: 1 | 2;
  legacy_v1_drafts?: LegacyPageDraft[];
};

type PageDraftSaveState = {
  projectId: string;
  pathname: string;
  draft: PageDraft;
  localStatus: "saved" | "failed";
  syncStatus: "saving" | "synced" | "failed";
};

function isCurrentProjectLoad(requestId: number, currentRequestId: number, requestProjectId: string, currentProjectId: string) {
  return requestId === currentRequestId && requestProjectId === currentProjectId;
}

function isPageDraft(value: unknown): value is PageDraftSaveState["draft"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const draft = value as { version?: unknown; saved_at?: unknown; values?: unknown; legacy_v1_drafts?: unknown };
  return (draft.version === 1 || draft.version === 2)
    && typeof draft.saved_at === "string"
    && Array.isArray(draft.values)
    && draft.values.length > 0
    && draft.values.every((item: unknown) => {
      if (!item || typeof item !== "object") return false;
      const field = item as { key?: unknown; value?: unknown; checked?: unknown };
      return typeof field.key === "string"
        && typeof field.value === "string"
        && (field.checked === undefined || typeof field.checked === "boolean");
    })
    && (draft.version === 1 || draft.legacy_v1_drafts === undefined
      || Array.isArray(draft.legacy_v1_drafts) && draft.legacy_v1_drafts.every((item) => isPageDraft(item) && item.version === 1));
}

function parsePageDraft(raw: string | null): PageDraft | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    return isPageDraft(value) ? value : null;
  } catch {
    return null;
  }
}

function preserveLegacyPageDrafts(draft: PageDraft, ...sources: unknown[]): PageDraft {
  // Keep legacy contents in the replacement value because the server stores one draft per path.
  const legacyDrafts: LegacyPageDraft[] = [];
  const seen = new Set<string>();
  for (const source of [draft, ...sources]) {
    if (!isPageDraft(source)) continue;
    const candidates = source.version === 1 ? [source as LegacyPageDraft] : source.legacy_v1_drafts || [];
    for (const candidate of candidates) {
      const key = JSON.stringify([candidate.saved_at, candidate.values.map(({ key, value, checked }) => [key, value, checked])]);
      if (seen.has(key)) continue;
      seen.add(key);
      legacyDrafts.push(candidate);
    }
  }
  return legacyDrafts.length ? { ...draft, legacy_v1_drafts: legacyDrafts } : draft;
}

function pageDraftRecoveryOrder(localDraft: PageDraftSaveState["draft"] | null, serverDraft: PageDraftSaveState["draft"] | null) {
  const candidates = [localDraft, serverDraft]
    .map((draft, index) => ({ draft, index, savedAt: draft ? Date.parse(draft.saved_at) : Number.NaN }))
    .filter((candidate): candidate is { draft: PageDraftSaveState["draft"]; index: number; savedAt: number } => candidate.draft !== null);

  candidates.sort((left, right) => {
    const leftHasTimestamp = Number.isFinite(left.savedAt);
    const rightHasTimestamp = Number.isFinite(right.savedAt);
    if (leftHasTimestamp !== rightHasTimestamp) return leftHasTimestamp ? -1 : 1;
    if (leftHasTimestamp && rightHasTimestamp && left.savedAt !== right.savedAt) {
      return left.savedAt > right.savedAt ? -1 : 1;
    }
    return left.index - right.index;
  });

  return candidates.map(({ draft }) => draft);
}

function pageDraftFieldKey(field: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement): string | null {
  const inputType = field instanceof HTMLInputElement ? field.type : "value";
  const sectionTitle = field.closest?.(".section-card")?.querySelector(".section-heading h2")?.textContent?.trim();
  const labelText = field.labels?.[0]?.textContent?.trim();
  const ariaLabel = field.getAttribute?.("aria-label")?.trim();
  let identity = "";
  if (field.name?.trim()) identity = `name:${field.name.trim()}`;
  else if (field.id?.trim()) identity = `id:${field.id.trim()}`;
  else if (ariaLabel) identity = `aria:${ariaLabel}`;
  else if (labelText) identity = `label:${sectionTitle ? `${sectionTitle}/` : ""}${labelText}`;

  if (!identity) return null;
  return `field:${JSON.stringify([identity, field.tagName, inputType])}`;
}

export function readLocalPageDraft(key: string, storage?: Pick<Storage, "getItem">): string | null {
  try {
    return (storage ?? window.localStorage).getItem(key);
  } catch {
    return null;
  }
}

export function removeLocalPageDraft(key: string, storage?: Pick<Storage, "removeItem">): void {
  try {
    (storage ?? window.localStorage).removeItem(key);
  } catch {
    // Local cleanup is best-effort when browser storage is unavailable.
  }
}

export function ProjectShell({ projectId, children }: { projectId: string; children: ReactNode }) {
  const pathname = usePathname(); const [collapsed, setCollapsed] = useState(false); const [drawer, setDrawer] = useState(false); const [projectLoadState, setProjectLoadState] = useState<ProjectLoadState>({ projectId: "", status: "loading" }); const [projectRetry, setProjectRetry] = useState(0); const [pageDraftSaveState, setPageDraftSaveState] = useState<PageDraftSaveState | null>(null);
  const menuRef = useRef<HTMLButtonElement>(null);
  const sidebarRef = useRef<HTMLElement>(null);
  const projectLoadSequence = useRef(0);
  const pageDraftSyncSequence = useRef(0);
  const pageDraftSyncQueue = useRef<Promise<void>>(Promise.resolve());
  const currentProjectId = useRef(projectId);
  const previousProjectId = useRef(projectId);
  currentProjectId.current = projectId;
  const projectState = projectLoadState.projectId === projectId ? projectLoadState : { projectId, status: "loading" as const };
  const project = projectState.status === "ready" ? projectState.project : undefined;
  const currentProjectRef = useRef<{ projectId: string; project: any } | null>(null);
  const visiblePageDraftSaveState = pageDraftSaveState?.projectId === projectId
    ? pageDraftSaveState
    : null;
  const pageDraftIsForCurrentPath = visiblePageDraftSaveState?.pathname === pathname;
  useEffect(() => {
    const syncSequenceAtLoadStart = pageDraftSyncSequence.current;
    const controller = new AbortController();
    const requestId = ++projectLoadSequence.current;
    setCollapsed(readLocalPageDraft("nwe-sidebar-collapsed") === "true");
    setProjectLoadState({ projectId, status: "loading" });
    api(`/projects/${projectId}`, { signal: controller.signal })
      .then((value) => {
        if (controller.signal.aborted || !isCurrentProjectLoad(requestId, projectLoadSequence.current, projectId, currentProjectId.current)) return;
        const cachedProject = currentProjectRef.current?.projectId === projectId
          ? currentProjectRef.current.project
          : null;
        const loadedProject = pageDraftSyncSequence.current !== syncSequenceAtLoadStart && cachedProject
          ? cachedProject
          : value;
        currentProjectRef.current = { projectId, project: loadedProject };
        setProjectLoadState({ projectId, status: "ready", project: loadedProject });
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
    if (previousProjectId.current === projectId) return;
    previousProjectId.current = projectId;
    pageDraftSyncSequence.current += 1;
    setPageDraftSaveState(null);
  }, [projectId]);
  useEffect(() => {
    setDrawer(false);
  }, [pathname]);
  useEffect(() => {
    if (!drawer) return;
    const sidebar = sidebarRef.current;
    const focusableElements = () => Array.from(sidebar?.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])') || [])
      .filter((element) => element.getAttribute("aria-disabled") !== "true"
        && getComputedStyle(element).display !== "none"
        && getComputedStyle(element).visibility !== "hidden");
    const first = focusableElements()[0];
    (first || sidebar)?.focus();
    const containFocus = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); setDrawer(false); menuRef.current?.focus(); return; }
      if (event.key !== "Tab") return;
      const focusable = focusableElements();
      const firstFocusable = focusable[0]; const lastFocusable = focusable[focusable.length - 1];
      if (!firstFocusable || !lastFocusable) { event.preventDefault(); sidebar?.focus(); }
      else if (event.shiftKey && (document.activeElement === firstFocusable || !sidebar?.contains(document.activeElement))) { event.preventDefault(); lastFocusable.focus(); }
      else if (!event.shiftKey && (document.activeElement === lastFocusable || !sidebar?.contains(document.activeElement))) { event.preventDefault(); firstFocusable.focus(); }
    };
    document.addEventListener("keydown", containFocus);
    return () => document.removeEventListener("keydown", containFocus);
  }, [drawer]);
  const draftKey = () => `nwe-page-draft:${projectId}:${pathname}`;
  const editableFields = () => Array.from(document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(".main-content input, .main-content textarea, .main-content select")).filter((field) => {
    const inputType = field instanceof HTMLInputElement ? field.type : "";
    return !field.disabled && !field.closest("[data-no-page-draft]") && !["password", "file", "hidden", "submit", "button", "reset"].includes(inputType);
  });
  const syncPageDraft = (save: Pick<PageDraftSaveState, "projectId" | "pathname" | "draft" | "localStatus">) => {
    const requestId = ++pageDraftSyncSequence.current;
    setPageDraftSaveState({ ...save, syncStatus: "saving" });
    pageDraftSyncQueue.current = pageDraftSyncQueue.current.catch(() => undefined).then(async () => {
      let preservedSave = save;
      try {
        let cachedProject = currentProjectRef.current?.projectId === save.projectId
          ? currentProjectRef.current.project
          : null;
        if (!cachedProject) {
          const loadedProject = await api(`/projects/${save.projectId}`) as any;
          cachedProject = currentProjectRef.current?.projectId === save.projectId
            ? currentProjectRef.current.project
            : loadedProject;
          if (currentProjectId.current === save.projectId && currentProjectRef.current?.projectId !== save.projectId) {
            currentProjectRef.current = { projectId: save.projectId, project: loadedProject };
          }
        }
        const storageKey = `nwe-page-draft:${save.projectId}:${save.pathname}`;
        const localDraft = parsePageDraft(readLocalPageDraft(storageKey));
        const draft = preserveLegacyPageDrafts(save.draft, localDraft, cachedProject?.autonomy_settings?.page_drafts?.[save.pathname]);
        preservedSave = { ...save, draft };
        try {
          // Enrich the latest local draft so an older queued save cannot replace newer form values.
          const localCopy = preserveLegacyPageDrafts(localDraft?.version === 2 ? localDraft : draft, draft);
          localStorage.setItem(storageKey, JSON.stringify(localCopy));
          preservedSave.localStatus = "saved";
        } catch {
          preservedSave.localStatus = "failed";
        }
        const autonomySettings = {
          ...(cachedProject?.autonomy_settings || {}),
          page_drafts: { ...(cachedProject?.autonomy_settings?.page_drafts || {}), [save.pathname]: draft },
        };
        const value = await api(`/projects/${save.projectId}`, {
          method: "PATCH",
          body: JSON.stringify({ autonomy_settings: autonomySettings }),
        });
        if (currentProjectId.current === save.projectId) {
          // Keep successful queued writes as the merge base for the next path, even when a newer save owns the UI state.
          currentProjectRef.current = { projectId: save.projectId, project: value };
          if (requestId === pageDraftSyncSequence.current) {
            setProjectLoadState((state) => state.projectId === save.projectId && state.status === "ready"
              ? { projectId: save.projectId, status: "ready", project: value }
              : state);
          }
        }
        if (requestId === pageDraftSyncSequence.current && currentProjectId.current === save.projectId) {
          setPageDraftSaveState({ ...preservedSave, syncStatus: "synced" });
        }
      } catch {
        if (requestId === pageDraftSyncSequence.current && currentProjectId.current === save.projectId) {
          setPageDraftSaveState({ ...preservedSave, syncStatus: "failed" });
        }
      }
    });
  };
  const savePageDraft = () => {
    const fields = editableFields();
    const values = fields.flatMap((field) => {
      const key = pageDraftFieldKey(field);
      return key ? [{ key, value: field.value, checked: field instanceof HTMLInputElement ? field.checked : undefined }] : [];
    });
    if (!values.length) return;

    const saveProjectId = projectId;
    const savePathname = pathname;
    const storageKey = `nwe-page-draft:${saveProjectId}:${savePathname}`;
    const localDraft = parsePageDraft(readLocalPageDraft(storageKey));
    const serverDraft = project?.autonomy_settings?.page_drafts?.[savePathname]
      ?? (currentProjectRef.current?.projectId === saveProjectId
        ? currentProjectRef.current.project?.autonomy_settings?.page_drafts?.[savePathname]
        : null);
    const previousSave = visiblePageDraftSaveState?.pathname === savePathname ? visiblePageDraftSaveState.draft : null;
    const draft = preserveLegacyPageDrafts({ version: 2, saved_at: new Date().toISOString(), values }, localDraft, serverDraft, previousSave);
    let localStatus: PageDraftSaveState["localStatus"] = "saved";
    try {
      localStorage.setItem(storageKey, JSON.stringify(draft));
    } catch {
      localStatus = "failed";
    }
    syncPageDraft({ projectId: saveProjectId, pathname: savePathname, draft, localStatus });
  };
  const retryPageDraftSave = () => {
    if (!visiblePageDraftSaveState || visiblePageDraftSaveState.syncStatus !== "failed") return;
    if (pageDraftIsForCurrentPath) {
      savePageDraft();
      return;
    }
    syncPageDraft(visiblePageDraftSaveState);
  };
  const handlePageDraftButton = () => {
    if (visiblePageDraftSaveState?.syncStatus === "failed") {
      retryPageDraftSave();
      return;
    }
    savePageDraft();
  };
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const key = draftKey();
      const localRaw = readLocalPageDraft(key);
      const localServerDraft = project?.autonomy_settings?.page_drafts?.[pathname];
      let localDraft: PageDraftSaveState["draft"] | null = null;
      let serverDraft: PageDraftSaveState["draft"] | null = null;
      if (localRaw) {
        try {
          const parsed: unknown = JSON.parse(localRaw);
          if (isPageDraft(parsed)) localDraft = parsed;
          else removeLocalPageDraft(key);
        } catch {
          removeLocalPageDraft(key);
        }
      }
      if (isPageDraft(localServerDraft)) serverDraft = localServerDraft;
      for (const parsed of pageDraftRecoveryOrder(localDraft, serverDraft)) {
        if (parsed.version !== 2) break;
        try {
          const saved = new Map(parsed.values.map((item) => [item.key, item]));
          editableFields().forEach((field) => {
            const key = pageDraftFieldKey(field);
            if (!key) return;
            const item = saved.get(key);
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
          break;
        } catch {
          // A DOM restoration error does not make the saved draft invalid.
          break;
        }
      }
    }, 100);
    const saveBeforeExit = () => savePageDraft();
    window.addEventListener("beforeunload", saveBeforeExit);
    return () => { window.clearTimeout(timer); window.removeEventListener("beforeunload", saveBeforeExit); };
  }, [pathname, projectId, project]);
  function toggle() { const next = !collapsed; setCollapsed(next); try { localStorage.setItem("nwe-sidebar-collapsed", String(next)); } catch { /* The shell remains usable without local storage. */ } }
  const navHrefs = groups.flatMap(({ items }) => items.filter(([, , , disabled]) => !disabled).map(([, route]) => `/projects/${projectId}${route ? `/${route}` : ""}`));
  const activeHref = activeNavigationHref(pathname, navHrefs);
  const nav = <nav className="sidebar-nav" aria-label="项目导航">{groups.map((group) => <div className="nav-group" key={group.label}><span className="nav-label">{group.label}</span>{group.items.map(([name, route, Icon, disabled]) => { const href = `/projects/${projectId}${route ? `/${route}` : ""}`; const active = href === activeHref; return disabled ? <span className="nav-item disabled" title="规划中" key={route}><Icon size={18} /><b>{name}</b></span> : <Link className={`nav-item ${active ? "active" : ""}`} href={href} key={route} aria-label={name} title={name} aria-current={active ? "page" : undefined} onClick={() => { savePageDraft(); setDrawer(false); }}><Icon size={18} aria-hidden="true" /><b>{name}</b></Link>; })}</div>)}</nav>;
  const pageDraftButtonLabel = visiblePageDraftSaveState?.syncStatus === "saving"
    ? pageDraftIsForCurrentPath ? "同步中…" : "同步上一页…"
    : visiblePageDraftSaveState?.syncStatus === "failed"
      ? pageDraftIsForCurrentPath ? "重试同步" : "重试上一页"
      : visiblePageDraftSaveState?.syncStatus === "synced"
        ? pageDraftIsForCurrentPath ? "已同步" : "上一页已同步"
        : "保存此页";
  const pageDraftRetryLabel = pageDraftIsForCurrentPath ? "重试保存当前草稿" : "重试上一页草稿";
  const pageDraftStatusPrefix = pageDraftIsForCurrentPath ? "本页草稿" : "上一页草稿";
  return <div className={`app-shell ${collapsed ? "sidebar-collapsed" : ""}`}><aside ref={sidebarRef} id="project-navigation" className={`sidebar ${drawer ? "drawer-open" : ""}`} tabIndex={drawer ? -1 : undefined}><div className="brand-lockup"><BrainCircuit size={24} /><div><strong>AI 自演小说世界引擎</strong><small>Narrative World Engine</small></div></div>{nav}<button className="collapse-button" title={collapsed ? "展开侧边栏" : "收起侧边栏"} onClick={toggle} aria-label={collapsed ? "展开侧边栏" : "收起侧边栏"}>{collapsed ? <ChevronRight size={18} /> : <ChevronLeft size={18} />}</button></aside>{drawer && <button className="drawer-backdrop" aria-label="关闭菜单" onClick={() => setDrawer(false)} /> }<div className="work-area"><header className="workspace-topbar"><button ref={menuRef} className="mobile-menu" aria-label={drawer ? "关闭导航" : "打开导航"} aria-expanded={drawer} aria-controls="project-navigation" onClick={() => setDrawer((value) => !value)}><Menu size={20} /></button><div className="breadcrumb"><Link href="/">项目</Link><span>/</span>{projectState.status === "ready" ? <strong>{project?.name || "未命名项目"}</strong> : projectState.status === "failed" ? <span role="alert"><span>无法读取项目。</span> <button type="button" className="secondary" onClick={() => { setProjectLoadState({ projectId, status: "loading" }); setProjectRetry((value) => value + 1); }}>重试</button></span> : <strong role="status">加载项目…</strong>}</div><div className="workspace-topbar-actions"><div className="world-status"><span><CircleDot size={14} /> {projectStatusLabel(project?.status)}</span><span>世界时间：{project?.current_world_time || "尚未建立世界时间"}</span></div><button className="secondary page-draft-save" onClick={handlePageDraftButton} title={pageDraftIsForCurrentPath ? "将本页尚未提交的表单保存到本机并同步到当前项目" : "同步上一页的草稿"} aria-label={pageDraftButtonLabel}><Save size={15} aria-hidden="true" /><span className="page-draft-save-label">{pageDraftButtonLabel}</span></button><AiLivePanel projectId={projectId} /></div></header><main className="main-content">{visiblePageDraftSaveState?.localStatus === "failed" && <p className="field-error" role="alert">本机草稿未能保留。</p>}{visiblePageDraftSaveState?.syncStatus === "saving" && <p className="muted" role="status">{pageDraftStatusPrefix}{visiblePageDraftSaveState.localStatus === "saved" ? "已保存到本机，正在同步到项目…" : "未能保存到本机，正在尝试同步到项目…"}</p>}{visiblePageDraftSaveState?.syncStatus === "synced" && <p className="muted" role="status">{pageDraftStatusPrefix}{visiblePageDraftSaveState.localStatus === "saved" ? "已保留在本机并同步到项目。" : "已同步到项目，但未能保存到本机。"}</p>}{visiblePageDraftSaveState?.syncStatus === "failed" && <p className="field-error" role="alert">{pageDraftStatusPrefix}{visiblePageDraftSaveState.localStatus === "saved" ? "已保留在本机，但项目同步失败。" : "本机保存和项目同步均失败。"} <button type="button" className="secondary" onClick={retryPageDraftSave}>{pageDraftRetryLabel}</button></p>}{children}</main></div></div>;
}
