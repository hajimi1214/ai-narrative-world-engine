type PlanningEditorState = {
  plan?: { macro_plan?: unknown } | null;
  form?: unknown;
  premise?: unknown;
  volume?: unknown;
  arc?: unknown;
  chapter?: unknown;
};

export function planningEditorSnapshot(view: string, state: PlanningEditorState): string {
  if (view === "setup") return JSON.stringify({ form: state.form, premise: state.premise });
  if (view === "macro") return JSON.stringify(state.plan?.macro_plan ?? {});
  if (view === "volume") return JSON.stringify(state.volume ?? null);
  if (view === "arc") return JSON.stringify(state.arc ?? null);
  if (view === "chapter") return JSON.stringify(state.chapter ?? null);
  return "";
}
