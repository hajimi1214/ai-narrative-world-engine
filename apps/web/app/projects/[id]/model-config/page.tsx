"use client";

import { FormEvent, useEffect, useRef, useState } from "react";
import { Activity, Check, CheckCircle2, CircleAlert, Database, Download, LoaderCircle, RotateCcw, Save, Zap, WandSparkles } from "lucide-react";
import { api } from "../../../lib";
import { modelConnectionFailureDiagnostic } from "../../../model-connection-error";
import { buildRealModelExecutionReport } from "../../../real-model-report";
import { buildEngineeringRoadmapExport } from "../../../engineering-roadmap-export";
import { ErrorState, LoadingState, PageHeader, SectionCard } from "../../../../components/ui/primitives";
import styles from "./model-config.module.css";

type Config = Record<string, any>;
function isCurrentModelConfigLoad(requestId: number, currentRequestId: number, projectId: string, currentProjectId: string) { return requestId === currentRequestId && projectId === currentProjectId; }
function safeModelConfigProjectId(projectId: string) { return projectId.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "project"; }
const editableConfigFields = [
  "provider", "base_url", "single_model_mode", "shared_model", "character_model", "world_model", "director_model", "writer_model", "critic_model", "repair_model", "fallback_model",
  "auto_failover", "max_repair_attempts", "request_timeout_seconds", "max_retries", "rate_limit_per_minute", "embedding_enabled", "embedding_use_main_connection", "embedding_provider", "embedding_base_url", "embedding_model", "embedding_dimension",
  "memory_retrieval_mode", "memory_vector_top_k", "memory_rrf_k", "memory_semantic_min_similarity",
  "memory_vector_search_mode", "memory_ann_ef_search", "memory_ann_candidate_multiplier",
] as const;

function buildModelConfigWritePayload(config: Config, generationKey: string, embeddingKey: string): Config {
  const payload = Object.fromEntries(editableConfigFields.map((field) => [field, config[field]]));
  if (config.embedding_dimension === "") payload.embedding_dimension = null;
  else if (config.embedding_dimension !== undefined && config.embedding_dimension !== null) payload.embedding_dimension = Number(config.embedding_dimension);
  if (config.memory_semantic_min_similarity === "") payload.memory_semantic_min_similarity = null;
  else if (config.memory_semantic_min_similarity !== undefined && config.memory_semantic_min_similarity !== null) payload.memory_semantic_min_similarity = Number(config.memory_semantic_min_similarity);
  if (generationKey) payload.api_key = generationKey;
  if (embeddingKey) payload.embedding_api_key = embeddingKey;
  return payload;
}

function generationTestModel(config: Config) {
  return config.single_model_mode ? config.shared_model || config.writer_model : config.writer_model;
}

function requiresProviderCapConfirmation(config: Config) {
  return !config.tidal_echo_workspace && !config.literary_experiment_workspace;
}

const defaults: Config = {
  provider: "openai_compatible", base_url: "https://tokenrhythm.studio/v1", character_model: "deepseek-v4-pro", world_model: "deepseek-v4-pro", director_model: "deepseek-v4-pro", writer_model: "deepseek-v4-pro", critic_model: "deepseek-v4-pro", repair_model: "deepseek-v4-pro",
  single_model_mode: true, shared_model: "deepseek-v4-pro", auto_failover: false, max_repair_attempts: 1, request_timeout_seconds: 120, max_retries: 1, rate_limit_per_minute: 0,
  embedding_enabled: false, embedding_use_main_connection: false, embedding_provider: "openai_compatible", embedding_base_url: "https://ws-oxezbfm22jwh5t89.cn-beijing.maas.aliyuncs.com/compatible-mode/v1", embedding_model: "text-embedding-v4", embedding_dimension: 1024,
  memory_retrieval_mode: "DETERMINISTIC", memory_vector_top_k: 12, memory_rrf_k: 60, memory_semantic_min_similarity: "",
  memory_vector_search_mode: "EXACT", memory_ann_ef_search: 200, memory_ann_candidate_multiplier: 8,
};

function persistedConnectionFailureDiagnostic(value: unknown) {
  const result = value && typeof value === "object" && !Array.isArray(value) ? value as Config : {};
  return modelConnectionFailureDiagnostic({ detail: {
    code: result.error_code,
    upstream_status: result.upstream_status,
    provider_error_code: result.provider_error_code,
    request_id: result.request_id,
    latency_ms: result.elapsed_ms,
  } });
}

function generationConnectionFailureMessages(detail: unknown) {
  return {
    connection: `生成连接测试失败。${modelConnectionFailureDiagnostic(detail)}`,
    error: "生成连接测试失败。",
  };
}

export default function ModelConfigPage({ params }: { params: { id: string } }) {
  const [config, setConfig] = useState<Config>(defaults); const [generationKey, setGenerationKey] = useState(""); const [embeddingKey, setEmbeddingKey] = useState("");
  const [indexStatus, setIndexStatus] = useState<Config | null>(null); const [usage, setUsage] = useState<Config | null>(null);
  const [loading, setLoading] = useState(true); const [loadedProjectId, setLoadedProjectId] = useState<string | null>(null); const [saving, setSaving] = useState(false); const [message, setMessage] = useState(""); const [error, setError] = useState(""); const [connection, setConnection] = useState<"idle" | "checking" | "ready" | "missing" | "error">("idle"); const [connectionMessage, setConnectionMessage] = useState(""); const [connectionTestUsed, setConnectionTestUsed] = useState(false); const [providerCapConfirmed, setProviderCapConfirmed] = useState(false);
  const loadRequestSequence = useRef(0); const loadController = useRef<AbortController | null>(null); const currentProjectId = useRef(params.id);
  const memoryActionSequence = useRef(0); const memoryActionLock = useRef<{ projectId: string; loadRequestId: number; actionId: number } | null>(null);
  const saveRequestSequence = useRef(0); const saveRequestLock = useRef<{ projectId: string; loadRequestId: number; requestId: number } | null>(null);
  const reportRequestSequence = useRef(0); const reportController = useRef<AbortController | null>(null);
  currentProjectId.current = params.id;
  const load = () => {
    const projectId = params.id;
    const requestId = ++loadRequestSequence.current;
    reportRequestSequence.current += 1;
    if (reportController.current) {
      reportController.current.abort();
      reportController.current = null;
      setSaving(false);
    }
    if (saveRequestLock.current) {
      saveRequestLock.current = null;
      setSaving(false);
    }
    if (memoryActionLock.current) {
      memoryActionLock.current = null;
      memoryActionSequence.current += 1;
      setSaving(false);
    }
    loadController.current?.abort();
    const controller = new AbortController();
    loadController.current = controller;
    if (loadedProjectId !== projectId) {
      setConfig(defaults); setGenerationKey(""); setEmbeddingKey(""); setIndexStatus(null); setUsage(null);
      setSaving(false); setConnection("idle"); setConnectionMessage(""); setConnectionTestUsed(false); setProviderCapConfirmed(false); setMessage("");
    }
    setLoading(true);
    setError("");
    void Promise.all([
      api(`/projects/${projectId}/model-config`, { signal: controller.signal }),
      api(`/projects/${projectId}/memory-embeddings/status`, { signal: controller.signal }).catch(() => null),
      api(`/projects/${projectId}/model-config/usage`, { signal: controller.signal }).catch(() => null),
    ]).then(([value, status, telemetry]) => {
      if (controller.signal.aborted || !isCurrentModelConfigLoad(requestId, loadRequestSequence.current, projectId, currentProjectId.current)) return;
      const next = { ...defaults, ...(value || {}) };
      setConfig(next);
      setIndexStatus(status as Config | null);
      setUsage(telemetry as Config | null);
      setLoadedProjectId(projectId);

      const tidalEchoTest = next.tidal_echo_workspace
        ? next.tidal_echo_connection_test as Config | null
        : null;
      if (tidalEchoTest && Number(tidalEchoTest.attempt_count) > 0) {
        const canTestCurrent = tidalEchoTest.can_test_current_configuration === true;
        setConnectionTestUsed(!canTestCurrent);
        if (tidalEchoTest.status === "SUCCEEDED" && tidalEchoTest.model_id_status === "MATCHED") {
          setConnection("ready");
          setConnectionMessage(`真实模型连接正常 · ${tidalEchoTest.model || generationTestModel(next)} · 用量 ${tidalEchoTest.usage_status || "UNKNOWN"}。`);
        } else {
          setConnection("error");
          const nextAction = canTestCurrent ? "保存新凭据或选择可用模型后可重新测试当前配置。" : "该配置已测试过，请更换凭据或模型后再测试。";
          setConnectionMessage(`上次连接测试失败：${persistedConnectionFailureDiagnostic(tidalEchoTest)} · 用量 ${tidalEchoTest.usage_status || "UNKNOWN"}。${nextAction}`);
        }
        return;
      }

      const priorTest = next.literary_experiment_connection_test as Config | null;
      const attemptWasUsed = priorTest && (
        Number(priorTest.attempt_count) > 0
        || priorTest.status === "IN_FLIGHT"
        || priorTest.status === "LEDGER_UNAVAILABLE"
      );
      if (attemptWasUsed) {
        setConnectionTestUsed(true);
        setProviderCapConfirmed(false);
        const usageLabel = priorTest.usage_status || "UNKNOWN";
        const costLabel = priorTest.provider_cost_status || "UNKNOWN";
        if (priorTest.status === "SUCCEEDED") {
          setConnection("ready");
          setConnectionMessage(`本次唯一连接测试已完成 · 用量 ${usageLabel} · 供应商费用 ${costLabel}。`);
        } else {
          setConnection("error");
          const statusMessage = priorTest.status === "IN_FLIGHT" ? "请求状态仍在确认" : priorTest.status === "LEDGER_UNAVAILABLE" ? "结果账本不可用" : "连接测试失败";
          setConnectionMessage(`本次唯一连接测试已用完：${statusMessage} · ${persistedConnectionFailureDiagnostic(priorTest)} · 用量 ${usageLabel} · 供应商费用 ${costLabel}。当前实验不会再次发送测试请求。`);
        }
        return;
      }

      setConnectionTestUsed(false);
      if (next.provider === "disabled" || !next.base_url || !generationTestModel(next) || !next.credentials?.GENERATION?.configured) {
        setConnection("missing");
        setConnectionMessage("先配置 OpenAI 兼容服务地址、模型 ID，并在本机保存新生成密钥。保存成功后再手动测试。");
        return;
      }
      setConnection("idle");
      setConnectionMessage("生成凭据已在本机加密保存，尚未发送连接测试请求。");
    }).catch(() => {
      if (controller.signal.aborted || !isCurrentModelConfigLoad(requestId, loadRequestSequence.current, projectId, currentProjectId.current)) return;
      setConnection("error");
      setConnectionMessage("无法读取模型配置");
      setError("无法读取模型配置。" );
      setLoadedProjectId(projectId);
    }).finally(() => {
      if (!controller.signal.aborted && isCurrentModelConfigLoad(requestId, loadRequestSequence.current, projectId, currentProjectId.current)) {
        setLoading(false);
        if (loadController.current === controller) loadController.current = null;
      }
    });
  };
  useEffect(load, [params.id]);
  useEffect(() => () => {
    loadRequestSequence.current += 1;
    loadController.current?.abort();
    loadController.current = null;
    reportRequestSequence.current += 1;
    reportController.current?.abort();
    reportController.current = null;
  }, []);
  const update = (name: string, value: unknown) => setConfig((current) => ({ ...current, [name]: value }));
  function applyOneModel() {
    setConfig((current) => ({ ...current, provider: "openai_compatible", base_url: current.base_url || "https://tokenrhythm.studio/v1", single_model_mode: true, shared_model: "deepseek-v4-pro", character_model: "deepseek-v4-pro", world_model: "deepseek-v4-pro", director_model: "deepseek-v4-pro", writer_model: "deepseek-v4-pro", critic_model: "deepseek-v4-pro", repair_model: "deepseek-v4-pro" }));
    setMessage("已将 DeepSeek 应用到角色、世界、导演、写作、审核和修复任务。");
  }
  function isCurrentConfigSave(lock: NonNullable<typeof saveRequestLock.current>) {
    return lock.requestId === saveRequestSequence.current
      && isCurrentModelConfigLoad(lock.loadRequestId, loadRequestSequence.current, lock.projectId, currentProjectId.current);
  }
  async function save(event: FormEvent) {
    event.preventDefault();
    const projectId = params.id;
    const loadRequestId = loadRequestSequence.current;
    const currentLock = saveRequestLock.current;
    if (currentLock?.projectId === projectId && currentLock.loadRequestId === loadRequestId) return;
    const lock = { projectId, loadRequestId, requestId: ++saveRequestSequence.current };
    saveRequestLock.current = lock;
    const isCurrentSave = () => isCurrentConfigSave(lock);
    setSaving(true); setError(""); setMessage("");
    try {
      const payload = buildModelConfigWritePayload(config, generationKey, embeddingKey);
      const result = await api(`/projects/${projectId}/model-config`, { method: "PUT", body: JSON.stringify(payload) }) as Config;
      if (!isCurrentSave()) return;
      setConfig({ ...defaults, ...result, tidal_echo_workspace: config.tidal_echo_workspace }); setGenerationKey(""); setEmbeddingKey("");
      if (config.tidal_echo_workspace) {
        setMessage("配置已保存。密钥不会再次显示。");
        load();
      } else {
        if (!connectionTestUsed) { setConnection("idle"); setConnectionMessage("配置已保存，尚未发送连接测试请求。"); }
        setMessage("配置已保存。密钥不会再次显示。");
      }
      if (isCurrentSave()) {
        void api(`/projects/${projectId}/memory-embeddings/status`).then((status) => {
          if (isCurrentSave()) setIndexStatus(status);
        }).catch(() => undefined);
      }
    } catch (reason) {
      if (isCurrentSave()) setError(reason instanceof Error ? reason.message : "保存失败。");
    } finally {
      const current = isCurrentSave();
      if (saveRequestLock.current === lock) saveRequestLock.current = null;
      if (current) setSaving(false);
    }
  }
  function beginMemoryAction() {
    const projectId = params.id;
    const loadRequestId = loadRequestSequence.current;
    const currentLock = memoryActionLock.current;
    if (currentLock?.projectId === projectId && currentLock.loadRequestId === loadRequestId) return null;
    const lock = { projectId, loadRequestId, actionId: ++memoryActionSequence.current };
    memoryActionLock.current = lock;
    return lock;
  }
  function isCurrentMemoryAction(lock: NonNullable<typeof memoryActionLock.current>) {
    return memoryActionLock.current === lock
      && isCurrentModelConfigLoad(lock.loadRequestId, loadRequestSequence.current, lock.projectId, currentProjectId.current);
  }
  async function testEmbedding() {
    const lock = beginMemoryAction();
    if (!lock) return;
    const isCurrentAction = () => isCurrentMemoryAction(lock);
    setSaving(true); setError(""); setMessage("");
    try {
      const projectId = lock.projectId;
      const result = await api(`/projects/${projectId}/model-config/test-embedding`, { method: "POST", body: JSON.stringify({ embedding_use_main_connection: Boolean(config.embedding_use_main_connection), provider: config.embedding_use_main_connection ? config.provider : config.embedding_provider, base_url: config.embedding_use_main_connection ? config.base_url : config.embedding_base_url, model: config.embedding_model, dimension: config.embedding_dimension || undefined, api_key: (config.embedding_use_main_connection ? generationKey : embeddingKey) || undefined, test_text: "embedding connectivity test" }) }) as any;
      if (!isCurrentAction()) return;
      setConfig((current) => ({ ...current, embedding_dimension: result.dimension }));
      setMessage(`嵌入连接可用：${result.model}，${result.dimension} 维。`);
    } catch (reason) {
      if (isCurrentAction()) setError(reason instanceof Error ? reason.message : "嵌入连接测试失败。");
    } finally {
      const current = isCurrentAction();
      if (memoryActionLock.current === lock) memoryActionLock.current = null;
      if (current) setSaving(false);
    }
  }
  async function testGeneration() {
    if (connectionTestUsed) return;
    const projectId = params.id;
    const requestId = loadRequestSequence.current;
    const isCurrentRequest = () => isCurrentModelConfigLoad(requestId, loadRequestSequence.current, projectId, currentProjectId.current);
    setConnectionTestUsed(true);
    setSaving(true); setError(""); setMessage(""); setConnection("checking");
    try {
      const result = await api(`/projects/${projectId}/model-config/test-generation`, { method: "POST", body: JSON.stringify({ provider: config.provider, base_url: config.base_url, model: generationTestModel(config), ...(requiresProviderCapConfirmation(config) ? { confirm_provider_account_cap: providerCapConfirmed } : {}) }) }) as any;
      if (!isCurrentRequest()) return;
      const usage = result.usage || {};
      const usageSummary = usage.usage_status === "CONFIRMED" ? `用量 ${usage.total_tokens} tokens` : "用量 UNKNOWN";
      if (result.response_matches_expected && result.model_id_status === "MATCHED") {
        setConnection("ready");
        setConnectionMessage(`模型 ID 已核对 ${result.reported_model} · ${result.latency_ms}ms · ${usageSummary} · 供应商费用 UNKNOWN`);
        setMessage(`连接成功：${result.response}`);
      } else {
        setConnection("error");
        const modelResult = result.model_id_status === "MISMATCH" ? `供应商返回模型 ${result.reported_model}，与配置不一致` : result.model_id_status === "NOT_REPORTED" ? "鉴权成功，但供应商未返回模型 ID，无法核对模型版本" : "响应与预期不符";
        setConnectionMessage(`${modelResult} · ${result.latency_ms}ms · 供应商费用 UNKNOWN`);
        setError(`连接测试返回：${result.response || "空响应"}`);
      }
    } catch (reason) {
      if (!isCurrentRequest()) return;
      setConnection("error");
      const detail = reason && typeof reason === "object" && "detail" in reason ? (reason as { detail?: unknown }).detail : undefined;
      const failure = generationConnectionFailureMessages(detail);
      setConnectionMessage(failure.connection);
      setError(failure.error);
    } finally {
      if (isCurrentRequest()) setSaving(false);
    }
  }
  function beginReportDownload() {
    reportController.current?.abort();
    const request = {
      projectId: params.id,
      loadRequestId: loadRequestSequence.current,
      requestId: ++reportRequestSequence.current,
      controller: new AbortController(),
    };
    reportController.current = request.controller;
    return request;
  }
  function isCurrentReportDownload(request: ReturnType<typeof beginReportDownload>) {
    return !request.controller.signal.aborted
      && request.requestId === reportRequestSequence.current
      && isCurrentModelConfigLoad(request.loadRequestId, loadRequestSequence.current, request.projectId, currentProjectId.current);
  }
  async function downloadRealModelReport() {
    const request = beginReportDownload();
    const projectId = request.projectId;
    const isCurrentRequest = () => isCurrentReportDownload(request);
    setSaving(true); setError(""); setMessage("");
    try {
      const [telemetry, traces, spendSummary] = await Promise.all([
        api(`/projects/${projectId}/model-config/usage?limit=200`, { signal: request.controller.signal }),
        api(`/projects/${projectId}/execution-traces?limit=200`, { signal: request.controller.signal }),
        api(`/projects/${projectId}/model-config/spend-summary`, { signal: request.controller.signal }),
      ]);
      if (!isCurrentRequest()) return;
      if (
        !telemetry || typeof telemetry !== "object" || Array.isArray(telemetry)
        || !telemetry.summary || typeof telemetry.summary !== "object" || Array.isArray(telemetry.summary)
        || !Array.isArray(telemetry.recent) || telemetry.recent.some((item: unknown) => !item || typeof item !== "object" || Array.isArray(item))
        || !Array.isArray(traces) || traces.some((item: unknown) => !item || typeof item !== "object" || Array.isArray(item))
        || !spendSummary || typeof spendSummary !== "object" || Array.isArray(spendSummary)
        || spendSummary.schema_version !== "tidal-echo-spend-summary.v1"
        || typeof spendSummary.available !== "boolean"
        || !spendSummary.token_usage_summary || typeof spendSummary.token_usage_summary !== "object" || Array.isArray(spendSummary.token_usage_summary)
        || !["CONFIRMED", "UNKNOWN", "NOT_RECORDED"].includes(spendSummary.token_usage_summary.completeness)
        || spendSummary.token_usage_summary.scope !== "recorder_reported_known_recorded_subtotal_only"
        || !Number.isSafeInteger(spendSummary.token_usage_summary.usage_records) || spendSummary.token_usage_summary.usage_records < 0
        || !Number.isSafeInteger(spendSummary.token_usage_summary.unknown_usage_calls) || spendSummary.token_usage_summary.unknown_usage_calls < 0
        || ["prompt_tokens", "completion_tokens", "total_tokens"].some((key) =>
          !Number.isSafeInteger(spendSummary.token_usage_summary[key]) || spendSummary.token_usage_summary[key] < 0)
      ) throw new Error("Invalid model telemetry response");
      if (spendSummary.available && (
        spendSummary.currency !== "CNY"
        || ["limit_cny", "estimated_spend_cny", "reserved_spend_cny", "remaining_cny"].some((key) =>
          typeof spendSummary[key] !== "number" || !Number.isFinite(spendSummary[key]) || spendSummary[key] < 0)
        || !Number.isSafeInteger(spendSummary.unknown_usage_calls) || spendSummary.unknown_usage_calls < 0
        || !Number.isSafeInteger(spendSummary.in_flight_call_count) || spendSummary.in_flight_call_count < 0
        || typeof spendSummary.unknown_usage_reservation_held !== "boolean"
        || typeof spendSummary.previous_spend_reconciled !== "boolean"
        || typeof spendSummary.provider_account_limit_changed !== "boolean"
        || typeof spendSummary.price_schedule_fresh !== "boolean"
      )) throw new Error("Invalid spend summary response");
      const report = buildRealModelExecutionReport(projectId, telemetry, traces, spendSummary);
      const blob = new Blob([JSON.stringify(report, null, 2)], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `real-model-execution-report-${safeModelConfigProjectId(projectId)}-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(anchor); anchor.click(); anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      const tokenMessage = spendSummary.token_usage_summary.completeness === "UNKNOWN"
        ? "token 为已记录小计，完整性未知"
        : spendSummary.token_usage_summary.completeness === "CONFIRMED"
          ? "token 为已记录用量"
          : "暂无已记录 token";
      setMessage(spendSummary.available
        ? `真实模型运行报告已下载，${tokenMessage}；费用为本地估算与预留（不是供应商账单），未知用量继续占用额度，导出不授权后续请求。`
        : `真实模型运行报告已下载；费用闸门摘要不可用，${tokenMessage}，供应商账单仍未知。`);
    } catch {
      if (isCurrentRequest()) setError("无法导出真实模型运行报告。请检查服务连接后重试；未生成下载文件。");
    } finally {
      const current = isCurrentRequest();
      request.controller.abort();
      if (current) setSaving(false);
      if (reportController.current === request.controller) reportController.current = null;
    }
  }
  async function downloadEngineeringRoadmap() {
    const request = beginReportDownload();
    const projectId = request.projectId;
    const isCurrentRequest = () => isCurrentReportDownload(request);
    setSaving(true); setError(""); setMessage("");
    try {
      const [evaluation, traces] = await Promise.all([
        api(`/projects/${projectId}/long-form/evaluation`, { signal: request.controller.signal }),
        api(`/projects/${projectId}/execution-traces?limit=200`, { signal: request.controller.signal }),
      ]);
      if (!isCurrentRequest()) return;
      if (
        !evaluation || typeof evaluation !== "object" || Array.isArray(evaluation)
        || typeof evaluation.status !== "string"
        || !evaluation.summary || typeof evaluation.summary !== "object" || Array.isArray(evaluation.summary)
        || !evaluation.continuity || typeof evaluation.continuity !== "object" || Array.isArray(evaluation.continuity)
        || !Array.isArray(evaluation.continuity.timeline_errors)
        || !Array.isArray(evaluation.continuity.quality_errors)
        || !Array.isArray(traces) || traces.some((item: unknown) => !item || typeof item !== "object" || Array.isArray(item))
      ) throw new Error("Invalid engineering evidence response");
      const report = buildEngineeringRoadmapExport(projectId, evaluation, traces);
      const blob = new Blob([JSON.stringify(report, null, 2)], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `engineering-upgrade-evidence-${safeModelConfigProjectId(projectId)}-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(anchor); anchor.click(); anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setMessage("工程问题清单与升级路线图证据已下载。它仅整理当前评估与最多 200 条近期记录；P0-P3 分类和建议仍需人工分诊。");
    } catch {
      if (isCurrentRequest()) setError("无法导出工程升级证据。请检查服务连接后重试；未生成下载文件。");
    } finally {
      const current = isCurrentRequest();
      request.controller.abort();
      if (current) setSaving(false);
      if (reportController.current === request.controller) reportController.current = null;
    }
  }
  async function indexMemories(rebuild = false) {
    const lock = beginMemoryAction();
    if (!lock) return;
    const isCurrentAction = () => isCurrentMemoryAction(lock);
    setSaving(true); setError(""); setMessage("");
    try {
      const projectId = lock.projectId;
      const result = await api(`/projects/${projectId}/memory-embeddings/${rebuild ? "rebuild" : "index-missing"}`, { method: "POST" }) as any;
      if (!isCurrentAction()) return;
      setMessage(`索引完成：${result.indexed || 0} 条更新，${result.skipped || 0} 条跳过。`);
      const status = await api(`/projects/${projectId}/memory-embeddings/status`) as Config;
      if (isCurrentAction()) setIndexStatus(status);
    } catch (reason) {
      if (isCurrentAction()) setError(reason instanceof Error ? reason.message : "索引失败。");
    } finally {
      const current = isCurrentAction();
      if (memoryActionLock.current === lock) memoryActionLock.current = null;
      if (current) setSaving(false);
    }
  }
  if (loadedProjectId !== params.id || loading) return <LoadingState />;
  return <form className="form" onSubmit={save}><PageHeader title="模型与记忆检索" description="先保存模型设置，再手动进行一次受控连接测试。打开本页不会自动调用模型。" action={<button className="button" disabled={saving}><Save size={16} />保存</button>} />
    {error && <ErrorState message={error} retry={load} />}{message && <div className="success-state"><Check size={18} />{message}</div>}
    <section className={`model-connection-banner model-connection-${connection}`}><div className="model-connection-icon">{connection === "checking" ? <LoaderCircle size={18} className="model-check-spin" /> : connection === "ready" ? <CheckCircle2 size={18} /> : <CircleAlert size={18} />}</div><div><strong>{connection === "checking" ? "正在进行连接测试…" : connection === "ready" ? "模型连接正常" : connection === "missing" ? "还没有完成模型设置" : connection === "idle" ? "模型连接尚未测试" : "模型连接需要检查"}</strong><p>{connectionMessage || "连接测试只会在你手动点击后发送一次最小请求。"}</p>{!connectionTestUsed && requiresProviderCapConfirmation(config) && <label className="check-row"><input type="checkbox" checked={providerCapConfirmed} onChange={(event) => setProviderCapConfirmed(event.target.checked)} /><span>我已在供应商控制台设置不高于 ¥10 的消费限制并关闭自动充值。测试费用可能因供应商计价而异。</span></label>}</div><button type="button" className="button secondary" onClick={testGeneration} disabled={saving || connectionTestUsed || (requiresProviderCapConfirmation(config) && !providerCapConfirmed) || !config.credentials?.GENERATION?.configured || config.provider === "disabled" || !config.base_url || !(config.shared_model || config.writer_model)}><Zap size={15} />{connectionTestUsed ? "本配置已测试" : "发送一次连接测试"}</button></section>
    <div className={styles.columns}><SectionCard title="生成模型" description="配置 OpenAI 兼容服务地址、模型 ID 和本机加密凭据。"><div className="form-grid">
      <label className="field"><span>提供方</span><select value={config.provider} onChange={(e) => update("provider", e.target.value)}><option value="disabled">禁用</option><option value="openai_compatible">OpenAI 兼容</option></select></label>
      <label className="field"><span>Base URL</span><input value={config.base_url || ""} onChange={(e) => update("base_url", e.target.value)} placeholder="https://provider.example/v1" /></label>
      <label className="field"><span>统一模型模式</span><select value={String(config.single_model_mode)} onChange={(e) => update("single_model_mode", e.target.value === "true")}><option value="true">所有任务使用同一模型</option><option value="false">按任务分别配置</option></select></label>
      <label className="field"><span>共享模型名称</span><input value={config.shared_model || ""} onChange={(e) => update("shared_model", e.target.value)} placeholder="deepseek-v4-pro" /></label>
      <label className="field"><span>角色模型</span><input value={config.character_model || ""} onChange={(e) => update("character_model", e.target.value)} /></label>
      <label className="field"><span>世界模型</span><input value={config.world_model || ""} onChange={(e) => update("world_model", e.target.value)} /></label>
      <label className="field"><span>导演模型</span><input value={config.director_model || ""} onChange={(e) => update("director_model", e.target.value)} /></label>
      <label className="field"><span>写作模型</span><input value={config.writer_model || ""} onChange={(e) => update("writer_model", e.target.value)} /></label>
      <label className="field"><span>批评模型</span><input value={config.critic_model || ""} onChange={(e) => update("critic_model", e.target.value)} /></label>
      <label className="field"><span>修复模型</span><input value={config.repair_model || ""} onChange={(e) => update("repair_model", e.target.value)} /></label>
      <label className="field"><span>新生成密钥</span><input type="password" autoComplete="new-password" value={generationKey} onChange={(e) => setGenerationKey(e.target.value)} placeholder={config.credentials?.GENERATION?.configured ? `已配置 ${config.credentials.GENERATION.hint}` : "仅写入，不会回显"} /></label>
      <label className="field"><span>请求超时（秒）</span><input type="number" min="1" max="600" value={config.request_timeout_seconds} onChange={(e) => update("request_timeout_seconds", Number(e.target.value))} /></label>
      <label className="field"><span>失败重试次数</span><input type="number" min="0" max="3" value={config.max_retries} onChange={(e) => update("max_retries", Number(e.target.value))} /></label>
      <label className="field"><span>每分钟限流（0 为不限）</span><input type="number" min="0" value={config.rate_limit_per_minute} onChange={(e) => update("rate_limit_per_minute", Number(e.target.value))} /></label>
    </div><div className="button-row"><button className="button secondary" type="button" disabled={saving} onClick={applyOneModel}><WandSparkles size={16} />统一使用 DeepSeek</button><button className="button secondary" type="button" disabled={saving || connectionTestUsed || (requiresProviderCapConfirmation(config) && !providerCapConfirmed) || !config.credentials?.GENERATION?.configured || config.provider === "disabled" || !config.base_url || !(config.shared_model || config.writer_model)} onClick={testGeneration}><Zap size={16} />测试生成连接</button><button className="button secondary" type="button" disabled={saving} onClick={() => void downloadRealModelReport()}><Download size={16} />导出真实模型运行报告 JSON</button><button className="button secondary" type="button" disabled={saving} onClick={() => void downloadEngineeringRoadmap()}><Download size={16} />导出工程问题清单与路线图 JSON</button></div>{usage && <div className="gateway-usage"><div className="section-heading"><h3><Activity size={15} />模型调用统计</h3><span className="muted">仅显示调用元数据，不显示密钥和正文</span></div><div className="metric-grid">{Object.entries(usage.summary || {}).map(([role, item]: [string, any]) => <div key={role}><strong>{item.calls}</strong><span>{role} · 成功 {item.succeeded} · 失败 {item.failed + item.blocked} · 平均 {item.latency_ms_avg}ms</span></div>)}</div></div>}</SectionCard>
    <SectionCard title="角色记忆向量检索" description="默认保持确定性召回；启用混合模式后，向量结果只作为 RRF 候选排序。"><div className="form-grid">
      <label className="field"><span>记忆模式</span><select value={config.memory_retrieval_mode} onChange={(e) => update("memory_retrieval_mode", e.target.value)}><option value="DETERMINISTIC">确定性</option><option value="HYBRID_RRF">混合 RRF</option></select></label>
      <label className="field"><span>启用嵌入</span><select value={String(config.embedding_enabled)} onChange={(e) => update("embedding_enabled", e.target.value === "true")}><option value="false">否</option><option value="true">是</option></select></label>
      <label className="field"><span>连接来源</span><select value={String(config.embedding_use_main_connection)} onChange={(e) => update("embedding_use_main_connection", e.target.value === "true")}><option value="true">复用生成连接</option><option value="false">独立嵌入连接</option></select></label>
      {!config.embedding_use_main_connection && <><label className="field"><span>嵌入提供方</span><select value={config.embedding_provider || "openai_compatible"} onChange={(e) => update("embedding_provider", e.target.value)}><option value="openai_compatible">OpenAI 兼容</option></select></label><label className="field"><span>嵌入 Base URL</span><input value={config.embedding_base_url || ""} onChange={(e) => update("embedding_base_url", e.target.value)} /></label></>}
      <label className="field"><span>嵌入模型</span><input value={config.embedding_model || ""} onChange={(e) => update("embedding_model", e.target.value)} /></label>
      <label className="field"><span>向量维度</span><input type="number" min="1" value={config.embedding_dimension ?? ""} onChange={(e) => update("embedding_dimension", e.target.value)} /></label>
      {!config.embedding_use_main_connection && <label className="field"><span>新嵌入密钥</span><input type="password" autoComplete="new-password" value={embeddingKey} onChange={(e) => setEmbeddingKey(e.target.value)} placeholder={config.credentials?.EMBEDDING?.configured ? `已配置 ${config.credentials.EMBEDDING.hint}` : "仅写入，不会回显"} /></label>}
      <label className="field"><span>向量候选数</span><input type="number" min="1" value={config.memory_vector_top_k} onChange={(e) => update("memory_vector_top_k", Number(e.target.value))} /></label>
      <label className="field"><span>RRF 常量</span><input type="number" min="1" value={config.memory_rrf_k} onChange={(e) => update("memory_rrf_k", Number(e.target.value))} /></label>
      <label className="field"><span>向量搜索</span><select value={config.memory_vector_search_mode} onChange={(e) => update("memory_vector_search_mode", e.target.value)}><option value="EXACT">精确余弦（默认）</option><option value="ANN">ANN 候选加速</option></select></label>
      {config.memory_vector_search_mode === "ANN" && <><label className="field"><span>ANN ef_search</span><input type="number" min="10" max="1000" value={config.memory_ann_ef_search} onChange={(e) => update("memory_ann_ef_search", Number(e.target.value))} /></label><label className="field"><span>ANN 候选倍率</span><input type="number" min="1" max="32" value={config.memory_ann_candidate_multiplier} onChange={(e) => update("memory_ann_candidate_multiplier", Number(e.target.value))} /></label></>}
    </div><div className="button-row"><button className="button secondary" type="button" disabled={saving} onClick={testEmbedding}><Zap size={16} />测试嵌入连接</button><button className="button secondary" type="button" disabled={saving} onClick={() => indexMemories(false)}><Database size={16} />索引缺失记忆</button><button className="button secondary" type="button" disabled={saving} onClick={() => indexMemories(true)}><RotateCcw size={16} />重建索引</button></div>{indexStatus && <div className="metric-grid"><div><strong>{indexStatus.current_valid_memory_count}</strong><span>当前有效记忆</span></div><div><strong>{indexStatus.ready_count}</strong><span>已建立</span></div><div><strong>{indexStatus.missing_count}</strong><span>缺失</span></div><div><strong>{indexStatus.failed_count}</strong><span>失败</span></div><div><strong>{Math.round((indexStatus.coverage_ratio || 0) * 100)}%</strong><span>覆盖率</span></div><div><strong>{indexStatus.dimension || "-"}</strong><span>向量维度</span></div></div>}</SectionCard></div>
  </form>;
}
