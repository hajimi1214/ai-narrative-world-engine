export type VolumePlanDraft = {
  goal: string;
  conflict: string;
  closingState: string;
};

export type VolumePlanCheckpointKey = {
  run_id: string;
  source_snapshot_id: string;
  next_volume_id: string;
};

export function volumePlanDraftStorageKey(
  projectId: string,
  volumeId: string,
  checkpoint: VolumePlanCheckpointKey | null | undefined,
) {
  const identity = [
    projectId,
    volumeId,
    checkpoint?.run_id,
    checkpoint?.source_snapshot_id,
    checkpoint?.next_volume_id,
  ];
  if (identity.some((value) => typeof value !== "string" || !value)) return null;
  return `volume-plan-draft:${JSON.stringify(identity)}`;
}

export function parseVolumePlanDraft(value: string | null): VolumePlanDraft | null {
  if (!value) return null;
  try {
    const draft: unknown = JSON.parse(value);
    if (!draft || typeof draft !== "object" || Array.isArray(draft)) return null;
    const fields = draft as Record<string, unknown>;
    if (
      typeof fields.goal !== "string"
      || typeof fields.conflict !== "string"
      || typeof fields.closingState !== "string"
    ) return null;
    return { goal: fields.goal, conflict: fields.conflict, closingState: fields.closingState };
  } catch {
    return null;
  }
}
