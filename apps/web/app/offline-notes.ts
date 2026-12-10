export type OfflineNote = { title: string; body: string };
export type ParsedOfflineNote = OfflineNote & { saved_at: string };

const schemaVersion = "offline-note.v1";

export function offlineNoteKey(projectId: string) {
  return `nwe-offline-note:v1:${projectId}`;
}

export function parseOfflineNote(raw: string | null): ParsedOfflineNote | null {
  if (raw === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }

  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }

  const record = value as Record<string, unknown>;
  if (record.schema_version !== schemaVersion || typeof record.title !== "string" || typeof record.body !== "string" || typeof record.saved_at !== "string" || !Number.isFinite(Date.parse(record.saved_at))) {
    return null;
  }

  return { title: record.title, body: record.body, saved_at: record.saved_at };
}

export function serializeOfflineNote(note: OfflineNote, savedAt = new Date().toISOString()) {
  return JSON.stringify({
    schema_version: schemaVersion,
    title: note.title,
    body: note.body,
    saved_at: savedAt,
  });
}

export function offlineNoteText(note: OfflineNote) {
  return `${note.title}\n\n${note.body}`;
}
