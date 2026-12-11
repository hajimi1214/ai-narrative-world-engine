export type DraftChange = { kind: "same" | "removed" | "added"; text: string };

/** Produce a compact line-level diff; cap quadratic work for very long chapters. */
export function compareDraftLines(oldText: string, newText: string, maxCells = 180_000): DraftChange[] {
  const oldLines = oldText.replace(/\r\n?/g, "\n").split("\n");
  const newLines = newText.replace(/\r\n?/g, "\n").split("\n");
  let start = 0;
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) start += 1;
  if (start === oldLines.length && start === newLines.length) return [{ kind: "same", text: oldLines.join("\n") }];
  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (oldEnd > start && newEnd > start && oldLines[oldEnd - 1] === newLines[newEnd - 1]) { oldEnd -= 1; newEnd -= 1; }
  const oldChanged = oldLines.slice(start, oldEnd);
  const newChanged = newLines.slice(start, newEnd);
  const changes: DraftChange[] = start ? [{ kind: "same", text: oldLines.slice(0, start).join("\n") }] : [];
  if (oldChanged.length * newChanged.length > maxCells) {
    changes.push({ kind: "removed", text: oldChanged.join("\n") }, { kind: "added", text: newChanged.join("\n") });
    if (oldEnd < oldLines.length) changes.push({ kind: "same", text: oldLines.slice(oldEnd).join("\n") });
    return changes;
  }
  if (!oldChanged.length && newChanged.length) changes.push({ kind: "added", text: newChanged.join("\n") });
  else if (!newChanged.length && oldChanged.length) changes.push({ kind: "removed", text: oldChanged.join("\n") });
  if (!oldChanged.length || !newChanged.length) {
    if (oldEnd < oldLines.length) changes.push({ kind: "same", text: oldLines.slice(oldEnd).join("\n") });
    return changes;
  }
  const columns = newChanged.length + 1;
  const table = new Uint32Array((oldChanged.length + 1) * columns);
  for (let i = oldChanged.length - 1; i >= 0; i -= 1) for (let j = newChanged.length - 1; j >= 0; j -= 1) {
    const at = i * columns + j;
    table[at] = oldChanged[i] === newChanged[j] ? table[(i + 1) * columns + j + 1] + 1 : Math.max(table[(i + 1) * columns + j], table[i * columns + j + 1]);
  }
  let i = 0;
  let j = 0;
  while (i < oldChanged.length || j < newChanged.length) {
    let kind: DraftChange["kind"];
    let text: string;
    if (i < oldChanged.length && j < newChanged.length && oldChanged[i] === newChanged[j]) { kind = "same"; text = oldChanged[i]; i += 1; j += 1; }
    else if (i < oldChanged.length && (j >= newChanged.length || table[(i + 1) * columns + j] >= table[i * columns + j + 1])) { kind = "removed"; text = oldChanged[i++]; }
    else { kind = "added"; text = newChanged[j++]; }
    const previous = changes[changes.length - 1];
    if (previous?.kind === kind) previous.text += `\n${text}`;
    else changes.push({ kind, text });
  }
  if (oldEnd < oldLines.length) changes.push({ kind: "same", text: oldLines.slice(oldEnd).join("\n") });
  return changes;
}
