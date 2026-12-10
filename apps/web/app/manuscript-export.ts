export type ManuscriptExportBlocker = { chapterNumber: number; reasons: string[]; planningIssue: boolean };

const chapterReasonLabels: Record<string, string> = {
  CHAPTER_MISSING: "缺少章节正文",
  CHAPTER_DUPLICATE: "章节记录重复",
  CHAPTER_CONTENT_EMPTY: "正文为空",
  CURRENT_DRAFT_MISSING: "缺少当前工作稿",
  CURRENT_DRAFT_MISMATCH: "当前工作稿与正式正文不一致",
  CURRENT_PASS_ASSESSMENT_MISSING: "缺少当前通过的质量审校",
  CURRENT_PASS_ASSESSMENT_MISMATCH: "质量审校与当前稿件不一致",
  CURRENT_PASS_ASSESSMENT_STALE: "质量审校已过期",
  CURRENT_PASS_ASSESSMENT_INVALID: "质量审校记录无效",
  PLAN_CHAPTER_MISSING: "缺少已审批的章节任务",
  CHAPTER_OUT_OF_RANGE: "章节超出全书规划范围",
};

export function normalizeManuscriptExportBlockers(status: number, detail: unknown): ManuscriptExportBlocker[] | null {
  if (status !== 409 || !detail || typeof detail !== "object" || Array.isArray(detail)) return null;
  const payload = detail as Record<string, unknown>;
  if (payload.code !== "MANUSCRIPT_INCOMPLETE") return null;
  if (!Array.isArray(payload.chapters)) return [];

  const blockers = new Map<number, { reasons: Set<string>; planningIssue: boolean }>();
  for (const item of payload.chapters.slice(0, 1000)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const chapter = item as Record<string, unknown>;
    const number = chapter.chapter_number;
    if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1) continue;

    let blocker = blockers.get(number);
    if (!blocker) {
      if (blockers.size >= 100) continue;
      blocker = { reasons: new Set<string>(), planningIssue: false };
      blockers.set(number, blocker);
    }

    const values = Array.isArray(chapter.reasons) ? chapter.reasons : [];
    blocker.planningIssue ||= values.includes("PLAN_CHAPTER_MISSING") || values.includes("CHAPTER_OUT_OF_RANGE");
    const { reasons } = blocker;
    if (!values.length && !reasons.size) reasons.add("未满足完整导出条件");
    for (const reason of values.slice(0, 100)) {
      const label = typeof reason === "string" && Object.prototype.hasOwnProperty.call(chapterReasonLabels, reason)
        ? chapterReasonLabels[reason]
        : "未满足完整导出条件";
      if (reasons.has(label)) continue;
      if (reasons.size >= 9) {
        reasons.add("还有未展示的检查项");
        break;
      }
      reasons.add(label);
    }
    if (values.length > 100 && reasons.size < 10) reasons.add("还有未展示的检查项");
  }

  return Array.from(blockers.entries())
    .sort(([left], [right]) => left - right)
    .map(([chapterNumber, blocker]) => ({ chapterNumber, reasons: Array.from(blocker.reasons), planningIssue: blocker.planningIssue }));
}
