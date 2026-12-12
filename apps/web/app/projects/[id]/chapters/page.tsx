"use client";

import { useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { AlertTriangle, ArrowLeft, ArrowRight, CheckCircle2, Copy, Download, FileCheck2, Lock, MapPin, PenLine, RefreshCw, RotateCcw, Save, ShieldCheck, Sparkles, X } from "lucide-react";
import { api, apiUrl, ApiError } from "../../../lib";
import { normalizeManuscriptExportBlockers, type ManuscriptExportBlocker } from "../../../manuscript-export";
import { EmptyState, ErrorState, LoadingState, PageHeader, SectionCard, StatusBadge } from "../../../../components/ui/primitives";
import styles from "./authoring.module.css";
import { compareDraftLines } from "../../../draft-diff";
import { mapFindingSpan } from "../../../finding-span";
import { assessEventEvidence, pendingEventEvidenceRows, requiredEventEvidenceRows } from "../../../event-evidence";
import { qualityFreshnessDetails as describeQualityFreshness } from "../../../quality-freshness";
import { buildChapterVersionHistory } from "../../../chapter-version-history";
import { buildLiteraryQualityReport, literaryQualityReportMarkdown } from "../../../literary-quality-export";
import { qualityProgress } from "../../../../components/dashboard/workflow-progress";
import { requestedChapterNumber } from "../../../chapter-selection";
import { filterChapterList, filterChapterQuality } from "../../../chapter-list-filter";
import { summarizeTimelineErrors } from "../../../timeline-error-summary";
import { continuitySceneHref } from "../../../continuity-scene-links";
import { chapterMarkdownExport } from "../../../chapter-markdown-export";
import { offlineBookMaxBytes, parseOfflineBook } from "../../../offline-book";
import { OfflineProseSearch } from "../../../../components/chapters/offline-prose-search";

type PlanChapter = Record<string, any> & { id: string; number: number; title: string };
type Evaluation = { enabled: boolean; status: string; chapters: Array<Record<string, any> & { number: number; title?: string; chapter?: ({ id?: string; current_writer_draft_id?: string | null; status?: string; word_count?: number; [key: string]: any } | null) }>; summary?: Record<string, any>; continuity?: Record<string, any> };
type ApprovalRequest = { projectId: string; chapterId: string; assessmentId: string; actionId: number };

const display = (value: unknown) => String(value || "未设置");
const list = (value: unknown) => Array.isArray(value) ? value : [];

function lengthProgressPercent(wordCount: number, targetWords: number | null) {
  return targetWords !== null && targetWords > 0 ? Math.min(100, Math.floor(wordCount / targetWords * 100)) : null;
}

function editorLengthProgress(content: string, targetWords: number | null) {
  // Match WriterWordCounter so editing and saving use the same length rule.
  const wordCount = (content.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]|(?:[\uD840-\uD868][\uDC00-\uDFFF]|\uD869[\uDC00-\uDEDF])|[A-Za-z0-9]+/g) || []).length;
  return { wordCount, percent: lengthProgressPercent(wordCount, targetWords) };
}

function isWorkspaceProjectCurrent(loadedProjectId: string | null, currentProjectId: string) {
  return loadedProjectId === currentProjectId;
}

const MAX_CHAPTER_IMPORT_BYTES = 5 * 1024 * 1024;

function decodeChapterTextFile(fileName: string, size: number, buffer: ArrayBuffer) {
  if (!fileName.toLowerCase().endsWith(".txt")) throw new Error("只能导入 .txt 文件。");
  if (!Number.isSafeInteger(size) || size > MAX_CHAPTER_IMPORT_BYTES) throw new Error("TXT 文件不能超过 5 MiB。");
  let content: string;
  try {
    content = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    throw new Error("文件不是有效的 UTF-8 文本，请另存为 UTF-8 TXT 后重试。");
  }
  if (!content.trim()) throw new Error("文件内容为空，未导入。");
  return content;
}

function parseOfflineChapterDraftJsonFile(
  fileName: string,
  size: number,
  buffer: ArrayBuffer,
  chapterNumber: number,
  expectedProjectId?: string,
  expectedPlanChapterId?: string,
) {
  if (!fileName.toLowerCase().endsWith(".json")) throw new Error("只能导入 .json 离线稿备份。");
  if (!Number.isSafeInteger(size) || size < 0 || size > offlineBookMaxBytes || buffer.byteLength > offlineBookMaxBytes) throw new Error("JSON 文件不能超过 16 MiB。");
  let raw: string;
  try {
    raw = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    throw new Error("文件不是有效的 UTF-8 文本，请另存为 UTF-8 JSON 后重试。");
  }

  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("JSON 不是有效的本机章节备份。");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("JSON 不是有效的本机章节备份。");
  const record = value as Record<string, unknown>;
  if (record.schema_version === "offline-book.v1") {
    if (!Number.isInteger(chapterNumber) || chapterNumber < 1 || chapterNumber > 12) throw new Error("当前章节编号无效，未导入整书备份。");
    const chapter = parseOfflineBook(raw).chapters.find((item) => item.number === chapterNumber);
    if (!chapter) throw new Error(`整书备份缺少第 ${chapterNumber} 章，未导入。`);
    if (!chapter.body.trim()) throw new Error(`整书备份第 ${chapterNumber} 章正文为空，未导入。`);
    if (chapterCharacterCount(chapter.body) > 500_000) throw new Error("整书备份所选章节超过 500,000 字符，未导入。");
    return chapter.body;
  }
  if (size > MAX_CHAPTER_IMPORT_BYTES || buffer.byteLength > MAX_CHAPTER_IMPORT_BYTES) throw new Error("JSON 文件不能超过 5 MiB。");
  const hasProjectId = Object.prototype.hasOwnProperty.call(record, "project_id");
  const hasPlanChapterId = Object.prototype.hasOwnProperty.call(record, "plan_chapter_id");
  const ownershipMatches = (!hasProjectId || (
    typeof record.project_id === "string" && Boolean(record.project_id.trim())
    && Boolean(expectedProjectId) && record.project_id === expectedProjectId
  )) && (!hasPlanChapterId || (
    typeof record.plan_chapter_id === "string" && Boolean(record.plan_chapter_id.trim())
    && Boolean(expectedPlanChapterId) && record.plan_chapter_id === expectedPlanChapterId
  ));
  if (record.schema_version !== "offline-chapter-draft.v1"
    || record.chapter_number !== chapterNumber
    || !ownershipMatches
    || typeof record.title !== "string"
    || typeof record.content !== "string"
    || typeof record.saved_at !== "string"
    || !Number.isFinite(Date.parse(record.saved_at))) {
    throw new Error("JSON 备份格式无效或不属于当前章节，未导入。");
  }
  if (!record.content.trim()) throw new Error("JSON 离线稿正文为空，未导入。");
  if (chapterCharacterCount(record.content) > 500_000) throw new Error("JSON 离线稿超过 500,000 字符，未导入。");
  return record.content;
}

function adjacentChapterNumbers(chapters: Array<{ number: number }>, selectedNumber: number | null) {
  const ordered = chapters.map((chapter) => chapter.number).filter(Number.isSafeInteger).sort((a, b) => a - b);
  const index = selectedNumber === null ? -1 : ordered.indexOf(selectedNumber);
  return {
    previous: index > 0 ? ordered[index - 1] : null,
    next: index >= 0 && index < ordered.length - 1 ? ordered[index + 1] : null,
  };
}

function canStartManualChapterEdit(isPlanned: boolean, chapterId: string | null | undefined, currentDraftId: string | null | undefined) {
  return isPlanned && Boolean(chapterId) && currentDraftId === null;
}

function offlineChapterDraftStorageKey(projectId: string, planChapterId: string) {
  return `nwe-offline-chapter-draft:${encodeURIComponent(projectId)}:${encodeURIComponent(planChapterId)}`;
}

function safeOfflineChapterProjectId(projectId: string) {
  return projectId.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "project";
}

function chapterCharacterCount(content: string) {
  return Array.from(content).length;
}

function stableTaskJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableTaskJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableTaskJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function formatTaskItems(value: unknown): string {
  if (!Array.isArray(value) || value.length === 0) return "无";
  return value.map((item) => typeof item === "string" ? item : stableTaskJson(item)).join("；");
}

function formatChapterTaskBrief(chapter: PlanChapter): string {
  return [
    `第 ${chapter.number} 章｜${chapter.title || `第 ${chapter.number} 章`}`,
    `章节目标：${chapter.objective || "未设置"}`,
    `核心冲突：${chapter.conflict || "未设置"}`,
    `起始状态：${stableTaskJson(chapter.start_state || {})}`,
    `结束状态：${stableTaskJson(chapter.end_state || {})}`,
    `必须事件：${formatTaskItems(chapter.must_events)}`,
    `禁止事件：${formatTaskItems(chapter.forbidden_events)}`,
    `禁止揭示：${formatTaskItems(chapter.forbidden_reveals)}`,
    `允许揭示：${formatTaskItems(chapter.allowed_reveals)}`,
    `伏笔创建：${formatTaskItems(chapter.foreshadow_create)}`,
    `伏笔回收：${formatTaskItems(chapter.foreshadow_payoff)}`,
    `目标字数：${Number.isSafeInteger(chapter.target_words) ? chapter.target_words : "未设置"}`,
  ].join("\n");
}

export default function ChaptersPage({ params }: { params: { id: string } }) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const searchKey = searchParams.toString();
  const [evaluation, setEvaluation] = useState<Evaluation | null>(null);
  const [loadedProjectId, setLoadedProjectId] = useState<string | null>(null);
  const [plan, setPlan] = useState<any>(null);
  const [next, setNext] = useState<any>(null);
  const [selectedNumber, setSelectedNumber] = useState<number | null>(null);
  const [chapterFilter, setChapterFilter] = useState("");
  const [chapterQualityFilter, setChapterQualityFilter] = useState<"all" | "not-passed" | "passed">("all");
  const [onlyMissingProse, setOnlyMissingProse] = useState(false);
  const [pendingEventEvidenceOnly, setPendingEventEvidenceOnly] = useState(false);
  const [task, setTask] = useState<any>(null);
  const [draft, setDraft] = useState<any>(null);
  const [drafts, setDrafts] = useState<any[]>([]);
  const [quality, setQuality] = useState<any>(null);
  const [qualityFindings, setQualityFindings] = useState<any[]>([]);
  const [qualityFindingsStatus, setQualityFindingsStatus] = useState<"idle" | "loading" | "failed" | "empty" | "ready">("idle");
  const [qualityFindingSeverity, setQualityFindingSeverity] = useState<"ALL" | "BLOCKING" | "MAJOR" | "MINOR" | "INFO">("ALL");
  const [qualityFindingSearch, setQualityFindingSearch] = useState("");
  const [approvalConfirmation, setApprovalConfirmation] = useState<{ projectId: string; chapterId: string; assessmentId: string } | null>(null);
  const [writerPreview, setWriterPreview] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [copyingTaskBrief, setCopyingTaskBrief] = useState(false);
  const [taskBriefStatus, setTaskBriefStatus] = useState("");
  const [taskBriefError, setTaskBriefError] = useState("");
  const [offlineWriting, setOfflineWriting] = useState(false);
  const [offlineContent, setOfflineContent] = useState("");
  const [offlineSavedContent, setOfflineSavedContent] = useState("");
  const [offlineError, setOfflineError] = useState("");
  const [offlineMessage, setOfflineMessage] = useState("");
  const [importingOfflineWriting, setImportingOfflineWriting] = useState(false);
  const [offlineImportPendingSave, setOfflineImportPendingSave] = useState(false);
  const [offlineDiffOpen, setOfflineDiffOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editContent, setEditContent] = useState("");
  const [importingEdit, setImportingEdit] = useState(false);
  const [offlinePlanDraftAvailable, setOfflinePlanDraftAvailable] = useState(false);
  const [offlinePlanDraftImported, setOfflinePlanDraftImported] = useState(false);
  const [offlinePlanDraftError, setOfflinePlanDraftError] = useState("");
  const [editBase, setEditBase] = useState<{ draftId: string | null; currentId: string | null; key: string } | null>(null);
  const [restoringVersion, setRestoringVersion] = useState(false);
  const [selectedFinding, setSelectedFinding] = useState<any>(null);
  const [compareCurrent, setCompareCurrent] = useState<any>(null);
  const [showDiff, setShowDiff] = useState(false);
  const [volumes, setVolumes] = useState<Array<{ id: string; title: string; volume_number: number }>>([]);
  const [exportVolume, setExportVolume] = useState("");
  const [exportFormat, setExportFormat] = useState("txt");
  const [approvedOnly, setApprovedOnly] = useState(false);
  const [exportBlockers, setExportBlockers] = useState<ManuscriptExportBlocker[] | null>(null);
  const [exportBlockerListLong, setExportBlockerListLong] = useState(false);
  const [deliveryExportError, setDeliveryExportError] = useState("");
  const editImportInput = useRef<HTMLInputElement>(null);
  const offlineImportInput = useRef<HTMLInputElement>(null);
  const chapterLoad = useRef(0);
  const draftLoad = useRef(0);
  const workspaceLoad = useRef(0);
  const actionGeneration = useRef(0);
  const chapterRequest = useRef<AbortController | null>(null);
  const currentChapterId = useRef<string | undefined>(undefined);
  const approvalRequest = useRef<ApprovalRequest | null>(null);
  const offlineImportGeneration = useRef(0);
  const taskBriefCopyRequest = useRef(0);
  const offlineHasUnsavedChanges = offlineWriting && (offlineContent !== offlineSavedContent || offlineImportPendingSave);
  const hasUnsavedChanges = (editing && (editBase?.draftId === null ? Boolean(editContent.trim()) : editContent !== (draft?.content || draft?.prose || ""))) || offlineHasUnsavedChanges;
  const offlinePlanDraftMatchesCurrent = offlinePlanDraftImported && editBase?.draftId !== null
    && editContent === (draft?.content || draft?.prose || "");
  const leaveEditor = () => !importingEdit && (!hasUnsavedChanges || window.confirm("当前修改尚未保存，确定放弃吗？"));
  useEffect(() => {
    const protect = (event: BeforeUnloadEvent) => { if (hasUnsavedChanges) { event.preventDefault(); event.returnValue = ""; } };
    window.addEventListener("beforeunload", protect);
    return () => window.removeEventListener("beforeunload", protect);
  }, [hasUnsavedChanges]);

  useEffect(() => {
    if (!offlineHasUnsavedChanges) return;
    const protectedUrl = window.location.href;
    const protectNavigation = (event: MouseEvent) => {
      if (!(event.target instanceof Element)) return;
      const anchor = event.target.closest("a[href]");
      if (!(anchor instanceof HTMLAnchorElement) || anchor.target || anchor.hasAttribute("download") || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const destination = new URL(anchor.href, window.location.href);
      if (destination.origin === window.location.origin && destination.pathname === window.location.pathname && destination.search === window.location.search) return;
      if (!leaveEditor()) event.preventDefault();
    };
    const protectBack = (event: PopStateEvent) => {
      if (leaveEditor()) return;
      event.stopImmediatePropagation();
      window.history.pushState(window.history.state, "", protectedUrl);
    };
    document.addEventListener("click", protectNavigation, true);
    window.addEventListener("popstate", protectBack, true);
    return () => {
      document.removeEventListener("click", protectNavigation, true);
      window.removeEventListener("popstate", protectBack, true);
    };
  }, [offlineHasUnsavedChanges, importingEdit, hasUnsavedChanges]);

  const load = async (keepSelection = false) => {
    const generation = ++workspaceLoad.current;
    const controller = new AbortController();
    setBusy(true); setError("");
    try {
      const [evaluationValue, nextValue, planValue, volumeValue] = await Promise.all([
        api(`/projects/${params.id}/long-form/evaluation`, { signal: controller.signal }) as Promise<Evaluation>,
        api(`/projects/${params.id}/long-form/next`, { signal: controller.signal }),
        api(`/projects/${params.id}/planning/plan`, { signal: controller.signal }),
        api(`/projects/${params.id}/volumes`, { signal: controller.signal }),
      ]);
      if (generation !== workspaceLoad.current || controller.signal.aborted) return;
      setVolumes(Array.isArray(volumeValue) ? volumeValue : []);
      setEvaluation(evaluationValue); setNext(nextValue); setPlan(planValue?.plan === null ? null : planValue);
      setLoadedProjectId(params.id);
      const fallbackNumber = keepSelection && selectedNumber ? selectedNumber : nextValue?.task?.number || evaluationValue?.chapters?.[0]?.number || null;
      const number = requestedChapterNumber(evaluationValue.chapters, searchParams.get("chapter"), searchParams.get("chapter_number"), fallbackNumber);
      setSelectedNumber(number);
      return evaluationValue;
    } catch (reason) { if (generation === workspaceLoad.current && !controller.signal.aborted) { setEvaluation(null); setPlan(null); setNext(null); setSelectedNumber(null); setLoadedProjectId(params.id); setError(reason instanceof ApiError ? reason.message : "无法读取章节工作台"); } }
    finally { if (generation === workspaceLoad.current) setBusy(false); }
  };

  useEffect(() => { setApprovalConfirmation(null); ++actionGeneration.current; void load(); return () => { workspaceLoad.current += 1; }; }, [params.id]);
  useEffect(() => {
    offlineImportGeneration.current += 1;
    setImportingOfflineWriting(false);
    setOfflineImportPendingSave(false);
    setOfflineDiffOpen(false);
    setOfflineWriting(false); setOfflineContent(""); setOfflineSavedContent(""); setOfflineError(""); setOfflineMessage("");
    return () => { offlineImportGeneration.current += 1; };
  }, [params.id]);
  const projectLoaded = isWorkspaceProjectCurrent(loadedProjectId, params.id);
  const row = useMemo(() => projectLoaded ? evaluation?.chapters?.find((item) => item.number === selectedNumber) || null : null, [evaluation, projectLoaded, selectedNumber]);
  const adjacentChapters = adjacentChapterNumbers(evaluation?.chapters || [], selectedNumber);
  const filteredChapters = useMemo(() => {
    const matchesSearch = filterChapterList(evaluation?.chapters || [], chapterFilter);
    const matchesQuality = filterChapterQuality(matchesSearch, chapterQualityFilter);
    return onlyMissingProse ? matchesQuality.filter((item) => !item.chapter || item.chapter.word_count === 0) : matchesQuality;
  }, [evaluation, chapterFilter, chapterQualityFilter, onlyMissingProse]);
  const chapterListFilterActive = Boolean(chapterFilter.trim() || chapterQualityFilter !== "all" || onlyMissingProse);
  const overallQualityProgress = qualityProgress(evaluation?.chapters);
  const planChapter: PlanChapter | null = useMemo(() => plan?.chapters?.find((item: PlanChapter) => item.number === selectedNumber) || null, [plan, selectedNumber]);
  const taskBriefCopyScope = useRef({ projectId: params.id, planChapterId: planChapter?.id || "" });
  if (taskBriefCopyScope.current.projectId !== params.id || taskBriefCopyScope.current.planChapterId !== (planChapter?.id || "")) {
    taskBriefCopyRequest.current += 1;
    taskBriefCopyScope.current = { projectId: params.id, planChapterId: planChapter?.id || "" };
  }
  useEffect(() => {
    setCopyingTaskBrief(false); setTaskBriefStatus(""); setTaskBriefError("");
    return () => { taskBriefCopyRequest.current += 1; };
  }, [params.id, planChapter?.id]);
  const currentOfflineWritingTarget = useRef({ projectId: params.id, planChapterId: planChapter?.id || "", active: offlineWriting });
  currentOfflineWritingTarget.current = { projectId: params.id, planChapterId: planChapter?.id || "", active: offlineWriting };
  const chapterId = row?.chapter?.id;
  currentChapterId.current = chapterId;
  const isCurrentDraft = Boolean(draft?.id && draft.id === row?.chapter?.current_writer_draft_id);
  const approvalConfirmationIsCurrent = Boolean(
    approvalConfirmation
    && approvalConfirmation.projectId === params.id
    && approvalConfirmation.chapterId === chapterId
    && approvalConfirmation.assessmentId === quality?.current_assessment?.id
    && quality?.effective_status === "PASS"
    && isCurrentDraft,
  );
  const canImportEdit = Boolean(
    editing && !restoringVersion && (
      (isCurrentDraft && editBase?.draftId === draft?.id && editBase?.currentId === row?.chapter?.current_writer_draft_id)
      || (canStartManualChapterEdit(Boolean(planChapter), chapterId, row?.chapter?.current_writer_draft_id)
        && editBase?.draftId === null && editBase?.currentId === null)
    ),
  );
  // Findings are only actionable when the assessment and the loaded draft share
  // both identity and content fingerprint. This closes the small cross-tab race
  // between loading quality and loading the current draft.
  const findingsMatchDraft = Boolean(
    quality?.current_assessment?.writer_draft_id &&
    quality.current_assessment.writer_draft_id === draft?.id &&
    quality.current_assessment.content_fingerprint &&
    quality.current_assessment.content_fingerprint === draft?.content_fingerprint,
  );
  const qualityAssessmentIsStale = quality?.stale === true || quality?.effective_status === "STALE";
  const qualityFindingsCanLocateDraft = findingsMatchDraft && !qualityAssessmentIsStale;
  const visibleQualityFindings = useMemo(() => qualityFindings.filter((finding) => {
    const severity = ["BLOCKING", "MAJOR", "MINOR"].includes(String(finding.severity))
      ? String(finding.severity)
      : "INFO";
    if (qualityFindingSeverity !== "ALL" && severity !== qualityFindingSeverity) return false;
    const query = qualityFindingSearch.trim().toLocaleLowerCase();
    return !query || [finding.message, finding.excerpt, finding.rule_code, finding.category]
      .some((value) => String(value || "").toLocaleLowerCase().includes(query));
  }), [qualityFindings, qualityFindingSeverity, qualityFindingSearch]);
  const qualityFreshness = describeQualityFreshness(quality?.freshness_reasons, quality?.freshness_component_mismatches);
  const eventReviews = list(quality?.current_assessment?.critic_report?.mandatory_event_reviews);
  const eventEvidence = requiredEventEvidenceRows(task, eventReviews);
  const requiredEventCount = eventEvidence.rows.length;
  const visibleEventEvidenceRows = pendingEventEvidenceOnly
    ? pendingEventEvidenceRows(eventEvidence.rows, draft?.content || draft?.prose, findingsMatchDraft)
    : eventEvidence.rows;
  const timelineWarnings = list(evaluation?.continuity?.timeline_warnings);
  const timelineErrors = summarizeTimelineErrors(evaluation?.continuity?.timeline_errors);
  const targetWords = Number.isSafeInteger(task?.target_words) && task.target_words > 0 ? task.target_words : null;
  const editingLength = useMemo(() => editorLengthProgress(editContent, targetWords), [editContent, targetWords]);
  const offlineEditingLength = useMemo(() => editorLengthProgress(offlineContent, targetWords), [offlineContent, targetWords]);
  const savedDraftAvailable = Boolean(draft);
  const savedWordCount = !draft ? (busy ? null : 0) : Number.isSafeInteger(draft.word_count) && draft.word_count >= 0 ? draft.word_count : null;
  const lengthProgress = savedWordCount !== null ? lengthProgressPercent(savedWordCount, targetWords) : null;
  const lengthProgressStatus = savedWordCount === null
    ? !draft && busy ? "正在读取已保存版本" : !draft ? "尚无已保存正文" : "已保存字数不可用"
    : targetWords === null ? "目标字数不可用"
      : savedWordCount > targetWords ? `超出目标 ${savedWordCount - targetWords} 字`
        : savedWordCount === targetWords ? "达到目标"
          : savedDraftAvailable ? `还差 ${targetWords - savedWordCount} 字` : "尚无已保存正文";
  const plannedChapters = Array.isArray(plan?.chapters) ? plan.chapters as PlanChapter[] : [];
  const plannedChapterNumbers = plannedChapters.map((chapter) => chapter.number);
  const evaluatedChapterNumbers = evaluation?.chapters.map((chapter) => chapter.number) || [];
  const allPlannedTargetsValid = plannedChapters.length > 0
    && new Set(plannedChapterNumbers).size === plannedChapterNumbers.length
    && plannedChapters.every((chapter) => Number.isSafeInteger(chapter.target_words) && chapter.target_words > 0)
    && evaluatedChapterNumbers.length === plannedChapterNumbers.length
    && new Set(evaluatedChapterNumbers).size === evaluatedChapterNumbers.length
    && plannedChapterNumbers.every((number) => evaluatedChapterNumbers.includes(number));
  const totalTargetWords = allPlannedTargetsValid
    ? plannedChapters.reduce((total, chapter) => total + chapter.target_words, 0)
    : null;
  const savedCountsValid = allPlannedTargetsValid && evaluation!.chapters.every((chapter) => {
    const wordCount = chapter.chapter?.word_count;
    return !chapter.chapter || (typeof wordCount === "number" && Number.isSafeInteger(wordCount) && wordCount >= 0);
  });
  const totalSavedWords = savedCountsValid
    ? evaluation!.chapters.reduce((total, chapter) => total + (chapter.chapter?.word_count || 0), 0)
    : null;
  const bookLengthProgress = totalTargetWords !== null && totalSavedWords !== null
    ? lengthProgressPercent(totalSavedWords, totalTargetWords)
    : null;
  const bookLengthStatus = totalSavedWords === null || totalTargetWords === null
    ? "全书规划目标或已保存字数不完整，无法计算"
    : totalSavedWords > totalTargetWords ? `超出规划目标 ${ (totalSavedWords - totalTargetWords).toLocaleString("zh-CN")} 字`
      : totalSavedWords === totalTargetWords ? "达到规划总字数"
        : `还差 ${(totalTargetWords - totalSavedWords).toLocaleString("zh-CN")} 字`;

  const loadChapterData = async (selectedRow = row) => {
    const selectedChapterId = selectedRow?.chapter?.id;
    const loadId = ++chapterLoad.current;
    chapterRequest.current?.abort();
    const controller = new AbortController();
    chapterRequest.current = controller;
    ++draftLoad.current;
    setTask(selectedRow ? plan?.chapters?.find((item: PlanChapter) => item.number === selectedRow.number) || null : null);
    setDraft(null); setDrafts([]); setQuality(null); setQualityFindings([]); setQualityFindingsStatus("idle"); setQualityFindingSeverity("ALL"); setQualityFindingSearch(""); setSelectedFinding(null); setWriterPreview(null); setError("");
    if (!selectedChapterId) { setEditing(false); setEditBase(null); setBusy(false); return; }
    setBusy(true); setError("");
    try {
      const [taskValue, drafts, qualityValue] = await Promise.all([
        api(`/projects/${params.id}/chapters/${selectedChapterId}/planning-task`, { signal: controller.signal }),
        api(`/projects/${params.id}/chapters/${selectedChapterId}/writer/drafts`, { signal: controller.signal }),
        api(`/projects/${params.id}/chapters/${selectedChapterId}/quality`, { signal: controller.signal }),
      ]);
      if (loadId !== chapterLoad.current || controller.signal.aborted) return;
      setTask(taskValue?.task || planChapter); setQuality(qualityValue); setDrafts(drafts || []);
      const assessmentId = qualityValue?.current_assessment?.id;
      setQualityFindingsStatus(assessmentId ? "loading" : qualityValue?.current_assessment ? "failed" : "idle");
      const assessmentDetail = assessmentId ? await api(`/projects/${params.id}/chapters/${selectedChapterId}/quality/assessments/${assessmentId}`, { signal: controller.signal }).catch(() => null) : null;
      if (loadId !== chapterLoad.current || controller.signal.aborted) return;
      const findings = assessmentDetail?.findings;
      if (Array.isArray(findings)) {
        setQualityFindings(findings);
        setQualityFindingsStatus(findings.length ? "ready" : "empty");
      } else {
        setQualityFindings([]);
        setQualityFindingsStatus(qualityValue?.current_assessment ? "failed" : "idle");
      }
      const latest = drafts?.find((item: any) => item.id === selectedRow?.chapter?.current_writer_draft_id) || drafts?.find((item: any) => !["FAILED", "REJECTED", "GENERATING", "STALE"].includes(item.status)) || drafts?.[0];
      const fullDraft = latest ? await api(`/projects/${params.id}/writer-drafts/${latest.id}`, { signal: controller.signal }) : null;
      if (loadId !== chapterLoad.current || controller.signal.aborted) return;
      setDraft(fullDraft);
      setWriterPreview(null);
    } catch (reason) { if (loadId === chapterLoad.current && !controller.signal.aborted) setError(reason instanceof ApiError ? reason.message : "无法读取章节状态"); }
    finally { if (loadId === chapterLoad.current) setBusy(false); }
  };
  useEffect(() => { if (!projectLoaded || !evaluation) return; void loadChapterData(); return () => chapterRequest.current?.abort(); }, [selectedNumber, evaluation, projectLoaded]);
  const selectDraft = async (draftId: string) => {
    if (!leaveEditor()) return;
    const loadId = ++draftLoad.current;
    setEditing(false); setBusy(true); setError("");
    setCompareCurrent(null); setShowDiff(false);
    try {
      const value = await api(`/projects/${params.id}/writer-drafts/${draftId}`);
      if (loadId !== draftLoad.current) return;
      setDraft(value);
      const currentId = row?.chapter?.current_writer_draft_id;
      if (currentId && currentId !== draftId) {
        const current = await api(`/projects/${params.id}/writer-drafts/${currentId}`);
        if (loadId === draftLoad.current) setCompareCurrent(current);
      }
    }
    catch (reason) { if (loadId === draftLoad.current) setError(reason instanceof ApiError ? reason.message : "无法读取草稿版本"); }
    finally { if (loadId === draftLoad.current) setBusy(false); }
  };
  const copyChapterTaskBrief = async () => {
    if (!planChapter) return;
    const projectId = params.id;
    const planChapterId = planChapter.id;
    if (taskBriefCopyScope.current.projectId !== projectId || taskBriefCopyScope.current.planChapterId !== planChapterId) return;
    const requestId = ++taskBriefCopyRequest.current;
    const isCurrentRequest = () => taskBriefCopyRequest.current === requestId
      && taskBriefCopyScope.current.projectId === projectId
      && taskBriefCopyScope.current.planChapterId === planChapterId;
    setTaskBriefError(""); setTaskBriefStatus(""); setCopyingTaskBrief(true);
    try {
      if (!navigator.clipboard?.writeText) throw new Error("此浏览器不支持剪贴板复制，请检查页面权限。");
      await navigator.clipboard.writeText(formatChapterTaskBrief(planChapter));
      if (isCurrentRequest()) setTaskBriefStatus("任务提纲已复制，可粘贴到本地写作工具。");
    } catch {
      if (isCurrentRequest()) setTaskBriefError("复制失败，请检查剪贴板权限后重试。");
    } finally { if (isCurrentRequest()) setCopyingTaskBrief(false); }
  };
  const downloadChapterTaskBrief = () => {
    if (!planChapter) return;
    const blob = new Blob([formatChapterTaskBrief(planChapter)], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `chapter-${planChapter.number}-task-brief.txt`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const selectChapter = (number: number, alreadyConfirmed = false, preserveExportBlockers = false) => { if (!alreadyConfirmed && !leaveEditor()) return; ++taskBriefCopyRequest.current; taskBriefCopyScope.current = { projectId: params.id, planChapterId: plan?.chapters?.find((item: PlanChapter) => item.number === number)?.id || "" }; setCopyingTaskBrief(false); setTaskBriefStatus(""); setTaskBriefError(""); ++offlineImportGeneration.current; setApprovalConfirmation(null); setImportingOfflineWriting(false); setOfflineImportPendingSave(false); setOfflineDiffOpen(false); ++draftLoad.current; ++actionGeneration.current; chapterRequest.current?.abort(); setEditing(false); setEditBase(null); setRestoringVersion(false); setOfflineWriting(false); setOfflineContent(""); setOfflineSavedContent(""); setOfflineError(""); setOfflineMessage(""); setCompareCurrent(null); setShowDiff(false); setSelectedFinding(null); setDraft(null); setDrafts([]); setQuality(null); setQualityFindings([]); setQualityFindingSeverity("ALL"); setQualityFindingSearch(""); setWriterPreview(null); setTask(null); if (!preserveExportBlockers) { setExportBlockers(null); setExportBlockerListLong(false); } setSelectedNumber(number); router.replace(`/projects/${params.id}/chapters?chapter_number=${number}`, { scroll: false }); };
  useEffect(() => {
    if (!projectLoaded || !evaluation) return;
    const fallbackNumber = next?.task?.number || evaluation.chapters[0]?.number || null;
    const requestedNumber = requestedChapterNumber(
      evaluation.chapters,
      new URLSearchParams(searchKey).get("chapter"),
      new URLSearchParams(searchKey).get("chapter_number"),
      fallbackNumber,
    );
    if (requestedNumber === null || requestedNumber === selectedNumber) return;
    if (!leaveEditor()) {
      router.replace(selectedNumber
        ? `/projects/${params.id}/chapters?chapter_number=${selectedNumber}`
        : `/projects/${params.id}/chapters`, { scroll: false });
      return;
    }
    selectChapter(requestedNumber, true);
  }, [params.id, searchKey, evaluation, next, selectedNumber, projectLoaded]);

  const run = async (path: string, options: RequestInit = {}, success?: string) => {
    if (!chapterId) return;
    const actionId = ++actionGeneration.current;
    const actionChapterId = chapterId;
    setBusy(true); setError(""); setMessage("");
    try {
      const value = await api(path, options);
      if (actionId !== actionGeneration.current || currentChapterId.current !== actionChapterId) return value;
      if (success) setMessage(success);
      const fresh = await load(true);
      if (actionId !== actionGeneration.current || currentChapterId.current !== actionChapterId) return value;
      await loadChapterData(fresh?.chapters.find((item) => item.chapter?.id === actionChapterId));
      return value;
    } catch (reason) { if (actionId === actionGeneration.current && currentChapterId.current === actionChapterId) setError(reason instanceof ApiError ? reason.message : "操作失败"); }
    finally { if (actionId === actionGeneration.current) setBusy(false); }
  };
  const render = () => run(`/projects/${params.id}/chapters/${chapterId}/writer/render`, { method: "POST", body: JSON.stringify({}) }, "正文草稿已生成，请先运行质量检查。");
  const previewWriter = async () => {
    if (!chapterId) return;
    const actionId = ++actionGeneration.current;
    const previewChapterId = chapterId;
    setBusy(true); setError("");
    try {
      const value = await api(`/projects/${params.id}/chapters/${previewChapterId}/writer/preview`, { method: "POST", body: JSON.stringify({}) });
      if (actionId === actionGeneration.current && currentChapterId.current === previewChapterId) setWriterPreview(value);
    } catch (reason) { if (actionId === actionGeneration.current && currentChapterId.current === previewChapterId) setError(reason instanceof ApiError ? reason.message : "Writer 预览失败"); }
    finally { if (actionId === actionGeneration.current) setBusy(false); }
  };
  const assess = () => run(`/projects/${params.id}/chapters/${chapterId}/quality/assess`, { method: "POST", body: JSON.stringify({}) }, "质量评估完成。");
  const approve = (assessmentId: string) => run(`/projects/${params.id}/chapters/${chapterId}/quality/assessments/${assessmentId}/approve`, { method: "POST" }, "质量已批准，章节进入正式稿状态。");
  const requestApprovalConfirmation = () => {
    const assessmentId = quality?.current_assessment?.id;
    if (busy || !chapterId || quality?.effective_status !== "PASS" || !assessmentId || !isCurrentDraft) return;
    setApprovalConfirmation({ projectId: params.id, chapterId, assessmentId });
  };
  const confirmApproval = () => {
    if (busy || !approvalConfirmation || !approvalConfirmationIsCurrent) return;
    const activeRequest = approvalRequest.current;
    if (activeRequest?.actionId === actionGeneration.current
      && activeRequest.projectId === approvalConfirmation.projectId
      && activeRequest.chapterId === approvalConfirmation.chapterId
      && activeRequest.assessmentId === approvalConfirmation.assessmentId) return;
    const request = { ...approvalConfirmation, actionId: actionGeneration.current + 1 };
    approvalRequest.current = request;
    void approve(request.assessmentId).finally(() => {
      if (approvalRequest.current !== request) return;
      approvalRequest.current = null;
      if (actionGeneration.current === request.actionId
        && params.id === request.projectId
        && currentChapterId.current === request.chapterId) {
        setApprovalConfirmation(null);
      }
    });
  };
  const repair = async () => { const value = quality?.current_assessment?.id && await run(`/projects/${params.id}/chapters/${chapterId}/quality/assessments/${quality.current_assessment.id}/repair`, { method: "POST", body: JSON.stringify({}) }, "修复草稿已生成，请检查后采用。"); if (value?.draft) setDraft(value.draft); };
  const adopt = () => draft?.id && run(`/projects/${params.id}/writer-drafts/${draft.id}/adopt`, { method: "POST", body: JSON.stringify({}) }, "当前草稿已采用。");
  const adoptRepair = () => draft?.id && run(`/projects/${params.id}/chapters/${chapterId}/quality/repairs/${draft.id}/adopt`, { method: "POST" }, "修复稿已采用，请重新运行质量检查。");
  const beginEdit = () => {
    setError(""); setMessage(""); setRestoringVersion(false);
    setOfflinePlanDraftAvailable(false); setOfflinePlanDraftImported(false); setOfflinePlanDraftError("");
    if (isCurrentDraft && planChapter) {
      try {
        const saved = window.localStorage.getItem(offlineChapterDraftStorageKey(params.id, planChapter.id));
        setOfflinePlanDraftAvailable(Boolean(saved?.trim()));
      } catch {
        setOfflinePlanDraftError("无法读取本机离线稿。可先检查此浏览器的本机存储权限，原离线备份不会被改动。");
      }
    }
    setEditContent(draft?.content || draft?.prose || "");
    setEditBase({ draftId: draft.id, currentId: row?.chapter?.current_writer_draft_id || null, key: `author-${crypto.randomUUID()}` }); setEditing(true);
  };
  const beginManualEdit = () => {
    if (!canStartManualChapterEdit(Boolean(planChapter), chapterId, row?.chapter?.current_writer_draft_id)) return;
    setError(""); setMessage(""); setRestoringVersion(false); setSelectedFinding(null); setShowDiff(false); setCompareCurrent(null);
    setOfflinePlanDraftAvailable(false); setOfflinePlanDraftImported(false); setOfflinePlanDraftError("");
    try {
      const saved = planChapter ? window.localStorage.getItem(offlineChapterDraftStorageKey(params.id, planChapter.id)) : null;
      setOfflinePlanDraftAvailable(Boolean(saved?.trim()));
    } catch {
      setOfflinePlanDraftError("无法读取本机离线稿。可先检查此浏览器的本机存储权限，原离线备份不会被改动。");
    }
    setEditContent(""); setEditBase({ draftId: null, currentId: null, key: `author-${crypto.randomUUID()}` }); setEditing(true);
  };
  const importOfflinePlanDraft = () => {
    if (!offlinePlanDraftAvailable || !planChapter || !canImportEdit || busy || importingEdit) return;
    if (hasUnsavedChanges && editContent.trim() && !window.confirm("编辑框已有未保存修改。导入本机离线稿会替换当前编辑内容，是否继续？")) return;
    try {
      const saved = window.localStorage.getItem(offlineChapterDraftStorageKey(params.id, planChapter.id));
      if (!saved?.trim()) {
        setOfflinePlanDraftAvailable(false);
        setOfflinePlanDraftError("没有找到可导入的本机离线稿；离线备份未被修改。");
        return;
      }
      setEditContent(saved);
      setOfflinePlanDraftAvailable(false);
      setOfflinePlanDraftImported(true);
      setOfflinePlanDraftError("");
      setMessage("");
    } catch {
      setOfflinePlanDraftError("读取本机离线稿失败；当前编辑内容和本机备份均未更改。");
    }
  };
  const beginOfflineWriting = () => {
    if (!planChapter || chapterId || !leaveEditor()) return;
    ++offlineImportGeneration.current;
    setImportingOfflineWriting(false);
    setOfflineDiffOpen(false);
    const key = offlineChapterDraftStorageKey(params.id, planChapter.id);
    setOfflineImportPendingSave(false);
    setOfflineWriting(true); setOfflineContent(""); setOfflineSavedContent(""); setOfflineError(""); setOfflineMessage("");
    try {
      const saved = window.localStorage.getItem(key) ?? "";
      setOfflineContent(saved); setOfflineSavedContent(saved);
    } catch {
      setOfflineError("无法读取本机草稿；当前编辑内容仍可继续使用，但请先下载 TXT 留存。");
    }
  };
  const importOfflineWriting = async (event: ChangeEvent<HTMLInputElement>) => {
    const input = event.currentTarget;
    const file = input.files?.[0];
    input.value = "";
    if (!file || !planChapter || chapterId || !offlineWriting || importingOfflineWriting) return;

    const projectId = params.id;
    const planChapterId = planChapter.id;
    const loadId = chapterLoad.current;
    const importId = ++offlineImportGeneration.current;
    const isCurrentImport = () => (
      importId === offlineImportGeneration.current
      && chapterLoad.current === loadId
      && currentOfflineWritingTarget.current.projectId === projectId
      && currentOfflineWritingTarget.current.planChapterId === planChapterId
      && currentOfflineWritingTarget.current.active
    );
    setImportingOfflineWriting(true); setOfflineError(""); setOfflineMessage("");
    try {
      const buffer = await file.arrayBuffer();
      const content = file.name.toLowerCase().endsWith(".json")
        ? parseOfflineChapterDraftJsonFile(file.name, file.size, buffer, planChapter.number, projectId, planChapterId)
        : decodeChapterTextFile(file.name, file.size, buffer);
      if (chapterCharacterCount(content) > 500_000) throw new Error("本机离线稿超过 500,000 字符，未导入。");
      if (!isCurrentImport()) return;
      if (offlineContent.trim() && !window.confirm("本机离线稿已有内容。导入文件会替换当前编辑框；取消不会改变编辑内容或本机保存稿。是否继续？")) return;
      if (!isCurrentImport()) return;
      setOfflineContent(content);
      setOfflineImportPendingSave(true);
      setOfflineError("");
      setOfflineMessage(`${file.name.toLowerCase().endsWith(".json") ? "JSON 备份" : "TXT"} 已载入；当前内容尚未保存到本机。核对后点击“保存到本机”保存。`);
    } catch (reason) {
      if (isCurrentImport()) setOfflineError(reason instanceof Error ? reason.message : "无法读取 TXT 文件；当前编辑内容和本机保存稿均未更改。");
    } finally {
      if (importId === offlineImportGeneration.current) setImportingOfflineWriting(false);
    }
  };
  const saveOfflineWriting = () => {
    if (!planChapter || chapterId || !offlineWriting || importingOfflineWriting) return;
    if (chapterCharacterCount(offlineContent) > 500_000) {
      setOfflineError("本机草稿超过 500,000 字，未保存。请先下载或拆分文本后重试。"); setOfflineMessage(""); return;
    }
    try {
      window.localStorage.setItem(offlineChapterDraftStorageKey(params.id, planChapter.id), offlineContent);
      setOfflineSavedContent(offlineContent); setOfflineImportPendingSave(false); setOfflineDiffOpen(false); setOfflineError(""); setOfflineMessage("已保存到本机浏览器；不会上传到项目服务器。");
    } catch {
      setOfflineError("本机存储不可用或空间不足；编辑内容仍保留在当前页面，请立即下载 TXT 留存。"); setOfflineMessage("");
    }
  };
  const downloadOfflineWriting = () => {
    if (!planChapter || !offlineWriting || importingOfflineWriting) return;
    const url = URL.createObjectURL(new Blob([offlineContent], { type: "text/plain;charset=utf-8" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${safeOfflineChapterProjectId(params.id)}-第${planChapter.number}章-本机离线稿.txt`;
    document.body.appendChild(anchor); anchor.click(); anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const downloadOfflineWritingMarkdown = () => {
    if (!planChapter || !offlineWriting || importingOfflineWriting) return;
    const title = planChapter.title || `第 ${planChapter.number} 章`;
    const url = URL.createObjectURL(new Blob([chapterMarkdownExport(title, offlineContent)], { type: "text/markdown;charset=utf-8" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${safeOfflineChapterProjectId(params.id)}-第${planChapter.number}章-本机离线稿.md`;
    document.body.appendChild(anchor); anchor.click(); anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const downloadOfflineWritingJson = () => {
    if (!planChapter || !offlineWriting || importingOfflineWriting) return;
    if (chapterCharacterCount(offlineContent) > 500_000) {
      setOfflineError("本机离线稿超过 500,000 字符，不能导出可恢复的 JSON 备份。请先下载 TXT 或拆分文本。"); setOfflineMessage(""); return;
    }
    const backup = {
      schema_version: "offline-chapter-draft.v1",
      project_id: params.id,
      plan_chapter_id: planChapter.id,
      chapter_number: planChapter.number,
      title: planChapter.title || `第 ${planChapter.number} 章`,
      content: offlineContent,
      saved_at: new Date().toISOString(),
    };
    const url = URL.createObjectURL(new Blob([JSON.stringify(backup, null, 2)], { type: "application/json;charset=utf-8" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${safeOfflineChapterProjectId(params.id)}-第${planChapter.number}章-本机离线稿.json`;
    document.body.appendChild(anchor); anchor.click(); anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    setOfflineError(""); setOfflineMessage("JSON 备份已下载，包含当前编辑框内容（可能尚未保存到本机）。");
  };
  const closeOfflineWriting = () => {
    if (importingOfflineWriting || !leaveEditor()) return;
    ++offlineImportGeneration.current;
    setOfflineImportPendingSave(false); setOfflineDiffOpen(false);
    setOfflineWriting(false); setOfflineContent(""); setOfflineSavedContent(""); setOfflineError(""); setOfflineMessage("");
  };
  const restoreVersion = () => {
    if (!draft?.id || !row?.chapter?.current_writer_draft_id || draft.id === row.chapter.current_writer_draft_id || !leaveEditor()) return;
    setError(""); setMessage(""); setShowDiff(false); setRestoringVersion(true);
    setEditContent(draft.content || draft.prose || "");
    setEditBase({ draftId: draft.id, currentId: row.chapter.current_writer_draft_id, key: `restore-${crypto.randomUUID()}` });
    setEditing(true);
  };
  const locateFinding = (finding: any) => {
    if (!draft?.content || !isCurrentDraft || !qualityFindingsCanLocateDraft) return;
    const span = mapFindingSpan(draft.content, finding.start_offset, finding.end_offset, finding.excerpt);
    if (!span) return;
    if (!leaveEditor()) return;
    setEditing(true); setRestoringVersion(false); setSelectedFinding({ id: finding.id, excerpt: finding.excerpt, ...span });
    setEditContent(draft.content);
    setEditBase({ draftId: draft.id, currentId: row?.chapter?.current_writer_draft_id || null, key: `author-finding-${crypto.randomUUID()}` });
    window.setTimeout(() => {
      const textarea = document.getElementById("chapter-prose") as HTMLTextAreaElement | null;
      if (!textarea) return;
      const lineNumber = draft.content.slice(0, span.start).split("\n").length - 1;
      const lineHeight = Number.parseFloat(window.getComputedStyle(textarea).lineHeight) || 30;
      textarea.focus(); textarea.scrollTop = Math.max(0, lineNumber * lineHeight - textarea.clientHeight / 2); textarea.setSelectionRange(span.start, span.end);
      textarea.scrollIntoView({ behavior: "smooth", block: "center" });
    }, 0);
  };
  const saveEdit = async () => {
    if (!editBase || !editContent.trim()) { setError("正文不能为空。"); return; }
    const restored = restoringVersion;
    const value = await run(`/projects/${params.id}/chapters/${chapterId}/writer/edit`, { method: "POST", body: JSON.stringify({ content: editContent, base_draft_id: editBase.draftId, expected_current_draft_id: editBase.currentId, client_request_id: editBase.key }) }, restored ? "历史内容已恢复为一个新的工作稿版本；原版本保留，请重新审核。" : "修改已保存为新的工作稿，旧版本已保留。请重新检查并批准质量。");
    if (value) { setDraft(value); setEditing(false); setEditBase(null); setRestoringVersion(false); setCompareCurrent(null); setSelectedFinding(null); }
  };
  const downloadEdit = () => {
    if (!row) return;
    const url = URL.createObjectURL(new Blob([editContent], { type: "text/plain;charset=utf-8" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${safeOfflineChapterProjectId(params.id)}-第${row.number}章-编辑稿.txt`;
    document.body.appendChild(anchor); anchor.click(); anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const downloadEditMarkdown = () => {
    if (!row) return;
    const title = row.title || `第 ${row.number} 章`;
    const url = URL.createObjectURL(new Blob([chapterMarkdownExport(title, editContent)], { type: "text/markdown;charset=utf-8" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${safeOfflineChapterProjectId(params.id)}-第${row.number}章-编辑稿.md`;
    document.body.appendChild(anchor); anchor.click(); anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const downloadEditJson = () => {
    if (!row || importingEdit) return;
    if (chapterCharacterCount(editContent) > 500_000) {
      setError("当前编辑稿超过 500,000 字符，不能导出可恢复的 JSON 备份；仍可下载 TXT。");
      setMessage("");
      return;
    }
    const backup = {
      schema_version: "offline-chapter-draft.v1",
      project_id: params.id,
      ...(planChapter?.id ? { plan_chapter_id: planChapter.id } : {}),
      chapter_number: row.number,
      title: row.title || `第 ${row.number} 章`,
      content: editContent,
      saved_at: new Date().toISOString(),
    };
    const url = URL.createObjectURL(new Blob([JSON.stringify(backup, null, 2)], { type: "application/json;charset=utf-8" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${safeOfflineChapterProjectId(params.id)}-第${row.number}章-编辑稿.json`;
    document.body.appendChild(anchor); anchor.click(); anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    setError("");
    setMessage("JSON 备份已下载，包含当前编辑框内容（可能尚未保存到服务器）。");
  };
  const downloadDraftComparison = () => {
    if (!row || !draft || !compareCurrent) return;
    const markers = { same: "  ", removed: "- ", added: "+ " };
    const diff = compareDraftLines(draft.content || "", compareCurrent.content || "")
      .flatMap((change) => change.text.split("\n").map((line) => `${markers[change.kind]}${line}`))
      .join("\n");
    const content = `第 ${row.number} 章版本对比\n历史版本：v${draft.version}\n当前工作稿：v${compareCurrent.version}\n\n${diff}`;
    const url = URL.createObjectURL(new Blob([content], { type: "text/plain;charset=utf-8" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${safeOfflineChapterProjectId(params.id)}-第${row.number}章-版本对比.txt`;
    document.body.appendChild(anchor); anchor.click(); anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const importEdit = async (event: ChangeEvent<HTMLInputElement>) => {
    const input = event.currentTarget;
    const file = input.files?.[0];
    input.value = "";
    if (!file || !canImportEdit || !editBase || !chapterId || !row) return;
    const isJsonBackup = file.name.toLowerCase().endsWith(".json");
    if (!isJsonBackup && !file.name.toLowerCase().endsWith(".txt")) { setError("只能导入 .txt、同章节或整书 .json 备份。"); return; }
    const maxImportBytes = isJsonBackup ? offlineBookMaxBytes : MAX_CHAPTER_IMPORT_BYTES;
    if (!Number.isSafeInteger(file.size) || file.size < 0 || file.size > maxImportBytes) { setError(`${isJsonBackup ? "JSON 文件不能超过 16 MiB" : "TXT 文件不能超过 5 MiB"}。`); return; }

    const importChapterId = chapterId;
    const importChapterNumber = row.number;
    const importProjectId = params.id;
    const importPlanChapterId = planChapter?.id;
    const importDraftId = editBase.draftId;
    const importLoadId = chapterLoad.current;
    setError(""); setMessage(""); setImportingEdit(true);
    try {
      const buffer = await file.arrayBuffer();
      const content = isJsonBackup
        ? parseOfflineChapterDraftJsonFile(file.name, file.size, buffer, importChapterNumber, importProjectId, importPlanChapterId)
        : decodeChapterTextFile(file.name, file.size, buffer);
      if (
        currentChapterId.current !== importChapterId
        || chapterLoad.current !== importLoadId
        || !editing || restoringVersion || editBase.draftId !== importDraftId
      ) return;
      if (hasUnsavedChanges && !window.confirm("当前编辑已有未保存修改，导入文件会替换编辑框内容。是否继续？")) return;
      if (
        currentChapterId.current !== importChapterId
        || chapterLoad.current !== importLoadId
        || !editing || restoringVersion || editBase.draftId !== importDraftId
      ) return;
      setEditContent(content);
      setSelectedFinding(null);
      setMessage(`${isJsonBackup ? "本机 JSON 备份" : "本地 TXT"} 已载入第 ${importChapterNumber} 章编辑框；内容尚未保存，点击“保存工作稿”才会创建新版本。`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "无法读取 TXT 文件，原有编辑内容保持不变。");
    } finally {
      setImportingEdit(false);
    }
  };
  const downloadManuscript = async () => {
    setBusy(true); setError(""); setMessage(""); setExportBlockers(null); setExportBlockerListLong(false);
    try {
      const query = new URLSearchParams({ format: exportFormat, approved_only: String(approvedOnly) });
      if (exportVolume) query.set("volume_id", exportVolume);
      const response = await fetch(`${apiUrl}/projects/${params.id}/manuscript?${query}`);
      if (!response.ok) { const detail = await response.json().catch(() => null); throw new Error(detail?.detail?.message || "无法导出正文，请确认所选范围已有保存的正文。"); }
      const url = URL.createObjectURL(await response.blob());
      const anchor = document.createElement("a"); anchor.href = url; anchor.download = `小说-${safeOfflineChapterProjectId(params.id)}-${exportVolume ? "单卷" : "全书"}-${approvedOnly ? "批准稿" : "工作稿"}.${exportFormat}`; document.body.appendChild(anchor); anchor.click(); anchor.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
      setMessage("成稿已下载。导出包含已保存正文，未保存的修改不会进入文件。");
    } catch (reason) { setError(reason instanceof Error ? reason.message : "导出失败"); }
    finally { setBusy(false); }
  };
  const downloadCompleteManuscript = async () => {
    setBusy(true); setError(""); setMessage(""); setExportBlockers(null); setExportBlockerListLong(false);
    try {
      const query = new URLSearchParams({ format: exportFormat, complete: "true" });
      const response = await fetch(`${apiUrl}/projects/${params.id}/manuscript?${query}`);
      if (!response.ok) {
        const result = await response.json().catch(() => null);
        const detail = result?.detail;
        const blockers = normalizeManuscriptExportBlockers(response.status, detail);
        if (blockers !== null) {
          setExportBlockers(blockers);
          setExportBlockerListLong(Array.isArray(detail?.chapters) && detail.chapters.length > 100);
          return;
        }
        throw new Error("无法导出全书稿件 ZIP。请稍后重试或检查全书状态。");
      }
      const url = URL.createObjectURL(await response.blob());
      const anchor = document.createElement("a"); anchor.href = url; anchor.download = `小说-${safeOfflineChapterProjectId(params.id)}-全书稿件.${exportFormat}.zip`; document.body.appendChild(anchor); anchor.click(); anchor.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
      setMessage("全书稿件 ZIP 已下载；仅包含通过全书导出门禁的当前章节正文，不会标记小说完成。");
    } catch { setError("全书稿件 ZIP 导出失败。请检查服务连接后重试。"); }
    finally { setBusy(false); }
  };
  const downloadDeliveryPackage = async () => {
    setDeliveryExportError("");
    setBusy(true); setError(""); setMessage(""); setExportBlockers(null); setExportBlockerListLong(false);
    try {
      const response = await fetch(`${apiUrl}/projects/${params.id}/manuscript/delivery-package?format=${exportFormat}`);
      if (!response.ok) {
        const result = await response.json().catch(() => null);
        const detail = result?.detail;
        const blockers = normalizeManuscriptExportBlockers(response.status, detail);
        if (blockers !== null) {
          setDeliveryExportError("");
          setExportBlockers(blockers);
          setExportBlockerListLong(Array.isArray(detail?.chapters) && detail.chapters.length > 100);
          return;
        }
        setDeliveryExportError(typeof detail?.message === "string" && detail.message.trim() ? detail.message : "无法导出阶段七完整交付包。请稍后重试或检查全书状态。");
        return;
      }
      const url = URL.createObjectURL(await response.blob());
      const anchor = document.createElement("a"); anchor.href = url; anchor.download = `小说-${safeOfflineChapterProjectId(params.id)}-阶段七完整交付包.zip`; document.body.appendChild(anchor); anchor.click(); anchor.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
      setMessage("阶段七完整交付包已下载；正文须通过全书当前审校门槛，附加报告状态以 manifest 为准，AI 评分不代表人工读者评价。");
    } catch { setDeliveryExportError("阶段七完整交付包导出失败。请检查服务连接后重试。"); }
    finally { setBusy(false); }
  };
  const downloadVersionHistory = async () => {
    setBusy(true); setError(""); setMessage("");
    try {
      const chapters = evaluation?.chapters || [];
      const formalChapters = chapters.filter((item) => item.chapter?.id);
      const draftsByChapter = new Map<number, Record<string, unknown>[]>();
      for (let offset = 0; offset < formalChapters.length; offset += 8) {
        const results = await Promise.all(formalChapters.slice(offset, offset + 8).map(async (item) => {
          const drafts = await api(`/projects/${params.id}/chapters/${item.chapter!.id!}/writer/drafts`);
          if (!Array.isArray(drafts)) throw new Error("Invalid draft history response");
          return [item.number, drafts] as const;
        }));
        for (const [number, drafts] of results) draftsByChapter.set(number, drafts);
      }
      const history = buildChapterVersionHistory(params.id, chapters, draftsByChapter);
      const blob = new Blob([JSON.stringify(history, null, 2)], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `chapter-version-history-${safeOfflineChapterProjectId(params.id)}-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(anchor); anchor.click(); anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setMessage("全书草稿版本记录已下载；文件仅包含版本元数据，不包含正文或提示词。");
    } catch {
      setError("无法导出全书草稿版本记录。请检查服务连接后重试；未生成下载文件。");
    } finally { setBusy(false); }
  };
  const downloadLiteraryQualityReport = async (format: "json" | "md" = "json") => {
    setBusy(true); setError(""); setMessage("");
    try {
      const chapters = evaluation?.chapters || [];
      const formalChapters = chapters.filter((item) => item.chapter?.id);
      const qualityByChapter = new Map<number, Record<string, any>>();
      for (let offset = 0; offset < formalChapters.length; offset += 8) {
        const results = await Promise.all(formalChapters.slice(offset, offset + 8).map(async (item) => {
          const quality = await api(`/projects/${params.id}/chapters/${item.chapter!.id!}/quality`);
          if (!quality || typeof quality !== "object" || Array.isArray(quality)) throw new Error("Invalid quality response");
          const currentAssessment = quality.current_assessment;
          if (!currentAssessment) return [item.number, { ...quality, assessment_findings_status: "NO_ASSESSMENT" }] as const;
          if (typeof currentAssessment.id !== "string" || !currentAssessment.id) throw new Error("Invalid current assessment");
          const detail = await api(`/projects/${params.id}/chapters/${item.chapter!.id!}/quality/assessments/${currentAssessment.id}`);
          if (
            !detail || typeof detail !== "object" || Array.isArray(detail)
            || detail.id !== currentAssessment.id
            || detail.project_id !== params.id
            || detail.chapter_id !== item.chapter!.id
            || !Object.prototype.hasOwnProperty.call(detail, "writer_draft_id")
            || (currentAssessment.writer_draft_id != null && detail.writer_draft_id !== currentAssessment.writer_draft_id)
            || !Array.isArray(detail.findings)
          ) throw new Error("Invalid assessment findings response");
          return [item.number, {
            ...quality,
            current_assessment: { ...currentAssessment, writer_draft_id: detail.writer_draft_id },
            assessment_findings_status: detail.findings.length ? "AVAILABLE" : "EMPTY",
            assessment_findings: detail.findings,
          }] as const;
        }));
        for (const [number, quality] of results) qualityByChapter.set(number, quality);
      }
      const report = buildLiteraryQualityReport(params.id, evaluation!, qualityByChapter);
      const markdown = format === "md";
      const blob = new Blob([
        markdown ? literaryQualityReportMarkdown(report) : JSON.stringify(report, null, 2),
      ], { type: markdown ? "text/markdown;charset=utf-8" : "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `literary-quality-evidence-${safeOfflineChapterProjectId(params.id)}-${new Date().toISOString().slice(0, 10)}.${format}`;
      document.body.appendChild(anchor); anchor.click(); anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setMessage(markdown
        ? "整书文学审校 Markdown 已下载；逐条意见和字符范围已包含，原文摘录未导出。内容来自 AI Critic 与确定性检查，不代表真实读者评分。"
        : "整书文学审校证据已下载；逐条意见和字符范围已包含，原文摘录未导出。内容来自 AI Critic 与确定性检查，不代表真实读者评分。");
    } catch {
      setError("无法导出整书文学审校证据。请检查服务连接后重试；未生成下载文件。");
    } finally { setBusy(false); }
  };
  if (!projectLoaded || (!evaluation && !error)) return <LoadingState />;
  if (error && !evaluation) return <ErrorState message={error} retry={() => void load()} />;
  if (!evaluation?.enabled) return <main className="stack"><PageHeader title="章节工作台" description="从整本规划开始，逐章完成任务、生成正文并通过质量门禁。" /><SectionCard><EmptyState title="还没有审批规划" description="先填写灵感、故事种子和文风边界，生成并审批整本规划。" action={<Link className="button" href={`/projects/${params.id}/planning`}>进入整本规划 <ArrowRight size={15} /></Link>} /></SectionCard></main>;

  const summary = evaluation.summary || {};
  const taskSummary = task || planChapter;
  return <main className="stack chapter-workspace">
    <PageHeader title="章节工作台" description="逐章生成与改稿，保存工作稿后重新审核，质量批准后进入正式稿。" action={<button className="secondary" onClick={() => { if (leaveEditor()) { setEditing(false); void load(true); } }} disabled={busy}><RefreshCw size={15} />刷新状态</button>} />
    <div className={styles.toolbar} aria-label="成稿导出"><label>导出范围<select aria-label="导出范围" value={exportVolume} onChange={(event) => setExportVolume(event.target.value)}><option value="">整本小说</option>{volumes.map((volume) => <option key={volume.id} value={volume.id}>{volume.title || `第 ${volume.volume_number} 卷`}</option>)}</select></label><label>格式<select aria-label="导出格式" value={exportFormat} onChange={(event) => setExportFormat(event.target.value)}><option value="txt">TXT 文本</option><option value="md">Markdown</option></select></label><label><input type="checkbox" checked={approvedOnly} onChange={(event) => setApprovedOnly(event.target.checked)} />仅已批准稿</label><button className="secondary" onClick={() => void downloadManuscript()} disabled={busy}><Download size={15} />下载成稿</button><button className="secondary" onClick={() => void downloadCompleteManuscript()} disabled={busy}><Download size={15} />下载全书稿件 ZIP</button><button className="secondary" onClick={() => void downloadDeliveryPackage()} disabled={busy}><Download size={15} />下载阶段七完整交付包</button><button className="secondary" onClick={() => void downloadVersionHistory()} disabled={busy}><Download size={15} />下载版本记录 JSON</button><button className="secondary" onClick={() => void downloadLiteraryQualityReport()} disabled={busy}><Download size={15} />下载文学审校报告 JSON</button><button className="secondary" onClick={() => void downloadLiteraryQualityReport("md")} disabled={busy}><Download size={15} />下载文学审校报告 Markdown</button><span role="note">阶段七完整交付包始终同时包含 Markdown 和 TXT，格式选择不会改变 ZIP 内容；普通整书计划按当前获批范围，作者引导按已确认完结范围；每章都须有当前正文和新鲜通过的质量审校。此下载不会标记小说完成。</span></div>
    {error && <ErrorState message={error} retry={() => { setError(""); void load(true); }} />}{message && <div className="success-state"><CheckCircle2 size={16} />{message}</div>}
    {deliveryExportError && <div className="error-state" role="alert"><span>{deliveryExportError}</span><button type="button" className="button secondary" onClick={() => void downloadDeliveryPackage()} disabled={busy}>重试下载</button></div>}
    {exportBlockers && <SectionCard title="全书 ZIP 暂未就绪" description="列表来自上一次全书导出检查；处理下列章节后，再试一次导出。章节修改后这份列表可能已过时。">
      {exportBlockers.length ? <div className="stack" aria-label="阻止全书导出的章节">
        {exportBlockers.map((blocker) => {
          const chapterExists = evaluation?.chapters.some((chapter) => chapter.number === blocker.chapterNumber) || false;
          return <div className="row" key={blocker.chapterNumber}>
            <span><strong>第 {blocker.chapterNumber} 章</strong>：{blocker.reasons.join("、")}</span>
            {chapterExists ? <button className="secondary" onClick={() => selectChapter(blocker.chapterNumber, false, true)} disabled={busy}>打开本章</button> : blocker.planningIssue ? <Link className="button secondary" href={`/projects/${params.id}/planning`}>检查整本规划</Link> : <span className="muted">该章节不在当前计划列表中</span>}
          </div>;
        })}
        {exportBlockerListLong && <p className="muted">阻断信息较多，部分章节可能未列出。</p>}
      </div> : <p className="muted">服务端未返回具体章节。请检查书籍完结合同或已审批的全书规划。</p>}
    </SectionCard>}
    <section className="chapter-progress"><div><small>已开始 / 计划</small><strong>{summary.started || 0} / {summary.planned || 0}</strong></div><div><small>质量通过率</small><strong>{overallQualityProgress.label}</strong></div><div><small>任务进度</small><strong>{Math.round((summary.task_progress || 0) * 100)}%</strong></div><div><small>当前状态</small><StatusBadge value={evaluation.status === "HEALTHY" ? "正常" : "需要处理"} /></div><div className="chapter-next"><small>下一章</small><strong>{next?.status === "PLAN_COMPLETE" ? "规划已完成" : next?.task?.number ? `第 ${next.task.number} 章` : "先审批规划"}</strong>{next?.task?.number ? <button type="button" className="secondary" onClick={() => selectChapter(next.task.number)} disabled={busy}>打开第 {next.task.number} 章</button> : null}{next?.blocked_reasons?.length ? <span><AlertTriangle size={13} />{next.blocked_reasons.join("、")}</span> : null}</div><div className={styles.bookLengthProgress}><small>全书已保存字数 / 规划目标</small><strong>{totalSavedWords === null || totalTargetWords === null ? "不可用" : `${totalSavedWords.toLocaleString("zh-CN")} / ${totalTargetWords.toLocaleString("zh-CN")} 字`}</strong>{bookLengthProgress !== null && <div className={styles.bookLengthTrack} role="progressbar" aria-label="全书已保存字数进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={bookLengthProgress}><span className={styles.bookLengthFill} style={{ width: `${bookLengthProgress}%` }} /></div>}<small className={styles.bookLengthStatus}>{bookLengthStatus}</small></div></section>
    <div className="chapter-grid"><section className="chapter-list-panel"><div className="section-heading"><h2>章节任务</h2><span className="muted" role={chapterListFilterActive ? "status" : undefined}>{chapterListFilterActive ? `${filteredChapters.length} / ${evaluation.chapters.length} 章` : `${evaluation.chapters.length} 章`}</span></div><div className={styles.chapterListFilter}><label htmlFor="chapter-list-search">搜索章节号、标题或状态</label><input id="chapter-list-search" className="search-input" type="search" value={chapterFilter} onChange={(event) => setChapterFilter(event.target.value)} placeholder="例如：12、风暴或 BLOCKED" /><label htmlFor="chapter-quality-filter">质量状态</label><select id="chapter-quality-filter" value={chapterQualityFilter} onChange={(event) => setChapterQualityFilter(event.target.value as "all" | "not-passed" | "passed")}><option value="all">全部</option><option value="not-passed">尚未通过</option><option value="passed">已通过</option></select><label htmlFor="chapter-missing-prose" style={{ display: "flex", alignItems: "center", gap: 8, minHeight: 44 }}><input id="chapter-missing-prose" type="checkbox" checked={onlyMissingProse} onChange={(event) => setOnlyMissingProse(event.target.checked)} style={{ width: 16, height: 16, maxWidth: 16, margin: 0, flexShrink: 0 }} />仅显示尚无正文</label>{selectedNumber !== null && chapterListFilterActive && !filteredChapters.some((item) => item.number === selectedNumber) && <small role="status">当前查看第 {selectedNumber} 章，不在筛选结果中。</small>}</div>{filteredChapters.length ? filteredChapters.map((item) => {
      const planned = plan?.chapters?.find((chapter: PlanChapter) => chapter.number === item.number);
      const targetValue = planned?.target_words;
      const target = typeof targetValue === "number" && Number.isSafeInteger(targetValue) && targetValue > 0 ? targetValue : null;
      const chapterWordCount = item.chapter?.word_count;
      const saved = typeof chapterWordCount === "number" && Number.isSafeInteger(chapterWordCount) && chapterWordCount >= 0 ? chapterWordCount : null;
      const hasChapter = Boolean(item.chapter);
      return <button type="button" key={item.number} className={`chapter-row ${item.number === selectedNumber ? "active" : ""}`} onClick={() => selectChapter(item.number)}><span>{String(item.number).padStart(2, "0")}</span><div><strong>{item.title || `第 ${item.number} 章`}</strong><small>{item.task_locked ? "任务已锁定" : "任务待锁定"} · {item.quality_status || "未开始"}</small>{target !== null && <small className={styles.chapterLength}>{hasChapter ? `已保存 ${saved === null ? "—" : saved.toLocaleString("zh-CN")} / ${target.toLocaleString("zh-CN")} 字` : `目标 ${target.toLocaleString("zh-CN")} 字`}</small>}</div><StatusBadge value={item.quality_status || (item.chapter ? item.chapter.status : "未开始")} /></button>;
    }) : chapterListFilterActive ? <div className="compact-empty"><strong>{onlyMissingProse && !chapterFilter.trim() && chapterQualityFilter === "all" ? "没有尚无正文的章节。" : "没有符合筛选条件的章节。"}</strong><button type="button" className="secondary" onClick={() => { setChapterFilter(""); setChapterQualityFilter("all"); setOnlyMissingProse(false); }}>清除筛选</button></div> : <p className="muted">暂无章节任务。</p>}</section>
          <section className="chapter-editor-panel">{!row ? <div className="chapter-placeholder"><PenLine size={30} /><strong>选择一个章节</strong><p>从左侧选择任务单，查看本章目标和正文状态。</p></div> : <><div className="chapter-editor-header"><div><p className="eyebrow">CHAPTER {String(row.number).padStart(2, "0")}</p><h2>{row.title || `第 ${row.number} 章`}</h2><p>{row.chapter ? `工作流记录：${display(row.chapter.status)} · ${row.chapter.word_count || 0} 字` : "尚未形成正式章节正文"}</p><nav aria-label="章节导航" style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 12 }}><button type="button" className="secondary" aria-label="上一章" onClick={() => { if (adjacentChapters.previous !== null) selectChapter(adjacentChapters.previous); }} disabled={busy || adjacentChapters.previous === null}><ArrowLeft size={15} />上一章</button><button type="button" className="secondary" aria-label="下一章" onClick={() => { if (adjacentChapters.next !== null) selectChapter(adjacentChapters.next); }} disabled={busy || adjacentChapters.next === null}><ArrowRight size={15} />下一章</button></nav></div><StatusBadge value={row.quality_status || (row.task_locked ? "已锁定任务" : "待锁定任务")} /></div>
        <SectionCard title="篇幅进度" description="按当前查看的已保存版本计算；编辑中的未保存修改不计入。">
          {targetWords ? <div className={styles.lengthProgress}>
            <div className={styles.lengthProgressHeader}><strong>{savedWordCount === null ? "—" : `${savedWordCount.toLocaleString("zh-CN")} / ${targetWords.toLocaleString("zh-CN")} 字`}</strong><span>{lengthProgressStatus}</span></div>
            {lengthProgress !== null && <div className={styles.lengthProgressTrack} role="progressbar" aria-label="已保存章节字数进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={lengthProgress}><span className={`${styles.lengthProgressFill} ${savedWordCount !== null && savedWordCount > targetWords ? styles.lengthProgressOver : ""}`} style={{ width: `${lengthProgress}%` }} /></div>}
            <small className={styles.lengthProgressMeta}>{savedDraftAvailable ? `${isCurrentDraft ? "当前工作稿" : "当前查看的历史稿"}${draft.version ? ` v${draft.version}` : ""}` : busy ? "正在读取草稿信息" : "尚无已保存正文"}{editing && hasUnsavedChanges ? "；未保存修改不会计入" : ""}</small>
          </div> : <p className={styles.lengthProgressUnavailable} role="note">本章任务未提供有效的目标字数，无法计算篇幅进度。</p>}
        </SectionCard>
        {planChapter && <SectionCard title="本章任务" description="这些边界会同时进入 Writer 和质量门禁。" action={<div className="row"><button type="button" className="secondary" onClick={downloadChapterTaskBrief}><Download size={15} />下载 TXT</button><button type="button" className="secondary" onClick={() => void copyChapterTaskBrief()} disabled={copyingTaskBrief}><Copy size={15} />{copyingTaskBrief ? "正在复制…" : "复制任务提纲"}</button></div>}>
          <div className="task-summary"><div><small>章节目标</small><p>{display(taskSummary?.objective)}</p></div><div><small>核心冲突</small><p>{display(taskSummary?.conflict)}</p></div><div><small>起始 → 结束状态</small><p>{stableTaskJson(taskSummary?.start_state || {})} → {stableTaskJson(taskSummary?.end_state || {})}</p></div><div><small>必须事件</small><p>{formatTaskItems(taskSummary?.must_events)}</p></div><div><small>禁止事件</small><p>{formatTaskItems(taskSummary?.forbidden_events)}</p></div><div><small>禁止揭示</small><p>{formatTaskItems(taskSummary?.forbidden_reveals)}</p></div><div><small>允许揭示</small><p>{formatTaskItems(taskSummary?.allowed_reveals)}</p></div><div><small>伏笔创建</small><p>{formatTaskItems(taskSummary?.foreshadow_create)}</p></div><div><small>伏笔回收</small><p>{formatTaskItems(taskSummary?.foreshadow_payoff)}</p></div><div><small>目标字数</small><p>{Number.isSafeInteger(taskSummary?.target_words) ? `${taskSummary.target_words} 字` : "未设置"}</p></div></div>
          {taskBriefStatus && <p className="muted" role="status">{taskBriefStatus}</p>}{taskBriefError && <p className="field-error" role="alert">{taskBriefError}</p>}
        </SectionCard>}
        {!chapterId ? offlineWriting && planChapter ? <section className={styles.editor} data-no-page-draft>
          <label htmlFor="offline-chapter-prose">第 {planChapter.number} 章本机离线稿</label>
          <p className={styles.hint} role="note">仅保存在此浏览器的本机存储中；不会上传到项目服务器、触发模型生成、创建质量记录或成为正式正文。可按 Ctrl/⌘+S 保存到本机，或导入 TXT、同章节 JSON 备份；形成正式章节后，可下载 TXT 并通过章节工作台导入。</p>
          <OfflineProseSearch key={`${params.id}:${planChapter.id}`} text={offlineContent} textareaId="offline-chapter-prose" disabled={importingOfflineWriting} onChange={(content) => { setOfflineContent(content); setOfflineImportPendingSave(false); if (content === offlineSavedContent) setOfflineDiffOpen(false); setOfflineError(""); setOfflineMessage(""); }} />
          <textarea id="offline-chapter-prose" value={offlineContent} onChange={(event) => { const content = event.target.value; setOfflineContent(content); setOfflineImportPendingSave(false); if (content === offlineSavedContent) setOfflineDiffOpen(false); setOfflineError(""); setOfflineMessage(""); }} onKeyDown={(event) => {
            if (event.defaultPrevented || event.nativeEvent.isComposing || !(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey || event.key.toLowerCase() !== "s") return;
            event.preventDefault();
            if (!event.repeat && !importingOfflineWriting && offlineHasUnsavedChanges) saveOfflineWriting();
          }} disabled={importingOfflineWriting} spellCheck={false} aria-describedby="offline-chapter-length" aria-keyshortcuts="Control+s Meta+s" />
          <div id="offline-chapter-length" className={styles.lengthProgress}>
            <div className={styles.lengthProgressHeader}><strong>{offlineEditingLength.wordCount.toLocaleString("zh-CN")}{targetWords ? ` / ${targetWords.toLocaleString("zh-CN")}` : ""} 字</strong><span>{offlineHasUnsavedChanges ? "尚未保存到本机" : offlineContent ? "与本机保存内容一致" : "空白本机编辑器"}</span></div>
            {offlineEditingLength.percent !== null && <div className={styles.lengthProgressTrack} role="progressbar" aria-label="本机离线稿篇幅进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={offlineEditingLength.percent}><span className={`${styles.lengthProgressFill} ${targetWords && offlineEditingLength.wordCount > targetWords ? styles.lengthProgressOver : ""}`} style={{ width: `${offlineEditingLength.percent}%` }} /></div>}
            <small className={styles.lengthProgressMeta}>{chapterCharacterCount(offlineContent).toLocaleString("zh-CN")} / 500,000 字符上限{targetWords ? `；目标进度 ${offlineEditingLength.percent}%` : "；本章未设置字数目标"}</small>
          </div>
          {offlineMessage && <p className="success-state" role="status">{offlineMessage}</p>}{offlineError && <p className="field-error" role="alert">{offlineError}</p>}
          <div className={styles.editorActions}>
            <input ref={offlineImportInput} type="file" accept=".txt,.json,text/plain,application/json" aria-label="导入本机离线稿 TXT 或 JSON" onChange={(event) => void importOfflineWriting(event)} hidden disabled={importingOfflineWriting} />
            <button type="button" className="secondary" onClick={() => offlineImportInput.current?.click()} disabled={importingOfflineWriting}><FileCheck2 size={15} />{importingOfflineWriting ? "正在导入…" : "导入 TXT / JSON"}</button>
            <button type="button" className="secondary" onClick={saveOfflineWriting} disabled={!offlineHasUnsavedChanges || importingOfflineWriting}><Save size={15} />保存到本机</button>
            <button type="button" className="secondary" onClick={downloadOfflineWriting} disabled={importingOfflineWriting}><Download size={15} />下载 TXT</button>
            <button type="button" className="secondary" onClick={downloadOfflineWritingMarkdown} disabled={importingOfflineWriting}><Download size={15} />下载 Markdown</button>
            <button type="button" className="secondary" onClick={downloadOfflineWritingJson} disabled={importingOfflineWriting}><Download size={15} />下载 JSON 备份（含当前编辑）</button>
            {offlineHasUnsavedChanges && <button type="button" className="secondary" aria-expanded={offlineDiffOpen} aria-controls="offline-chapter-local-diff" onClick={() => setOfflineDiffOpen((value) => !value)}>{offlineDiffOpen ? "收起本机稿差异" : "查看本机稿差异"}</button>}
            <button type="button" className="secondary" onClick={closeOfflineWriting} disabled={importingOfflineWriting}><X size={15} />关闭编辑</button>
          </div>
          <section id="offline-chapter-local-diff" className={styles.diffLines} role="region" aria-label="本机保存稿与当前编辑差异" hidden={!offlineDiffOpen || !offlineHasUnsavedChanges}>
            <div className={styles.diffLegend} style={{ flexWrap: "wrap", overflowWrap: "anywhere" }}><span>本机保存稿（基线）</span><ArrowRight size={14} /><span>当前编辑</span></div>
            <p className={styles.hint}>红色表示本机保存稿中已移除的行，绿色表示当前编辑新增的行。</p>
            {offlineDiffOpen && offlineHasUnsavedChanges && <div>{compareDraftLines(offlineSavedContent, offlineContent).map((line, index) => <pre key={`${line.kind}-${index}`} className={`${styles.diffLine} ${styles[`diff_${line.kind}`]}`}>{line.text || " "}</pre>)}</div>}
          </section>
        </section> : <div className="chapter-placeholder compact"><Lock size={25} /><strong>{row.task_locked ? "等待正式章节" : "先锁定本章任务单"}</strong><p>{row.task_locked ? "导演或结构投影形成正式 Chapter 后，Writer 操作会在这里开放。" : "回到整本规划，补齐并锁定本章任务单。"}</p>{planChapter && <button type="button" className="secondary" onClick={beginOfflineWriting}><PenLine size={15} />本机离线写作</button>}<Link className="button secondary" href={row.task_locked ? `/projects/${params.id}/director` : `/projects/${params.id}/planning`}>{row.task_locked ? "去导演台" : "去整本规划"} <ArrowRight size={15} /></Link></div> : <>
          {quality?.current_assessment && qualityFindingsStatus !== "idle" && <SectionCard title="逐条审阅意见" description="意见附有可验证的正文原句时，可直接跳到对应位置编辑。">
          {qualityFindingsStatus === "loading" && <p className="muted" role="status">正在读取逐条审阅意见。</p>}
          {qualityFindingsStatus === "failed" && <p className="muted" role="status">逐条审阅意见暂不可用，请刷新状态重试。</p>}
          {qualityFindingsStatus === "empty" && <p className="muted" role="status">本次评估没有逐条审阅意见。</p>}
          {qualityFindingsStatus === "ready" && <>
            <label className="field"><span>筛选审阅意见严重级别</span><select aria-label="筛选审阅意见严重级别" value={qualityFindingSeverity} onChange={(event) => setQualityFindingSeverity(event.target.value as typeof qualityFindingSeverity)}><option value="ALL">全部</option><option value="BLOCKING">必须修改</option><option value="MAJOR">建议修复</option><option value="MINOR">小建议</option><option value="INFO">参考</option></select></label>
            <label className="field"><span>搜索审阅意见</span><input type="search" aria-label="搜索审阅意见" placeholder="意见内容、正文摘录或规则代码" value={qualityFindingSearch} onChange={(event) => setQualityFindingSearch(event.target.value)} /></label>
            {visibleQualityFindings.length === 0 ? <div className="stack"><p className="muted" role="status">{qualityFindingSearch.trim() ? "没有匹配的审阅意见。" : "没有符合此等级的审阅意见。"}</p>{qualityFindingSearch.trim() && <button type="button" className="secondary" onClick={() => setQualityFindingSearch("")}>清除搜索</button>}</div> : <div className={styles.findingsList}>{visibleQualityFindings.map((finding) => {
            const span = mapFindingSpan(draft?.content, finding.start_offset, finding.end_offset, finding.excerpt);
            const severity = String(finding.severity || "INFO");
            return <article key={finding.id} className={styles.findingCard}><div className={styles.findingTitle}><StatusBadge value={severity === "BLOCKING" ? "必须修改" : severity === "MAJOR" ? "建议修复" : severity === "MINOR" ? "小建议" : "参考"} /><strong>{finding.message}</strong></div>{finding.excerpt ? <blockquote className={styles.findingExcerpt}>{finding.excerpt}</blockquote> : null}<div className={styles.findingFooter}><small>{finding.source === "DETERMINISTIC" ? "规则检查" : "模型审核"} · {finding.rule_code}</small>{span && qualityAssessmentIsStale ? <small>质量评估已过期，请先对当前稿重新运行质量检查后再定位。</small> : span && isCurrentDraft && qualityFindingsCanLocateDraft ? <button className="secondary" onClick={() => locateFinding(finding)} disabled={busy}><MapPin size={13} />跳到正文</button> : span && !findingsMatchDraft ? <small>质量意见对应的稿件版本已变化，请刷新并重新运行质量检查。</small> : span ? <small>当前正在查看历史版本；请先回到工作稿再定位。</small> : !draft && quality?.current_assessment?.writer_draft_id ? <small>正在读取正文并核对审阅版本。</small> : <small>没有可验证的正文原句，需根据意见手动查看。</small>}</div></article>;
          })}</div>}
          </>}
        </SectionCard>}
          {(requiredEventCount > 0 || eventReviews.length > 0) && <SectionCard title="必需剧情事件证据" description="必需事件和伏笔回收逐项对应审核稿原文；未确认、缺少引用或引用不匹配正文的项目不会作为已完成。"><div className={styles.eventEvidenceList}>
            {!findingsMatchDraft && <div className={styles.eventEvidenceNotice} role="status">当前打开的草稿与审核记录不匹配。请切换到审核对应版本，核对事件原文。</div>}
            {findingsMatchDraft && eventEvidence.unmatchedReviews.length > 0 && <div className={styles.eventEvidenceNotice} role="status">有 {eventEvidence.unmatchedReviews.length} 条审核记录无法对应当前章节任务。</div>}
            {requiredEventCount > 0 && <label><input type="checkbox" checked={pendingEventEvidenceOnly} onChange={(event) => setPendingEventEvidenceOnly(event.target.checked)} />仅显示待处理证据</label>}
            {visibleEventEvidenceRows.map((item, index) => {
              const review = item.review;
              const evidence = review ? assessEventEvidence(draft?.content || draft?.prose, review, findingsMatchDraft) : { status: "MISSING_REVIEW" as const, span: null };
              const statusText = evidence.status === "CONFIRMED" ? "审核确认" : evidence.status === "NOT_CONFIRMED" ? "未确认" : evidence.status === "INVALID_EVIDENCE" ? "引用不匹配正文" : evidence.status === "MISSING_REVIEW" ? "缺少审核记录" : "稿件版本不匹配";
              const statusClass = evidence.status === "CONFIRMED" ? styles.eventEvidenceConfirmed : styles.eventEvidenceBlocked;
              const reference = String(review?.requirement_ref || item.requirement_ref || `${item.requirement_type}:${item.event_ref || index}`);
              const eventType = item.requirement_type === "foreshadow_payoff" ? "伏笔回收" : "必需事件";
              return <article className={styles.eventEvidenceItem} key={reference}>
                <div className={styles.eventEvidenceHeader}><span className={`${styles.eventEvidenceStatus} ${statusClass}`}>{statusText}</span><span className={styles.eventEvidenceKind}>{eventType}</span></div>
                <strong>{item.label || review?.label || item.event_ref || "未命名事件"}</strong>
                {evidence.span && review?.excerpt ? <blockquote className={styles.eventEvidenceQuote}>{review.excerpt}</blockquote> : null}
                {review?.reason ? <p className={styles.eventEvidenceReason}>{review.reason}</p> : null}
                <div className={styles.eventEvidenceFooter}>
                  <small>{item.event_ref || review?.event_ref || reference}</small>
                  {evidence.span && isCurrentDraft && qualityAssessmentIsStale ? <small>质量评估已过期，请先对当前稿重新运行质量检查后再定位。</small> : evidence.span && isCurrentDraft && qualityFindingsCanLocateDraft ? <button className="secondary" onClick={() => locateFinding({ id: reference, start_offset: review?.start_offset, end_offset: review?.end_offset, excerpt: review?.excerpt })} disabled={busy}><MapPin size={13} />跳到正文</button> : evidence.span && isCurrentDraft ? <small>质量意见对应的稿件版本已变化，请刷新并重新运行质量检查。</small> : evidence.span && !isCurrentDraft ? <small>证据对应历史稿；恢复为工作稿后可定位编辑。</small> : evidence.status === "STALE" ? <small>切换到审核对应的稿件版本以查看原句。</small> : evidence.status === "MISSING_REVIEW" ? <small>此项尚无逐条正文确认，不能作为已完成事实。</small> : null}
                </div>
              </article>;
            })}
            {pendingEventEvidenceOnly && requiredEventCount > 0 && visibleEventEvidenceRows.length === 0 && <div className="compact-empty" role="status"><strong>全部必需事件证据已确认。</strong><button type="button" className="secondary" onClick={() => setPendingEventEvidenceOnly(false)}>显示全部证据</button></div>}
            {requiredEventCount === 0 && eventReviews.length === 0 && <p className="muted">本章没有待确认的必需事件。</p>}
          </div></SectionCard>}
          {writerPreview && <div className="preview-warning"><FileCheck2 size={17} /><span>Writer 已读取 {writerPreview.source_counts?.scenes || 0} 个场景，目标 {writerPreview.target_words || 0} 字；上下文指纹 <code>{writerPreview.writer_context_fingerprint?.slice(0, 12)}</code></span></div>}
          {drafts.length > 0 && <SectionCard title="草稿版本" description="历史版本可以比较，并恢复为新的工作稿；原稿和审核记录不会被覆盖。"><div className="draft-history">{drafts.map((item) => <button type="button" key={item.id} disabled={busy} className={`draft-history-row ${draft?.id === item.id ? "active" : ""}`} onClick={() => void selectDraft(item.id)}><span>v{item.version}</span><div><strong>{item.title_candidate || row.title}</strong><small>{item.origin === "AUTHOR_EDIT" ? "作者改稿" : item.origin === "QUALITY_REPAIR" ? "质量修复" : "Writer 生成"} · {item.word_count || 0} 字</small></div><StatusBadge value={item.status} /></button>)}</div></SectionCard>}
          {draft && !editing && !isCurrentDraft && !["FAILED", "REJECTED", "GENERATING", "STALE"].includes(draft.status) && row?.chapter?.current_writer_draft_id && <div className={styles.historyActions}><button className="secondary" onClick={() => setShowDiff((value) => !value)} disabled={busy}>{showDiff ? "关闭版本对比" : "比较当前工作稿"}</button><button onClick={restoreVersion} disabled={busy}><RotateCcw size={15} />恢复此版本为新稿</button></div>}
          {showDiff && draft && compareCurrent && <SectionCard title={`v${draft.version} 与当前工作稿对比`} description="红色为选中历史版本内容，绿色为当前工作稿新增内容。"><div className={styles.diffLegend} style={{ flexWrap: "wrap", overflowWrap: "anywhere" }}><span>历史版本 v{draft.version}</span><ArrowRight size={14}/><span>当前工作稿 v{compareCurrent.version}</span></div><div style={{ display: "flex", justifyContent: "flex-end", flexWrap: "wrap", marginBottom: 10 }}><button type="button" className="secondary" onClick={downloadDraftComparison} style={{ minHeight: 44 }}><Download size={15} />下载差异 TXT</button></div><div className={styles.diffLines}>{compareDraftLines(draft.content || "", compareCurrent.content || "").map((line, index) => <pre key={`${line.kind}-${index}`} className={`${styles.diffLine} ${styles[`diff_${line.kind}`]}`}>{line.text || " "}</pre>)}</div></SectionCard>}
          {editing ? <div className={styles.editor} data-no-page-draft><label htmlFor="chapter-prose">{restoringVersion ? `恢复第 ${row.number} 章旧版本` : `编辑第 ${row.number} 章正文`}</label><p className={styles.hint}>{offlinePlanDraftImported ? (offlinePlanDraftMatchesCurrent ? "本机离线稿与当前工作稿一致；无需另存。" : "本机离线稿与当前工作稿不同；保存为新版本后需要重新审核。") : selectedFinding ? "已跳到这条意见所引用的原文位置；选中片段可以直接修改。" : restoringVersion ? "恢复操作会把历史内容另存为新的工作稿。保存后需重新审核，原稿与全部历史保留。" : "保存为新的工作稿版本，原文保留在版本记录中。修改后需要重新审核；自动创作运行时，请先到导演台暂停。"}</p><textarea id="chapter-prose" value={editContent} onChange={(event) => setEditContent(event.target.value)} onKeyDown={(event) => { if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "s") { event.preventDefault(); if (!busy && !importingEdit && editContent.trim() && (hasUnsavedChanges || restoringVersion)) void saveEdit(); } }} disabled={busy || importingEdit} spellCheck={false} aria-describedby="chapter-editor-length" />
            <div id="chapter-editor-length" className={styles.lengthProgress}>
              <div className={styles.lengthProgressHeader}><strong>当前编辑 {editingLength.wordCount.toLocaleString("zh-CN")}{targetWords ? ` / ${targetWords.toLocaleString("zh-CN")}` : ""} 字</strong><span>{hasUnsavedChanges ? "未保存" : restoringVersion ? "恢复预览，尚未另存" : "与已保存版本一致"}</span></div>
              {editingLength.percent !== null && <div className={styles.lengthProgressTrack} role="progressbar" aria-label="当前编辑稿字数进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={editingLength.percent} aria-valuetext={`当前编辑 ${editingLength.wordCount} 字，目标 ${targetWords} 字`}><span className={`${styles.lengthProgressFill} ${targetWords && editingLength.wordCount > targetWords ? styles.lengthProgressOver : ""}`} style={{ width: `${editingLength.percent}%` }} /></div>}
              <small className={styles.lengthProgressMeta}>已保存版本：{savedWordCount === null ? "字数不可用" : `${savedWordCount.toLocaleString("zh-CN")} 字`}{targetWords ? editingLength.wordCount > targetWords ? `；编辑稿超出目标 ${(editingLength.wordCount - targetWords).toLocaleString("zh-CN")} 字` : `；目标进度 ${editingLength.percent}%` : "；目标字数未设置，暂不计算进度"}</small>
            </div>{offlinePlanDraftError && <p className="field-error" role="alert">{offlinePlanDraftError}</p>}{offlinePlanDraftImported && <p className="muted" role="status">{offlinePlanDraftMatchesCurrent ? "本机离线稿与当前工作稿一致；本机备份已保留，无需另存。" : "本机备份仍保留；当前内容尚未保存为作者稿版本。"}</p>}<div className={styles.editorActions} onFocusCapture={(event) => event.currentTarget.scrollIntoView({ block: "center", inline: "nearest" })}>{offlinePlanDraftAvailable && canImportEdit && <button type="button" className="secondary" onClick={importOfflinePlanDraft} disabled={busy || importingEdit}><FileCheck2 size={15} />载入本机离线稿</button>}{canImportEdit && <><input ref={editImportInput} type="file" accept=".txt,.json,text/plain,application/json" aria-label="导入本地 TXT 或 JSON 章节备份" onChange={importEdit} hidden /><button type="button" className="secondary" onClick={() => editImportInput.current?.click()} disabled={busy || importingEdit}><FileCheck2 size={15} />{importingEdit ? "正在载入…" : "导入本地 TXT / JSON"}</button></>}<button className="secondary" onClick={downloadEdit} disabled={importingEdit}><Download size={15} />下载编辑稿 TXT</button><button type="button" className="secondary" onClick={downloadEditMarkdown} disabled={importingEdit}><Download size={15} />下载编辑稿 Markdown</button><button type="button" className="secondary" onClick={downloadEditJson} disabled={importingEdit}><Download size={15} />下载 JSON 备份（含当前编辑）</button><button className="secondary" onClick={() => { if (leaveEditor()) { setEditing(false); setRestoringVersion(false); setSelectedFinding(null); } }} disabled={busy || importingEdit}><X size={15} />取消修改</button><button onClick={() => void saveEdit()} disabled={busy || importingEdit || !editContent.trim() || (!hasUnsavedChanges && !restoringVersion)}><Save size={15} />{restoringVersion ? "另存恢复版本" : "保存工作稿"}</button></div></div> : draft ? <article className="prose-preview"><div className="chapter-source-strip"><span><Sparkles size={15} />v{draft.version || "-"} · {draft.status || "草稿"} · {draft.word_count || 0} 字</span><span>{draft.origin === "AUTHOR_EDIT" ? "作者改稿" : draft.model || "Writer"}</span></div><h3>{draft.chapter_title || row.title}</h3><p>{draft.content || draft.prose || "草稿未包含正文。"}</p></article> : <div className="chapter-placeholder compact"><PenLine size={24} /><strong>尚无正文草稿</strong><p>先预览 Writer 上下文，确认任务边界后再生成。</p></div>}
          {quality?.current_assessment && <SectionCard title="质量门禁" aside={<StatusBadge value={quality.effective_status || quality.current_assessment.status} />}>
            {qualityAssessmentIsStale ? <div className={styles.qualityStaleNotice} role="status"><p>这份评估已过期，评分和意见不适用于当前稿。</p><ul>{qualityFreshness.map((detail) => <li key={detail}>{detail}</li>)}</ul><p>请对当前工作稿重新审核。</p></div> : <>
              <div className="quality-summary"><div><small>评分</small><strong>{quality.current_assessment.overall_score ?? "-"}</strong></div><div><small>连续性问题</small><strong>{quality.current_assessment.continuity_report?.issues?.length || quality.current_assessment.decision_reason_codes?.length || 0}</strong></div><div><small>反 AI 检查</small><strong>{quality.current_assessment.deterministic_report?.valid === false ? "需修复" : "已运行"}</strong></div></div>
              {quality.current_assessment.decision_reason_codes?.length ? <p className="muted" style={{ marginTop: 12 }}>原因：{quality.current_assessment.decision_reason_codes.join("、")}</p> : null}
            </>}
          </SectionCard>}
          {!isCurrentDraft && draft && <div className="preview-warning"><FileCheck2 size={17} /><span>此版本尚未作为当前工作稿。质量检查针对当前工作稿；可将此版本编辑保存为新稿。</span></div>}
          {!editing && !offlineWriting && <div className={`chapter-actions ${styles.actions}`}><button className="secondary" onClick={previewWriter} disabled={busy}><FileCheck2 size={15} />预览 Writer 上下文</button><button onClick={render} disabled={busy}><Sparkles size={15} />生成正文草稿</button>{canStartManualChapterEdit(Boolean(planChapter), chapterId, row?.chapter?.current_writer_draft_id) && <button className="secondary" onClick={beginManualEdit} disabled={busy}><PenLine size={15} />开始手写正文</button>}{draft?.content && !["FAILED", "REJECTED", "GENERATING", "STALE"].includes(draft.status) && <button className="secondary" onClick={beginEdit} disabled={busy}><PenLine size={15} />编辑正文</button>}<button className="secondary" onClick={assess} disabled={busy || !isCurrentDraft}><ShieldCheck size={15} />运行质量检查</button>{quality?.effective_status === "PASS" && quality.current_assessment?.id && isCurrentDraft ? approvalConfirmationIsCurrent ? <div className="preview-warning field full" role="group" aria-label={`第 ${row.number} 章批准正式稿确认`}><p>确认将第 {row.number} 章当前通过质量审核的工作稿批准为正式稿，并记录为正式章节。</p><div className="row"><button type="button" onClick={confirmApproval} disabled={busy}>{busy ? "正在批准…" : "确认批准为正式稿"}</button><button type="button" className="secondary" onClick={() => setApprovalConfirmation(null)} disabled={busy}>取消</button>{busy && <span className="muted" role="status">正在批准当前审核通过的工作稿…</span>}</div></div> : <button onClick={requestApprovalConfirmation} disabled={busy}><CheckCircle2 size={15} />批准为正式稿</button> : null}{quality?.repair_available && isCurrentDraft && <button className="secondary" onClick={repair} disabled={busy}><RefreshCw size={15} />生成修复稿</button>}{draft?.status === "VALIDATED" && draft?.origin !== "QUALITY_REPAIR" && <button className="secondary" onClick={adopt} disabled={busy}><CheckCircle2 size={15} />设为工作稿</button>}{draft?.origin === "QUALITY_REPAIR" && draft?.status === "VALIDATED" && <button onClick={adoptRepair} disabled={busy}><CheckCircle2 size={15} />采用修复稿</button>}</div>}
        </>}</>}</section></div>
    {timelineErrors.total > 0 && <div className="preview-warning" role="alert"><AlertTriangle size={17} /><div><span>正式历史时间线存在 {timelineErrors.total} 个错误，建议先处理连续性问题再继续生成。</span><details><summary>查看时间线错误</summary><div className="resource-list">{timelineErrors.items.map((item, index) => { const sceneHref = continuitySceneHref(params.id, item.sceneId); return <article className="resource-row" key={`${item.sceneId || "unknown"}-${item.sequence ?? "unknown"}-${index}`}><strong className="resource-title">{item.label}</strong><small>场景 ID {item.sceneId || "未提供"} · 正式场景序号 {item.sequence ?? "未知"}{sceneHref ? <> · <Link href={sceneHref}>定位场景事件</Link></> : null}</small></article>; })}</div>{timelineErrors.remaining > 0 && <small className="muted">另有 {timelineErrors.remaining} 个错误未展开。</small>}</details><Link className="button secondary" href={`/projects/${params.id}/continuity`}>查看连续性检查</Link></div></div>}
    {timelineWarnings.length > 0 && <div className="preview-warning" role="status"><AlertTriangle size={17} /><div><span>正式历史有 {timelineWarnings.length} 个已发生场景未记录世界时间。此项为连续性提醒，不单独改变章节质量状态。</span><details><summary>定位缺失时间场景</summary><div className="resource-list">{timelineWarnings.slice(0, 50).map((item, index) => <article className="resource-row" key={item.scene_id || `${item.sequence}-${index}`}><strong className="resource-title">{item.chapter_number ? <Link href={`/projects/${params.id}/chapters?chapter_number=${item.chapter_number}`}>第 {item.chapter_number} 章</Link> : "未关联章节"} · 正式场景序号 {item.sequence ?? "未知"}</strong><small>场景 ID {item.scene_id || "未提供"}</small></article>)}</div>{timelineWarnings.length > 50 && <small className="muted">另有 {timelineWarnings.length - 50} 个场景未展开。</small>}</details><small>世界时间字段缺失不会单独改变章节质量状态，也不代表完整的时间顺序验收。</small></div></div>}
  </main>;
}
