import type { StoredChapterDownloadFailure } from "../../db/queries/chapter-download-failure";
import {
  isIncompleteMediaFailure,
  isServerChapterMissingFailure,
  isServerChapterMissingWithoutSourceFailure,
  type DownloadFailureClass,
} from "./download-failure";

import type { VpnDownloadPlan, VpnDownloadRangeTarget } from "./vpn-download-types";

export type VpnFailureRange = VpnDownloadRangeTarget;

export interface ChapterDownloadFailureGroup {
  key: string;
  pluginId: string;
  failureClass: DownloadFailureClass;
  action: "retry" | "repair" | "verify" | "none";
  /** Chapters a content-server work lacks; retrying them downloads from the source when available. */
  serverMissing: boolean;
  chapterIds: number[];
  /** Chapters owned by VPN ranges; retrying them resumes their range instead of queueing a direct download. */
  vpnRanges: VpnFailureRange[];
  challengeUrl: string | null;
  /** The challenged host; empty for other classes. */
  challengeHost: string;
  latestSummary: string;
}

export interface ChapterDownloadFailureAttention {
  /** Failures waiting for an automatic attempt; information, not attention. */
  retrying: number;
  groups: ChapterDownloadFailureGroup[];
}

function vpnRange(jobJson: string): VpnFailureRange | null {
  try {
    const job = JSON.parse(jobJson) as { vpnPlanId?: unknown; vpnRangeId?: unknown };
    return typeof job.vpnPlanId === "string" && typeof job.vpnRangeId === "string"
      ? { planId: job.vpnPlanId, rangeId: job.vpnRangeId } : null;
  } catch {
    return null;
  }
}

function challengeHost(url: string | null): string {
  if (!url) return "";
  try { return new URL(url).hostname; } catch { return ""; }
}

function liveVpnRangeMap(vpnPlans?: readonly VpnDownloadPlan[]): Map<number, VpnFailureRange> {
  const byChapter = new Map<number, VpnFailureRange>();
  if (!vpnPlans) return byChapter;
  for (const plan of vpnPlans) {
    for (const range of plan.ranges) {
      if (range.phase === "cancelled") continue;
      for (let index = range.checkpoint; index < range.selectedChapterIds.length; index += 1) {
        const chapterId = range.selectedChapterIds[index];
        if (chapterId !== undefined && !byChapter.has(chapterId)) {
          byChapter.set(chapterId, { planId: plan.id, rangeId: range.id });
        }
      }
    }
  }
  return byChapter;
}

/** Groups persisted failures by source and class, with one action each, as the Needs attention list. */
export function chapterDownloadFailureAttention(
  rows: readonly StoredChapterDownloadFailure[],
  vpnPlans?: readonly VpnDownloadPlan[],
): ChapterDownloadFailureAttention {
  const liveVpnRanges = liveVpnRangeMap(vpnPlans);
  const groups = new Map<string, ChapterDownloadFailureGroup & { updatedAt: number; seenRanges: Set<string> }>();
  let retrying = 0;
  for (const row of rows) {
    if (row.nextRetryAt !== null) {
      retrying += 1;
      continue;
    }
    const failureClass: DownloadFailureClass =
      row.failureClass === "transient" && isIncompleteMediaFailure(row.messageSummary)
        ? "media-incomplete"
        : row.failureClass;
    const host = failureClass === "challenge" ? challengeHost(row.challengeUrl) : "";
    const serverMissingNoSource = isServerChapterMissingWithoutSourceFailure(row.messageSummary);
    const serverMissing = serverMissingNoSource || isServerChapterMissingFailure(row.messageSummary);
    const key = JSON.stringify(
      serverMissingNoSource
        ? [row.pluginId, failureClass, host, "server-missing-no-source"]
        : serverMissing
          ? [row.pluginId, failureClass, host, "server-missing"]
          : [row.pluginId, failureClass, host],
    );
    let group = groups.get(key);
    if (!group) {
      group = {
        key, pluginId: row.pluginId, failureClass,
        action: serverMissingNoSource
          ? "none"
          : failureClass === "challenge"
            ? "verify"
            : failureClass === "media-incomplete"
              ? "repair"
              : "retry",
        serverMissing,
        chapterIds: [], vpnRanges: [], challengeUrl: row.challengeUrl, challengeHost: host, latestSummary: row.messageSummary, updatedAt: row.updatedAt, seenRanges: new Set(),
      };
      groups.set(key, group);
    }
    group.chapterIds.push(row.chapterId);
    const range = liveVpnRanges.get(row.chapterId) ?? vpnRange(row.jobJson);
    if (range) {
      const rangeKey = JSON.stringify([range.planId, range.rangeId]);
      if (!group.seenRanges.has(rangeKey)) {
        group.seenRanges.add(rangeKey);
        group.vpnRanges.push(range);
      }
    }
    if (row.updatedAt >= group.updatedAt) {
      group.updatedAt = row.updatedAt;
      group.latestSummary = row.messageSummary;
      group.challengeUrl = row.challengeUrl ?? group.challengeUrl;
    }
  }
  return {
    retrying,
    groups: [...groups.values()].map(({ updatedAt: _updatedAt, seenRanges: _seenRanges, ...group }) => group),
  };
}
