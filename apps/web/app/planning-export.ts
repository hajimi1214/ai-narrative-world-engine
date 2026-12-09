export type PlanLike = object;

export function buildApprovedPlanExport(projectId: string, plan: PlanLike) {
  return {
    schema_version: "approved-story-plan.v1",
    exported_at: new Date().toISOString(),
    project_id: projectId,
    plan,
  };
}
