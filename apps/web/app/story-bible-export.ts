type RecordValue = Record<string, unknown>;

const characterFields = [
  "id", "name", "profile", "personality", "core_values", "boundaries", "goals", "current_state",
  "physical_state", "emotional_state", "abilities", "voice_profile", "relationships", "secrets",
  "narrative_relevance", "active",
] as const;
const worldEntityFields = ["id", "entity_type", "name", "profile", "active"] as const;
const canonFactFields = ["id", "fact_type", "proposition", "data", "locked"] as const;
const storyThreadFields = ["id", "title", "type", "status", "weight", "goal", "progress", "state"] as const;

function isRecord(value: unknown): value is RecordValue {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function selectFields<T extends string>(records: unknown[], fields: readonly T[]) {
  return records.filter(isRecord).map((record) => Object.fromEntries(
    fields.filter((field) => Object.prototype.hasOwnProperty.call(record, field)).map((field) => [field, record[field]]),
  )).sort((left, right) => {
    const leftId = String(left.id ?? "");
    const rightId = String(right.id ?? "");
    return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
  });
}

export function buildStoryBibleExport(
  projectId: string,
  characters: unknown[],
  worldEntities: unknown[],
  canonFacts: unknown[],
  storyThreads: unknown[],
) {
  return {
    schema_version: "story-bible.v1",
    exported_at: new Date().toISOString(),
    project_id: projectId,
    characters: selectFields(characters, characterFields),
    world_entities: selectFields(worldEntities, worldEntityFields),
    canon_facts: selectFields(canonFacts, canonFactFields),
    story_threads: selectFields(storyThreads, storyThreadFields),
  };
}
