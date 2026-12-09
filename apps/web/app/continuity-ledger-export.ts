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

export function buildContinuityLedgerExport(projectId: string, events: unknown[], entries: unknown[]) {
  return {
    schema_version: "narrative-ledger-export.v1",
    exported_at: new Date().toISOString(),
    project_id: projectId,
    consistency: "independent_api_reads",
    timeline: {
      active_only: false,
      event_count: events.length,
      events,
    },
    foreshadowings: {
      count: entries.length,
      entries,
    },
  };
}
