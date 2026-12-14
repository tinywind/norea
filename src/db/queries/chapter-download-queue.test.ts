import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChapterDownloadJob } from "../../lib/tasks/chapter-download";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import { invoke } from "@tauri-apps/api/core";
import {
  adoptOrdinaryChapterDownloadJobs,
  cancelPendingVpnDownloadBatch,
  cancelPendingVpnDownloadJobs,
  enqueueChapterDownloadQueueJobs,
  enqueuePendingVpnDownloadJobs,
  leaseChapterDownloadQueueJobs,
  listOrdinaryChapterDownloadJobs,
  listPendingVpnDownloadJobs,
  listVpnOwnedChapterDownloads,
  removeChapterDownloadQueueJobs,
  setPendingVpnDownloadJobsPaused,
} from "./chapter-download-queue";

const mockedInvoke = vi.mocked(invoke);

function job(id: number): ChapterDownloadJob {
  return {
    id,
    pluginId: "source",
    novelId: 42,
    novelPath: "/work",
    chapterPath: `/${id}`,
    title: `Chapter ${id}`,
    batchId: "ordinary-batch",
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("chapter-download-queue IPC boundary", () => {
  it("lists ordinary and pending VPN download jobs via typed Rust commands", async () => {
    const ordinaryRow = {
      job: job(1),
      jobJson: JSON.stringify(job(1)),
      updatedAtMs: 20,
    };
    const pendingRow = {
      job: { ...job(2), vpnBatchId: "run-a" },
      jobJson: JSON.stringify({ ...job(2), vpnBatchId: "run-a" }),
      updatedAtMs: 30,
    };
    mockedInvoke.mockResolvedValueOnce([ordinaryRow]);
    mockedInvoke.mockResolvedValueOnce([pendingRow]);

    await expect(listOrdinaryChapterDownloadJobs()).resolves.toEqual([
      ordinaryRow,
    ]);
    await expect(listPendingVpnDownloadJobs()).resolves.toEqual([pendingRow]);

    expect(mockedInvoke).toHaveBeenNthCalledWith(
      1,
      "db_download_queue_list_ordinary",
    );
    expect(mockedInvoke).toHaveBeenNthCalledWith(
      2,
      "db_download_queue_list_pending_vpn",
    );
  });

  it("forwards pending VPN jobs to db_download_queue_enqueue_pending_vpn and propagates Rust validation errors", async () => {
    mockedInvoke.mockRejectedValueOnce(
      new Error("A pending VPN download requires a batch identity."),
    );
    await expect(
      enqueuePendingVpnDownloadJobs("   ", [job(1)]),
    ).rejects.toThrow(/batch identity/i);

    mockedInvoke.mockResolvedValueOnce({ value: null, effects: {} });
    await enqueuePendingVpnDownloadJobs("run-a", [job(1), job(2)]);
    expect(mockedInvoke).toHaveBeenLastCalledWith(
      "db_download_queue_enqueue_pending_vpn",
      {
        batchId: "run-a",
        jobs: [job(1), job(2)],
      },
    );
  });

  it("forwards captured ordinary queue rows to db_download_queue_adopt_ordinary and propagates Rust validation errors", async () => {
    const valid = {
      job: job(1),
      jobJson: JSON.stringify(job(1)),
      updatedAtMs: 20,
    };
    const invalid = {
      job: { ...job(2), vpnBatchId: "run-b" },
      jobJson: JSON.stringify({ ...job(2), vpnBatchId: "run-b" }),
      updatedAtMs: 20,
    };
    mockedInvoke.mockRejectedValueOnce(
      new Error("Chapter 2 no longer has ordinary ownership."),
    );
    await expect(
      adoptOrdinaryChapterDownloadJobs("run-a", [invalid]),
    ).rejects.toThrow(/ordinary ownership/i);

    const adopted = [{ ...job(1), vpnBatchId: "run-a" }];
    mockedInvoke.mockResolvedValueOnce({ value: adopted, effects: {} });
    await expect(
      adoptOrdinaryChapterDownloadJobs("run-a", [valid]),
    ).resolves.toEqual(adopted);
    expect(mockedInvoke).toHaveBeenLastCalledWith(
      "db_download_queue_adopt_ordinary",
      {
        batchId: "run-a",
        expected: [
          {
            chapterId: 1,
            jobJson: valid.jobJson,
            updatedAtMs: 20,
          },
        ],
      },
    );
  });

  it("deduplicates chapter IDs and delegates pause and cancellation to Rust", async () => {
    await expect(cancelPendingVpnDownloadJobs("run-a", [])).resolves.toBe(0);
    await expect(
      setPendingVpnDownloadJobsPaused("run-a", [], true),
    ).resolves.toBe(0);
    expect(mockedInvoke).not.toHaveBeenCalled();

    mockedInvoke.mockResolvedValueOnce({ value: 2, effects: {} });
    mockedInvoke.mockResolvedValueOnce({ value: 1, effects: {} });
    mockedInvoke.mockResolvedValueOnce({ value: 3, effects: {} });

    await expect(
      setPendingVpnDownloadJobsPaused("run-a", [1, 2, 1], true),
    ).resolves.toBe(2);
    await expect(
      cancelPendingVpnDownloadJobs("run-a", [2, 2]),
    ).resolves.toBe(1);
    await expect(cancelPendingVpnDownloadBatch("run-a")).resolves.toBe(3);

    expect(mockedInvoke).toHaveBeenNthCalledWith(
      1,
      "db_download_queue_set_pending_vpn_paused",
      { batchId: "run-a", chapterIds: [1, 2], paused: true },
    );
    expect(mockedInvoke).toHaveBeenNthCalledWith(
      2,
      "db_download_queue_cancel_pending_vpn_jobs",
      { batchId: "run-a", chapterIds: [2] },
    );
    expect(mockedInvoke).toHaveBeenNthCalledWith(
      3,
      "db_download_queue_cancel_pending_vpn_batch",
      { batchId: "run-a" },
    );
  });

  it("routes ordinary queue enqueue, remove, and lease through DbMutationEnvelope IPC", async () => {
    await enqueueChapterDownloadQueueJobs([]);
    await removeChapterDownloadQueueJobs([]);
    expect(mockedInvoke).not.toHaveBeenCalled();

    const first = job(10);
    mockedInvoke.mockResolvedValueOnce({ value: null, effects: {} });
    mockedInvoke.mockResolvedValueOnce({ value: null, effects: {} });
    mockedInvoke.mockResolvedValueOnce({ value: [first], effects: {} });

    await enqueueChapterDownloadQueueJobs([first]);
    await removeChapterDownloadQueueJobs([10]);
    await expect(
      leaseChapterDownloadQueueJobs(5, {
        excludedPluginIds: ["blocked", "   "],
        excludedChapterIds: [1, -2, 0],
      }),
    ).resolves.toEqual([first]);

    expect(mockedInvoke).toHaveBeenNthCalledWith(
      1,
      "chapter_download_queue_enqueue",
      { jobs: [first] },
    );
    expect(mockedInvoke).toHaveBeenNthCalledWith(
      2,
      "chapter_download_queue_remove",
      { chapterIds: [10] },
    );
    expect(mockedInvoke).toHaveBeenNthCalledWith(
      3,
      "chapter_download_queue_lease",
      { limit: 5, excludedPluginIds: ["blocked"], excludedChapterIds: [1] },
    );
  });

  it("queries VPN queue ownership with deduplicated positive chapter IDs", async () => {
    await expect(listVpnOwnedChapterDownloads([])).resolves.toEqual([]);
    await expect(listVpnOwnedChapterDownloads([0, -3])).resolves.toEqual([]);
    expect(mockedInvoke).not.toHaveBeenCalled();

    const owned = [
      { chapterId: 10, vpnPlanId: "plan-1", vpnRangeId: "range-1", vpnBatchId: "run-1" },
    ];
    mockedInvoke.mockResolvedValueOnce(owned);
    await expect(listVpnOwnedChapterDownloads([10, 11, 10, -1])).resolves.toEqual(owned);
    expect(mockedInvoke).toHaveBeenCalledWith(
      "db_download_queue_list_vpn_ownership",
      { chapterIds: [10, 11] },
    );
  });
});
