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
  const eventCount = activeEvents.length;
  const eventsWithWorldTime = activeEvents.filter((event) => (
    typeof event.world_time === "string"
    && event.world_time.trim().length > 0
    && Number.isFinite(Date.parse(event.world_time.trim()))
  )).length;
  const eventsMissingWorldTime = eventCount - eventsWithWorldTime;

  return {
    scope: "active_timeline_events_only",
    count_unit: "ledger_events",
    status: eventCount === 0 ? "UNVERIFIABLE" as const : eventsMissingWorldTime === 0 ? "COMPLETE" as const : "INCOMPLETE" as const,
    event_count: eventCount,
    events_with_world_time: eventsWithWorldTime,
    events_missing_world_time: eventsMissingWorldTime,
    coverage_percent: eventCount === 0 ? null : Math.round(eventsWithWorldTime / eventCount * 100),
    semantics: "Counts active ledger events, not scenes. Field coverage does not establish temporal ordering or whole-book continuity.",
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
