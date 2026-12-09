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
