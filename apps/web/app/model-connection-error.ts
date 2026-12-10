const safeErrorCodes = new Set([
  "MODEL_AUTH_FAILED",
  "MODEL_RATE_LIMITED",
  "MODEL_TIMEOUT",
  "MODEL_PROVIDER_NOT_CONFIGURED",
  "MODEL_PROVIDER_UNSUPPORTED",
  "MODEL_CREDENTIAL_VAULT_NOT_CONFIGURED",
  "MODEL_CREDENTIAL_INVALID",
  "MODEL_UPSTREAM_ERROR",
  "MODEL_OUTPUT_INVALID",
  "COST_BUDGET_EXCEEDED",
]);

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function safeIdentifier(value: unknown, maxLength: number): string | undefined {
  return typeof value === "string"
    && value.length > 0
    && value.length <= maxLength
    && /^[A-Za-z0-9._:-]+$/.test(value)
    ? value
    : undefined;
}

export function modelConnectionFailureDiagnostic(detail: unknown): string {
  const payload = record(detail);
  const error = record(payload?.detail);
  const code = typeof error?.code === "string" && safeErrorCodes.has(error.code)
    ? error.code
    : undefined;
  const statusValue = error?.upstream_status;
  const upstreamStatus = typeof statusValue === "number"
    && Number.isInteger(statusValue)
    && statusValue >= 100
    && statusValue <= 599
    ? statusValue
    : undefined;
  const providerErrorCode = safeIdentifier(error?.provider_error_code, 120);
  const requestId = safeIdentifier(error?.request_id, 160);
  const latencyValue = error?.latency_ms;
  const latencyMs = typeof latencyValue === "number"
    && Number.isSafeInteger(latencyValue)
    && latencyValue >= 0
    && latencyValue <= 3_600_000
    ? latencyValue
    : undefined;

  const guidance = code === "MODEL_AUTH_FAILED"
    ? "请检查本机保存的密钥是否有效、账号是否有该模型权限，以及 Base URL 是否正确。"
    : code === "MODEL_RATE_LIMITED"
      ? "服务商暂时限流；连接测试不会自动重试。"
      : "请核对模型服务配置，并依据以下安全诊断排查。";
  const metadata = [
    code,
    upstreamStatus === undefined ? undefined : `HTTP ${upstreamStatus}`,
    providerErrorCode ? `供应商代码 ${providerErrorCode}` : undefined,
    requestId ? `Request ID ${requestId}` : undefined,
    latencyMs === undefined ? undefined : `${latencyMs}ms`,
  ].filter(Boolean);

  return metadata.length ? `${guidance} ${metadata.join(" · ")}` : guidance;
}
