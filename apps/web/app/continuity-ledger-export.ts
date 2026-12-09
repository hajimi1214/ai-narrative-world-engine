type PublishedSceneWorldTimeEvidence = {
  chapter_number?: number;
  sequence?: number;
  scene_id?: string;
};

export function summarizePublishedSceneWorldTime(scenes: unknown, declaredCount: unknown) {
  const rows = Array.isArray(scenes) ? scenes : [];
  const missing: PublishedSceneWorldTimeEvidence[] = [];
  let withWorldTime = 0;

  for (const value of rows) {
    const row = value && typeof value === "object" ? value as Record<string, unknown> : {};
    const worldTime = row.world_time;
    if (typeof worldTime === "string" && worldTime.trim() && Number.isFinite(Date.parse(worldTime.trim()))) {
      withWorldTime += 1;
      continue;
    }

    missing.push({
      ...(typeof row.chapter_number === "number" ? { chapter_number: row.chapter_number } : {}),
      ...(typeof row.sequence === "number" ? { sequence: row.sequence } : {}),
      ...(typeof row.scene_id === "string" ? { scene_id: row.scene_id } : {}),
    });
  }

  const total = rows.length;
  if (!Array.isArray(scenes) || !Number.isSafeInteger(declaredCount) || (declaredCount as number) < 0 || total !== declaredCount) {
    return { status: "UNVERIFIABLE" as const, reason: "COUNT_MISMATCH" as const, total, withWorldTime, missing };
  }
  if (total === 0) {
    return { status: "UNVERIFIABLE" as const, reason: "NO_SCENES" as const, total, withWorldTime, missing };
  }

  const coveragePercent = Math.round(withWorldTime / total * 100);
  return {
    status: missing.length ? "INCOMPLETE" as const : "COMPLETE" as const,
    total,
    withWorldTime,
    missing,
    coveragePercent,
  };
}

function summarizeActiveTimelineWorldTime(events: unknown[]) {
  const activeEvents = events.filter((value) => (
    value !== null && typeof value === "object" && (value as Record<string, unknown>).active === true
  )) as Array<Record<string, unknown>>;
  const sceneTimelineEvents = activeEvents.filter((event) => (
    event.event_type === "SCENE_OCCURRED" || event.event_type === "STATE_CHANGE"
  ));
  const eventCount = sceneTimelineEvents.length;
  const eventsWithWorldTime = sceneTimelineEvents.filter((event) => (
    typeof event.world_time === "string"
    && event.world_time.trim().length > 0
    && Number.isFinite(Date.parse(event.world_time.trim()))
  )).length;
  const eventsMissingWorldTime = eventCount - eventsWithWorldTime;

  return {
    scope: "active_scene_timeline_events",
    count_unit: "scene_timeline_ledger_events",
    status: eventCount === 0 ? "UNVERIFIABLE" as const : eventsMissingWorldTime === 0 ? "COMPLETE" as const : "INCOMPLETE" as const,
    active_scene_timeline_event_count: eventCount,
    active_non_scene_event_count: activeEvents.length - eventCount,
    events_with_world_time: eventsWithWorldTime,
    events_missing_world_time: eventsMissingWorldTime,
    coverage_percent: eventCount === 0 ? null : Math.round(eventsWithWorldTime / eventCount * 100),
    semantics: "仅统计 active=true 且类型为 SCENE_OCCURRED 或 STATE_CHANGE 的场景时间线事件；RETCON_APPLIED、REPLAY_COMMITTED 等其他活动账本事件单列且不适用世界时间。此字段覆盖不代表场景数量、时间顺序或整书连续性验收通过。",
  };
}

export function buildContinuityLedgerExport(projectId: string, events: unknown[], entries: unknown[]) {
  return {
    schema_version: "narrative-ledger-export.v1",
    exported_at: new Date().toISOString(),
    project_id: projectId,
    consistency: "independent_api_reads",
    timeline: {
      active_only: false,
      event_count: events.length,
      world_time_coverage: summarizeActiveTimelineWorldTime(events),
      events,
    },
    foreshadowings: {
      count: entries.length,
      entries,
    },
  };
}
