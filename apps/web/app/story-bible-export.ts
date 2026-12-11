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

function markdownValue(value: unknown) {
  const raw = typeof value === "string" ? value : value == null ? "未提供" : JSON.stringify(value) ?? String(value);
  return `\`${raw.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/`/g, "&#96;").replace(/[\r\n]+/g, " ↵ ")}\``;
}

function markdownRecords(title: string, rows: unknown, fields: readonly string[], labelField: string) {
  const records = Array.isArray(rows) ? rows.filter(isRecord) : [];
  return [
    `## ${title}`,
    "",
    ...(records.length
      ? records.flatMap((record) => {
        const label = record[labelField] ?? record.id;
        const lines = [`### ${markdownValue(label)}`, ""];
        for (const field of fields) {
          if (Object.prototype.hasOwnProperty.call(record, field)) {
            lines.push(`- ${markdownValue(field)}：${markdownValue(record[field])}`);
          }
        }
        return [...lines, ""];
      })
      : ["- 无记录", ""]),
  ].join("\n");
}

export function storyBibleExportMarkdown(report: unknown) {
  const value = isRecord(report) ? report : {};
  return [
    "# 人物与世界设定集",
    "",
    `- 项目 ID：${markdownValue(value.project_id)}`,
    `- 导出时间：${markdownValue(value.exported_at)}`,
    "",
    markdownRecords("人物档案", value.characters, characterFields, "name"),
    markdownRecords("世界实体", value.world_entities, worldEntityFields, "name"),
    markdownRecords("已核实事实", value.canon_facts, canonFactFields, "proposition"),
    markdownRecords("剧情线程", value.story_threads, storyThreadFields, "title"),
  ].join("\n");
}
