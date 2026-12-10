export type TimelineErrorSummaryItem = {
  label: string;
  sceneId: string | null;
  sequence: number | null;
};

export type TimelineErrorSummary = {
  total: number;
  items: TimelineErrorSummaryItem[];
  remaining: number;
};

const labels: Record<string, string> = {
  TIMELINE_SEQUENCE_INVALID: "正式场景顺序重复或倒置",
  TIMELINE_ORDER_INVALID: "世界时间先后倒置",
  LOCATION_CONFLICT: "同一时间的人物地点存在冲突",
};

const maxItems = 50;

function safeSceneId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const sceneId = value.trim();
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(sceneId) ? sceneId : null;
}

export function summarizeTimelineErrors(value: unknown): TimelineErrorSummary {
  const errors = Array.isArray(value) ? value : [];
  const items: TimelineErrorSummaryItem[] = [];
  let total = 0;
  for (const item of errors) {
    const error = item && typeof item === "object" && !Array.isArray(item)
      ? item as Record<string, unknown>
      : {};
    const code = typeof error.code === "string" ? error.code.trim() : "";
    if (!code) continue;
    total += 1;
    if (items.length >= maxItems) continue;
    const sequence = error.sequence;
    items.push({
      label: labels[code] || "未分类的正式时间线错误",
      sceneId: safeSceneId(error.scene_id),
      sequence: typeof sequence === "number" && Number.isSafeInteger(sequence) ? sequence : null,
    });
  }
  return { total, items, remaining: Math.max(0, total - items.length) };
}
