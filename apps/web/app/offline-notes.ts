export type OfflineNote = { title: string; body: string };
export type ParsedOfflineNote = OfflineNote & { saved_at: string };
export type OfflineTextFile = { name: string; size: number; arrayBuffer(): Promise<ArrayBuffer> };

const schemaVersion = "offline-note.v1";
const maxImportBytes = 1024 * 1024;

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

export function offlineNoteMarkdown(note: OfflineNote, savedAt?: string) {
  const document = `# ${note.title}\n\n${note.body}`;
  if (!savedAt || !Number.isFinite(Date.parse(savedAt))) return document;
  return `${document}\n\n---\n\n本机保存时间：${new Date(savedAt).toLocaleString("zh-CN")}`;
}

export function offlineNoteCharacterCount(body: string) {
  return Array.from(body).length;
}

export async function readOfflineNoteFile(file: OfflineTextFile): Promise<OfflineNote> {
  const fileName = file.name.split(/[\\/]/).pop() || "";
  const extension = fileName.toLowerCase().slice(fileName.lastIndexOf("."));
  if (extension !== ".txt" && extension !== ".json") throw new Error("只能导入 .txt 或 .json 文件。");
  if (!Number.isSafeInteger(file.size) || file.size < 0 || file.size > maxImportBytes) throw new Error("导入文件不能超过 1 MiB。");

  let raw: string;
  try {
    raw = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
  } catch {
    throw new Error("导入文件不是有效的 UTF-8 文本，请另存为 UTF-8 后重试。");
  }
  if (extension === ".json") {
    const parsed = parseOfflineNote(raw);
    if (!parsed) throw new Error("JSON 不是有效的离线便笺备份，未导入。");
    return { title: parsed.title, body: parsed.body };
  }

  if (!raw.trim()) throw new Error("TXT 内容为空，未导入。");

  return { title: fileName.slice(0, -4).trim() || "写作便笺", body: raw };
}
