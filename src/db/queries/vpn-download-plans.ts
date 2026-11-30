import type { ChapterDownloadJob } from "../../lib/tasks/chapter-download";
import type { VpnDownloadPlan } from "../../lib/tasks/vpn-download-types";
import { invokeDbMutation, invokeDbQuery } from "../ipc";

export interface VpnDownloadPlanUpdateOptions {
  restartPassRangeId: string;
}

export async function readVpnDownloadPlan(
  id: string,
): Promise<VpnDownloadPlan | undefined> {
  const plan = await invokeDbQuery<VpnDownloadPlan | null>("db_vpn_plan_read", {
    id,
  });
  return plan ?? undefined;
}

export async function createVpnDownloadPlan(
  plan: VpnDownloadPlan,
  jobs: readonly ChapterDownloadJob[],
): Promise<void> {
  await invokeDbMutation("db_vpn_plan_create", {
    plan,
    jobs,
  });
}

export async function listVpnDownloadPlans(): Promise<VpnDownloadPlan[]> {
  return invokeDbQuery<VpnDownloadPlan[]>("db_vpn_plan_list");
}

export async function getVpnDownloadRangeJobs(
  planId: string,
  rangeId: string,
): Promise<ChapterDownloadJob[]> {
  return invokeDbQuery<ChapterDownloadJob[]>("db_vpn_plan_get_range_jobs", {
    planId,
    rangeId,
  });
}

export async function updateVpnDownloadPlan(
  plan: VpnDownloadPlan,
  expectedRevision: number,
  options?: VpnDownloadPlanUpdateOptions,
): Promise<VpnDownloadPlan> {
  return invokeDbMutation<VpnDownloadPlan>("db_vpn_plan_update", {
    plan,
    expectedRevision,
    restartPassRangeId: options?.restartPassRangeId ?? null,
  });
}

export async function settleVpnDownloadChapter(
  planId: string,
  rangeId: string,
  chapterId: number,
  expectedGeneration: number,
): Promise<VpnDownloadPlan> {
  return invokeDbMutation<VpnDownloadPlan>("db_vpn_plan_settle_chapter", {
    planId,
    rangeId,
    chapterId,
    expectedGeneration,
  });
}

export async function cancelVpnDownloadRange(
  planId: string,
  rangeId: string,
): Promise<VpnDownloadPlan> {
  return invokeDbMutation<VpnDownloadPlan>("db_vpn_plan_cancel_range", {
    planId,
    rangeId,
  });
}

export async function cancelVpnDownloadPlan(planId: string): Promise<void> {
  await invokeDbMutation("db_vpn_plan_cancel", { planId });
}
