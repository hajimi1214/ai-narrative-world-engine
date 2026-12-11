"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowRightLeft, CircleCheck, LoaderCircle } from "lucide-react";
import { api, ApiError } from "../../app/lib";
import { ErrorState, SectionCard } from "../ui/primitives";

type BookAutomationSettings = { auto_cross_volume?: boolean };
function readAutoCrossVolume(value: unknown): boolean | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const enabled = (value as BookAutomationSettings).auto_cross_volume;
  return typeof enabled === "boolean" ? enabled : null;
}
function isCurrentBookAutomationRequest(projectId: string, currentProjectId: string, requestId: number, currentRequestId: number) { return projectId === currentProjectId && requestId === currentRequestId; }
function isCurrentBookAutomationSave(projectId: string, currentProjectId: string, projectRequestId: number, currentProjectRequestId: number, saveRequestId: number, currentSaveRequestId: number) {
  return isCurrentBookAutomationRequest(projectId, currentProjectId, projectRequestId, currentProjectRequestId)
    && saveRequestId === currentSaveRequestId;
}

export function AutoCrossVolumeSetting({ projectId }: { projectId: string }) {
  const [enabled, setEnabled] = useState(false);
  const [loadedProjectId, setLoadedProjectId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [retry, setRetry] = useState(0);
  const requestSequence = useRef(0);
  const saveRequestSequence = useRef(0);
  const projectIdRef = useRef(projectId);
  projectIdRef.current = projectId;
  const loaded = loadedProjectId === projectId;

  useEffect(() => {
    const requestId = ++requestSequence.current;
    const controller = new AbortController();
    setEnabled(false);
    setLoadedProjectId(null);
    setBusy(false);
    setError("");
    setMessage("");
    void api(`/projects/${projectId}/book-contract/automation`, { signal: controller.signal })
      .then((value: unknown) => {
        if (controller.signal.aborted || !isCurrentBookAutomationRequest(projectId, projectIdRef.current, requestId, requestSequence.current)) return;
        const enabled = readAutoCrossVolume(value);
        if (enabled === null) {
          setError("无法确认自动跨卷设置，请刷新重试。");
          return;
        }
        setEnabled(enabled);
        setLoadedProjectId(projectId);
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted || !isCurrentBookAutomationRequest(projectId, projectIdRef.current, requestId, requestSequence.current)) return;
        setError(reason instanceof ApiError ? reason.message : "无法读取作品自动化设置");
      });
    return () => { controller.abort(); if (requestSequence.current === requestId) requestSequence.current += 1; };
  }, [projectId, retry]);

  async function update(value: boolean) {
    const requestedProjectId = projectId;
    if (!loaded || projectIdRef.current !== requestedProjectId) return;
    const projectRequestId = requestSequence.current;
    const saveRequestId = ++saveRequestSequence.current;
    const isCurrentSave = () => isCurrentBookAutomationSave(
      requestedProjectId,
      projectIdRef.current,
      projectRequestId,
      requestSequence.current,
      saveRequestId,
      saveRequestSequence.current,
    );
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const result = await api(`/projects/${requestedProjectId}/book-contract/automation`, {
        method: "PATCH",
        body: JSON.stringify({ auto_cross_volume: value }),
      }) as unknown;
      if (isCurrentSave()) {
        const savedEnabled = readAutoCrossVolume(result);
        if (savedEnabled !== value) {
          setError("无法确认保存状态，请刷新核对。");
        } else {
          setEnabled(savedEnabled);
          setMessage(value ? "自动跨卷已开启。当前卷通过检查并保存快照后会继续。" : "自动跨卷已关闭。当前卷完成后会停下来等待作者。" );
        }
      }
    } catch (reason) {
      if (isCurrentSave()) setError(reason instanceof ApiError ? reason.message : "保存作品设置失败");
    } finally {
      if (isCurrentSave()) setBusy(false);
    }
  }

  return <SectionCard title="自动跨卷" aside={loaded && enabled ? <CircleCheck size={16} aria-label="已开启" /> : <ArrowRightLeft size={16} aria-label="按作品设置" />}>
    <div className="form-grid">
      <label className="checkbox-field">
        <input type="checkbox" checked={loaded && enabled} disabled={!loaded || busy || Boolean(error)} onChange={(event) => void update(event.target.checked)} />
        <span role={busy ? "status" : undefined}>{busy ? <><LoaderCircle size={14} />正在保存</> : !loaded ? "正在读取作品自动化设置…" : enabled ? "当前作品已启用自动跨卷" : "当前作品关闭自动跨卷"}</span>
      </label>
      <p className="muted">开启后，只有当前卷所有章节通过审核、卷目标满足并成功保存连续性快照，才会转到下一卷。预算耗尽或下一卷缺少有效规划时会暂停。</p>
    </div>
    {error && <ErrorState message={error} retry={() => setRetry((value) => value + 1)} />}
    {message && <p className="success-state" role="status">{message}</p>}
  </SectionCard>;
}
