export type PlanLike = object;

export function buildApprovedPlanExport(projectId: string, plan: PlanLike) {
  return {
    schema_version: "approved-story-plan.v1",
    exported_at: new Date().toISOString(),
    project_id: projectId,
    plan,
  };
}

type PlanningRecord = Record<string, unknown>;
type MarkdownPlan = {
  version?: unknown;
  status?: unknown;
  premise?: unknown;
  framing?: PlanningRecord;
  macro_plan?: PlanningRecord;
  volumes?: PlanningRecord[];
  arcs?: PlanningRecord[];
  chapters?: PlanningRecord[];
};

const planningFieldLabels: Record<string, string> = {
  premise: "故事种子", inspiration: "灵感", genre: "题材", audience: "目标读者", target_chapters: "目标章节数",
  target_words_per_chapter: "每章目标字数", pov: "叙事视角", ending_known: "结局已确定",
  tone: "文风", style_samples: "文风样本", forbidden_content: "禁止内容",
  logline: "一句话方案", story_engine: "故事驱动", core_conflict: "核心冲突",
  long_term_opposition: "长期对立", protagonist_endpoint: "主角终点", antagonist_goal: "对手目标",
  first_thirty_chapter_promise: "前期承诺", mid_late_turn: "中后期转折", ending_payoff: "结局兑现",
  summary: "摘要", theme: "主题", core_question: "核心问题", major_conflict: "主要冲突",
  start_state: "起点状态", end_state: "终点状态", main_thread: "主线", ending_turn: "结尾转折",
  foreshadowing: "伏笔与回收", start_chapter: "起始章节", end_chapter: "结束章节",
  arc_numbers: "故事弧编号", turning_points: "转折点", goal: "目标", thread_refs: "线程引用",
  objective: "章节目标", conflict: "章节冲突", status: "状态", locked: "已锁定",
  pov_character_ref: "视角角色", must_events: "必须事件", forbidden_events: "禁止事件",
  allowed_reveals: "允许揭示", forbidden_reveals: "禁止揭示", scene_beats: "场景节拍",
};

function planningMarkdownText(value: unknown): string {
  const raw = typeof value === "string" ? value : JSON.stringify(value) ?? "";
  return raw.replace(/\s+/g, " ").trim()
    .replace(/[\u0021-\u002f\u003a-\u0040\u005b-\u0060\u007b-\u007e]/g, "\\$&");
}

function planningMarkdownFields(record: PlanningRecord = {}, omit: string[] = []) {
  return Object.entries(record)
    .filter(([key, value]) => !omit.includes(key) && value != null && value !== ""
      && (!Array.isArray(value) || value.length > 0))
    .map(([key, value]) => `- **${planningMarkdownText(planningFieldLabels[key] || key)}** ${planningMarkdownText(value)}`);
}

export function buildApprovedPlanMarkdown(projectId: string, plan: PlanLike): string {
  const value = plan as MarkdownPlan;
  const volumes = value.volumes || [];
  const arcs = value.arcs || [];
  const chapters = value.chapters || [];
  const volumeNumbers = Array.from(new Set([
    ...volumes.map((volume) => volume.number),
    ...arcs.map((arc) => arc.volume_number),
    ...chapters.map((chapter) => chapter.volume_number),
  ])).sort((left, right) => Number(left) - Number(right));
  const output = [
    `# 第 ${planningMarkdownText(value.version)} 版整本规划`, "",
    `- **项目 ID** ${planningMarkdownText(projectId)}`,
    `- **规划状态** ${planningMarkdownText(value.status)}`, "",
    "## 整本方向", "",
    ...planningMarkdownFields({ premise: value.premise }),
    ...planningMarkdownFields(value.macro_plan), "",
    "## 创作边界", "",
    ...planningMarkdownFields(value.framing), "",
  ];
  for (const volumeNumber of volumeNumbers) {
    const volume = volumes.find((item) => item.number === volumeNumber);
    const volumeArcs = arcs.filter((item) => item.volume_number === volumeNumber);
    const volumeChapters = chapters.filter((item) => item.volume_number === volumeNumber);
    output.push(
      `## ${volumeNumber == null ? "未分卷" : `第 ${planningMarkdownText(volumeNumber)} 卷`}${volume?.title ? ` · ${planningMarkdownText(volume.title)}` : ""}`, "",
      ...planningMarkdownFields(volume, ["id", "number", "title"]), "",
    );
    const arcNumbers = Array.from(new Set([
      ...volumeArcs.map((arc) => arc.number),
      ...volumeChapters.map((chapter) => chapter.arc_number),
    ])).sort((left, right) => Number(left) - Number(right));
    for (const arcNumber of arcNumbers) {
      const arc = volumeArcs.find((item) => item.number === arcNumber);
      output.push(
        `### ${arcNumber == null ? "未分配故事弧" : `故事弧 ${planningMarkdownText(arcNumber)}`}${arc?.title ? ` · ${planningMarkdownText(arc.title)}` : ""}`, "",
        ...planningMarkdownFields(arc, ["id", "number", "volume_number", "title"]), "",
      );
      for (const chapter of volumeChapters.filter((item) => item.arc_number === arcNumber).sort((left, right) => Number(left.number) - Number(right.number))) {
        output.push(
          `#### 第 ${planningMarkdownText(chapter.number)} 章${chapter.title ? ` · ${planningMarkdownText(chapter.title)}` : ""}`, "",
          ...planningMarkdownFields(chapter, ["id", "number", "volume_number", "arc_number", "title"]), "",
        );
      }
    }
  }
  return `${output.join("\n").trimEnd()}\n`;
}
