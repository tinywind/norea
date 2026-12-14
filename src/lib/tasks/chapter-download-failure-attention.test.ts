import { expect, it } from "vitest";
import type { StoredChapterDownloadFailure } from "../../db/queries/chapter-download-failure";
import type { VpnDownloadPlan } from "./vpn-download-types";
import { chapterDownloadFailureAttention } from "./chapter-download-failure-attention";

function row(chapterId: number, patch: Partial<StoredChapterDownloadFailure> = {}): StoredChapterDownloadFailure {
  return {
    chapterId, pluginId: "source", failureClass: "content", messageSummary: `Error ${chapterId}`, challengeUrl: null,
    attempts: 1, nextRetryAt: null, jobJson: JSON.stringify({ id: chapterId }), updatedAt: chapterId, ...patch,
  };
}

it("groups failures by source and class with one action each and counts waiting retries as information", () => {
  const attention = chapterDownloadFailureAttention([
    row(1), row(2), row(3, { pluginId: "other" }),
    row(4, { failureClass: "transient", attempts: 4 }),
    row(5, { failureClass: "transient", nextRetryAt: 99 }), row(6, { failureClass: "transient", nextRetryAt: 120 }),
    row(7, { failureClass: "media-incomplete" }),
    row(8, { failureClass: "challenge", challengeUrl: "https://cdn.example/" }),
    row(9, { failureClass: "challenge", challengeUrl: "https://cdn.example/" }),
    row(10, { failureClass: "challenge", challengeUrl: "https://source.example/chapter" }),
    row(11, { failureClass: "storage" }),
  ]);
  expect(attention.retrying).toBe(2);
  expect(attention.groups.map((group) => [group.pluginId, group.failureClass, group.action, group.chapterIds, group.challengeHost]))
    .toEqual([
      ["source", "content", "retry", [1, 2], ""],
      ["other", "content", "retry", [3], ""],
      ["source", "transient", "retry", [4], ""],
      ["source", "media-incomplete", "repair", [7], ""],
      ["source", "challenge", "verify", [8, 9], "cdn.example"],
      ["source", "challenge", "verify", [10], "source.example"],
      ["source", "storage", "retry", [11], ""],
    ]);
  expect(attention.groups[0]?.latestSummary).toBe("Error 2");
});

it("collects the VPN ranges whose paused chapters belong to a group", () => {
  const vpn = (chapterId: number, rangeId: string) =>
    row(chapterId, { jobJson: JSON.stringify({ id: chapterId, vpnPlanId: "plan", vpnRangeId: rangeId }) });
  const [group] = chapterDownloadFailureAttention([vpn(1, "a"), vpn(2, "a"), vpn(3, "b"), row(4)]).groups;
  expect(group?.chapterIds).toEqual([1, 2, 3, 4]);
  expect(group?.vpnRanges).toEqual([{ planId: "plan", rangeId: "a" }, { planId: "plan", rangeId: "b" }]);
});

it("separates chapters a content-server work lacks from other content failures", () => {
  const missing = { messageSummary: "This chapter is not on the content server." };
  const missingNoSource = {
    messageSummary: "This chapter is not on the content server, and no original source is available.",
  };
  const attention = chapterDownloadFailureAttention([
    row(1),
    row(2, missing),
    row(3, missing),
    row(4, missingNoSource),
    row(5, missingNoSource),
  ]);
  expect(attention.groups.map((group) => [group.serverMissing, group.action, group.chapterIds]))
    .toEqual([
      [false, "retry", [1]],
      [true, "retry", [2, 3]],
      [true, "none", [4, 5]],
    ]);
});

it("groups legacy transient incomplete-media rows as media-incomplete with repair action", () => {
  const attention = chapterDownloadFailureAttention([
    row(1, { failureClass: "transient", messageSummary: "Offline download is incomplete: 2 media assets unavailable." }),
    row(2, { failureClass: "media-incomplete", messageSummary: "Offline download is incomplete: 1 media assets unavailable (HTTP 404)." }),
    row(3, { failureClass: "transient", messageSummary: "webview_extract: timeout after 35000ms" }),
  ]);
  expect(attention.groups.map((group) => [group.failureClass, group.action, group.chapterIds])).toEqual([
    ["media-incomplete", "repair", [1, 2]],
    ["transient", "retry", [3]],
  ]);
});

it("routes failure rows owned by an active VPN plan to that VPN range even when jobJson lacks VPN fields", () => {
  const plan = {
    id: "plan-live",
    batchId: "batch-live",
    pluginId: "source",
    novelId: 10,
    title: "Novel",
    mode: "parallel",
    policies: { captcha: "pause", cloudflare: "pause" },
    createdAt: 1,
    revision: 0,
    ranges: [
      {
        id: "plan-live-0",
        startChapterId: 1,
        endChapterId: 2,
        chapterIds: [1, 2],
        selectedChapterIds: [1, 2],
        profileId: null,
        profileHash: null,
        checkpoint: 1,
        phase: "paused",
        userPaused: false,
        pauseReason: "chapter-failed",
        attemptedProfileIds: [],
        attemptProfileId: null,
        generation: 1,
        challenge: null,
      },
    ],
  } as VpnDownloadPlan;
  const [group] = chapterDownloadFailureAttention(
    [
      row(1), // already past checkpoint (index 0 < checkpoint 1), so not owned by range
      row(2), // unfinished in plan-live-0 even though jobJson has no vpnPlanId
      row(3),
    ],
    [plan],
  ).groups;
  expect(group?.chapterIds).toEqual([1, 2, 3]);
  expect(group?.vpnRanges).toEqual([{ planId: "plan-live", rangeId: "plan-live-0" }]);
});
