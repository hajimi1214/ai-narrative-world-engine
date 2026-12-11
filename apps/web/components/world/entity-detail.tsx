"use client";

import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Landmark } from "lucide-react";
import Link from "next/link";
import { api } from "../../app/lib";
import { term } from "../../app/terminology";
import { DeveloperData, ErrorState, LoadingState, PageHeader, SectionCard, StatusBadge } from "../ui/primitives";

export function entityProfilePresentation(profile: unknown): { description: string; entries: [string, unknown][] } {
  if (typeof profile === "string") return { description: profile, entries: [] };
  if (profile && typeof profile === "object" && !Array.isArray(profile)) {
    return { description: "", entries: Object.entries(profile) };
  }
  return { description: "", entries: [] };
}

export function formatEntityProfileValue(value: unknown): { text: string; structured: boolean } {
  if (value === undefined) return { text: "未提供", structured: false };
  if (value === null) return { text: "空值（null）", structured: false };
  if (typeof value === "object") return { text: JSON.stringify(value, null, 2) ?? "未提供", structured: true };
  return { text: String(value), structured: false };
}

export function isEntityInProject(item: unknown, projectId: string, entityId: string): boolean {
  if (!projectId || !entityId || !item || typeof item !== "object" || Array.isArray(item)) return false;
  const entity = item as { id?: unknown; project_id?: unknown };
  return typeof entity.id === "string" && entity.id.length > 0 && entity.id === entityId && entity.project_id === projectId;
}

export function EntityDetail({ projectId, entityId }: { projectId: string; entityId: string }) {
  const query = useQuery({ queryKey:["entity", projectId, entityId], queryFn:() => api(`/world-entities/${entityId}`) as Promise<any> });
  const [copyFeedback, setCopyFeedback] = useState<{ projectId: string; entityId: string; status: "copying" | "copied" | "failed" } | null>(null);
  const copyRequest = useRef(0);
  const currentCopyScope = useRef({ projectId, entityId });
  currentCopyScope.current = { projectId, entityId };
  const entityIdInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    copyRequest.current += 1;
    setCopyFeedback(null);
    return () => { copyRequest.current += 1; };
  }, [projectId, entityId]);
  const backLink = <Link className="button secondary" href={`/projects/${projectId}/world-entities`}>返回世界百科</Link>;
  const copyEntityId = async (id: string) => {
    const requestId = ++copyRequest.current;
    const scope = { projectId, entityId };
    const isCurrentRequest = () => copyRequest.current === requestId
      && currentCopyScope.current.projectId === scope.projectId
      && currentCopyScope.current.entityId === scope.entityId;
    setCopyFeedback({ ...scope, status: "copying" });
    try {
      if (typeof navigator === "undefined" || typeof navigator.clipboard?.writeText !== "function") throw new Error();
      await navigator.clipboard.writeText(id);
      if (isCurrentRequest()) setCopyFeedback({ ...scope, status: "copied" });
    } catch {
      if (isCurrentRequest()) {
        setCopyFeedback({ ...scope, status: "failed" });
        entityIdInput.current?.focus();
        entityIdInput.current?.select();
      }
    }
  };
  const visibleCopyStatus = copyFeedback?.projectId === projectId && copyFeedback.entityId === entityId
    ? copyFeedback.status
    : null;
  if (query.isLoading) return <main className="stack">{backLink}<LoadingState /></main>;
  if (query.isError) return <main className="stack">{backLink}<ErrorState message="暂时无法读取世界实体。" retry={() => void query.refetch()} /></main>;
  const item = query.data;
  if (!isEntityInProject(item, projectId, entityId)) return <main className="stack">{backLink}<ErrorState message="暂时无法读取世界实体。" retry={() => void query.refetch()} /></main>;
  const profile = entityProfilePresentation(item.profile);
  return (
    <main className="stack">
      <PageHeader
        title={item.name}
        description={`${term(item.entity_type)} · 世界百科`}
        action={<div className="row">{backLink}<StatusBadge value={item.active === false ? "已停用" : "可用"} /></div>}
      />
      <SectionCard title="实体资料">
        <div className="row" style={{ alignItems: "end", flexWrap: "wrap" }}>
          <label className="field" style={{ flex: "1 1 220px" }}>
            <span>实体 ID</span>
            <input ref={entityIdInput} aria-label="实体 ID" type="text" readOnly value={item.id} style={{ minWidth: 0 }} />
          </label>
          <button type="button" className="secondary" onClick={() => void copyEntityId(item.id)} disabled={visibleCopyStatus === "copying"}>
            {visibleCopyStatus === "copying" ? "正在复制…" : "复制实体 ID"}
          </button>
        </div>
        {visibleCopyStatus === "copied" && <p className="muted" role="status" aria-live="polite">实体 ID 已复制。</p>}
        {visibleCopyStatus === "failed" && <p className="field-error" role="alert">复制失败，请手动选择实体 ID 后复制。</p>}
        <div className="entity-profile">
          <Landmark size={26} />
          {profile.description.trim()
            ? <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{profile.description}</p>
            : profile.entries.length
              ? <div className="key-value-grid">
                {profile.entries.map(([key, value]) => {
                  const presentation = formatEntityProfileValue(value);
                  return <div key={key}>
                    <small>{key}</small>
                    {presentation.structured
                      ? <pre style={{ margin: 0, maxWidth: "100%", whiteSpace: "pre-wrap", overflowWrap: "anywhere", fontFamily: "inherit" }}>{presentation.text}</pre>
                      : <span>{presentation.text}</span>}
                  </div>;
                })}
              </div>
              : <p className="muted" role="status">暂无实体资料。</p>}
        </div>
        <p className="muted">创建时间：{item.created_at || "未记录"}</p>
      </SectionCard>
      <DeveloperData value={item} label="实体原始数据" />
    </main>
  );
}
