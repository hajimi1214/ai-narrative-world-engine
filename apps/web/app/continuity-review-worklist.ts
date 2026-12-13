export type ContinuityReviewStatus = "VERIFIED" | "NEEDS_REVISION" | "STILL_UNKNOWN";

export type ContinuityReviewItem = {
  id: string | null;
  chapterNumber: number | null;
  sceneId: string | null;
  sequence: number | null;
  timeStatus: "MISSING_OR_INVALID";
};

export type ContinuityReviewEntry = {
  status: ContinuityReviewStatus;
  note: string;
};

export type ContinuityReviewDocument = {
  schema_version: 1;
  project_id: string;
  items: Record<string, ContinuityReviewEntry>;
};

type WorldTimeCompleteness = { status: string; missing: unknown[] };
type ReadStorage = Pick<Storage, "getItem">;
type WriteStorage = Pick<Storage, "getItem" | "setItem">;

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function identifier(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function wholeNumber(value: unknown, minimum: number): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum ? value : null;
}

function validReviewId(id: string, projectId: string): boolean {
  const parts = id.split(":");
  return parts.length === 5 && parts[0] === "review" && parts[1] === encodeURIComponent(projectId)
    && Boolean(parts[2]) && Boolean(parts[4])
    && (parts[3] === "scene" || (parts[3] === "sequence" && /^\d+$/.test(parts[4]) && Number.isSafeInteger(Number(parts[4]))));
}

function reviewEntry(value: unknown): ContinuityReviewEntry {
  const entry = record(value);
  if (!entry || typeof entry.status !== "string" || !["VERIFIED", "NEEDS_REVISION", "STILL_UNKNOWN"].includes(entry.status)
    || typeof entry.note !== "string") {
    throw new Error("本机审读记录格式无效，请恢复存储后重试。");
  }
  return { status: entry.status as ContinuityReviewStatus, note: entry.note };
}

export function continuityReviewStorageKey(projectId: string): string {
  return `nwe-continuity-review:v1:${encodeURIComponent(projectId)}`;
}

export function buildContinuityReviewWorklist(
  projectId: string,
  snapshotId: unknown,
  publishedScenes: unknown,
  completeness: WorldTimeCompleteness | null | undefined,
): ContinuityReviewItem[] {
  if (completeness?.status !== "INCOMPLETE" || !Array.isArray(completeness.missing)) return [];
  const scenes = Array.isArray(publishedScenes) ? publishedScenes.map(record) : [];
  const snapshot = identifier(snapshotId);
  return completeness.missing.map((value): ContinuityReviewItem => {
    const missing = record(value);
    const sceneId = identifier(missing?.scene_id);
    const sequence = wholeNumber(missing?.sequence, 0);
    const source = scenes.find((scene) => sceneId && identifier(scene?.scene_id) === sceneId)
      ?? scenes.find((scene) => sequence !== null && wholeNumber(scene?.sequence, 0) === sequence);
    const chapterNumber = wholeNumber(missing?.chapter_number, 1) ?? wholeNumber(source?.chapter_number, 1);
    const id = projectId && snapshot && (sceneId || sequence !== null)
      ? `review:${encodeURIComponent(projectId)}:${encodeURIComponent(snapshot)}:${sceneId ? `scene:${encodeURIComponent(sceneId)}` : `sequence:${sequence}`}`
      : null;
    return { id, chapterNumber, sceneId, sequence, timeStatus: "MISSING_OR_INVALID" };
  });
}

export function parseContinuityReviewDocument(raw: string | null, projectId: string): ContinuityReviewDocument {
  if (raw === null) return { schema_version: 1, project_id: projectId, items: {} };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("本机审读记录格式无效，请恢复存储后重试。");
  }
  const document = record(value);
  const items = record(document?.items);
  if (!document || document.schema_version !== 1 || document.project_id !== projectId || !items) {
    throw new Error("本机审读记录格式无效，请恢复存储后重试。");
  }
  const entries = Object.entries(items).map(([id, value]) => {
    if (!validReviewId(id, projectId)) throw new Error("本机审读记录归属无效，请恢复存储后重试。");
    return [id, reviewEntry(value)] as const;
  });
  return { schema_version: 1, project_id: projectId, items: Object.fromEntries(entries) };
}

export function readContinuityReviewDocument(storage: ReadStorage, projectId: string): ContinuityReviewDocument {
  let raw: string | null;
  try {
    raw = storage.getItem(continuityReviewStorageKey(projectId));
  } catch {
    throw new Error("无法读取本机审读记录，请检查存储权限后重试。");
  }
  return parseContinuityReviewDocument(raw, projectId);
}

export function serializeContinuityReviewDocument(document: ContinuityReviewDocument): string {
  if (!record(document) || document.schema_version !== 1 || typeof document.project_id !== "string"
    || !record(document.items)) {
    throw new Error("本机审读记录格式无效，无法导出。");
  }
  const entries = Object.entries(document.items).map(([id, value]) => {
    if (!validReviewId(id, document.project_id)) throw new Error("本机审读记录归属无效，无法导出。");
    return [id, reviewEntry(value)] as const;
  });
  return JSON.stringify({
    schema_version: 1,
    project_id: document.project_id,
    items: Object.fromEntries(entries),
  }, null, 2);
}

export function saveContinuityReviewItem(
  storage: WriteStorage,
  projectId: string,
  item: ContinuityReviewItem,
  entry: ContinuityReviewEntry,
): ContinuityReviewDocument {
  if (!item.id || !validReviewId(item.id, projectId)) throw new Error("该条目缺少稳定定位，无法保存本机审读记录。");
  const review = reviewEntry(entry);
  const current = readContinuityReviewDocument(storage, projectId);
  const document: ContinuityReviewDocument = {
    schema_version: 1,
    project_id: projectId,
    items: { ...current.items, [item.id]: review },
  };
  try {
    storage.setItem(continuityReviewStorageKey(projectId), JSON.stringify(document));
  } catch {
    throw new Error("无法保存本机审读记录，当前编辑仍保留在本页，请重试。");
  }
  return document;
}
