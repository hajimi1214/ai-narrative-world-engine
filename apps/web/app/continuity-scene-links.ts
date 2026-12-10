export type ContinuitySceneEvent = {
  eventType: string;
  sequence: number | null;
  ordinal: number | null;
  worldTime: string | null;
};

export function continuitySceneFocusKey(projectId: string, sceneId: string | null, retry: number): string {
  return JSON.stringify([projectId, sceneId, retry]);
}

const sceneIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;

export function validContinuitySceneId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const sceneId = value.trim();
  return sceneIdPattern.test(sceneId) ? sceneId : null;
}

export function continuitySceneIdFromSearchParam(value: unknown): string | null {
  if (Array.isArray(value)) return value.length === 1 ? validContinuitySceneId(value[0]) : null;
  return validContinuitySceneId(value);
}

export function continuitySceneHref(projectId: string, sceneId: unknown): string | null {
  const validSceneId = validContinuitySceneId(sceneId);
  return validSceneId
    ? `/projects/${projectId}/continuity?scene_id=${encodeURIComponent(validSceneId)}`
    : null;
}

function safeSequence(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function safeText(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text && text.length <= maxLength ? text : null;
}

export function continuityTimelineEventsForScene(value: unknown, sceneId: string): ContinuitySceneEvent[] {
  const validSceneId = validContinuitySceneId(sceneId);
  if (!validSceneId || !Array.isArray(value)) return [];

  return value.flatMap((item): ContinuitySceneEvent[] => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const event = item as Record<string, unknown>;
    if (event.scene_id !== validSceneId) return [];
    return [{
      eventType: safeText(event.event_type, 80) || "未知事件类型",
      sequence: safeSequence(event.sequence),
      ordinal: safeSequence(event.ordinal),
      worldTime: safeText(event.world_time, 80),
    }];
  });
}
