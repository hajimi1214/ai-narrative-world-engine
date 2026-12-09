const reasonLabels: Record<string, string> = {
  QUALITY_ASSESSMENT_INTEGRITY_INVALID: "审校记录校验失败。",
  QUALITY_CURRENT_CONTENT_CHANGED: "当前工作稿已变化。",
  QUALITY_CRITIC_ROUTE_CHANGED: "审校模型设置已变化。",
  QUALITY_NOT_ASSESSED: "当前工作稿尚未完成质量审校。",
  QUALITY_SOURCE_CHANGED: "正文、写作上下文或质量规则已变化。",
  QUALITY_WRITER_DRAFT_REQUIRED: "当前章节没有可审校的工作稿。",
  QUALITY_WRITER_WORD_COUNT_OUT_OF_RANGE: "正文长度不再符合章节字数要求。",
  WRITER_SOURCE_CHANGED: "写作上下文已变化。",
};

const componentLabels: Record<string, string> = {
  author_guidance: "作者指导",
  chapter: "章节信息",
  character_voice_profiles: "人物声音设定",
  entity_labels: "世界实体名称",
  fingerprints: "上下文指纹",
  formal_history: "正式剧情历史",
  literary_experiment: "文学实验设置",
  planning_task: "章节规划任务",
  pov_subjective_context: "视角可知信息",
  renderable_source_refs: "可用证据引用",
  rendering_contract: "字数与写作要求",
  source_manifest: "正文来源记录",
  writing_rules: "写作规则",
};

const asSafeLabels = (values: unknown, labels: Record<string, string>) => {
  if (!Array.isArray(values)) return [];
  return Array.from(new Set(values.filter((value): value is string => typeof value === "string").map((value) => labels[value] || "上下文已变化")));
};

export function qualityFreshnessDetails(reasons: unknown, components: unknown): string[] {
  const reasonDetails = asSafeLabels(reasons, reasonLabels);
  const componentDetails = asSafeLabels(components, componentLabels);
  const details = [...reasonDetails, ...(componentDetails.length ? [`变化项目：${componentDetails.join("、")}`] : [])];
  return details.length ? Array.from(new Set(details)) : ["章节或审校上下文已变化。"];
}
