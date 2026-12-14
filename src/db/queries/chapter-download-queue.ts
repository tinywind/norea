import type { ChapterDownloadJob } from "../../lib/tasks/chapter-download";
import { invokeDbMutation, invokeDbQuery } from "../ipc";

export interface StoredQueuedChapterDownload {
  job: ChapterDownloadJob;
  jobJson: string;
  updatedAtMs: number;
}

export interface VpnOwnedQueueChapter {
  chapterId: number;
  vpnPlanId?: string;
  vpnRangeId?: string;
  vpnBatchId?: string;
}

export async function listOrdinaryChapterDownloadJobs(): Promise<
  StoredQueuedChapterDownload[]
> {
  return invokeDbQuery<StoredQueuedChapterDownload[]>(
    "db_download_queue_list_ordinary",
  );
}

export async function listPendingVpnDownloadJobs(): Promise<
  StoredQueuedChapterDownload[]
> {
  return invokeDbQuery<StoredQueuedChapterDownload[]>(
    "db_download_queue_list_pending_vpn",
  );
}

export async function listVpnOwnedChapterDownloads(
  chapterIds: readonly number[],
): Promise<VpnOwnedQueueChapter[]> {
  const uniqueIds = [...new Set(chapterIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
  if (uniqueIds.length === 0) return [];
  return invokeDbQuery<VpnOwnedQueueChapter[]>(
    "db_download_queue_list_vpn_ownership",
    { chapterIds: uniqueIds },
  );
}

export async function enqueuePendingVpnDownloadJobs(
  batchId: string,
  jobs: readonly ChapterDownloadJob[],
): Promise<void> {
  await invokeDbMutation("db_download_queue_enqueue_pending_vpn", {
    batchId,
    jobs,
  });
}

export async function adoptOrdinaryChapterDownloadJobs(
  batchId: string,
  expected: readonly StoredQueuedChapterDownload[],
): Promise<ChapterDownloadJob[]> {
  return invokeDbMutation<ChapterDownloadJob[]>(
    "db_download_queue_adopt_ordinary",
    {
      batchId,
      expected: expected.map((row) => ({
        chapterId: row.job.id,
        jobJson: row.jobJson,
        updatedAtMs: row.updatedAtMs,
      })),
    },
  );
}

export async function cancelPendingVpnDownloadBatch(
  batchId: string,
): Promise<number> {
  return invokeDbMutation<number>(
    "db_download_queue_cancel_pending_vpn_batch",
    { batchId },
  );
}

export async function cancelPendingVpnDownloadJobs(
  batchId: string,
  chapterIds: readonly number[],
): Promise<number> {
  const ids = [...new Set(chapterIds)];
  if (ids.length === 0) return 0;
  return invokeDbMutation<number>(
    "db_download_queue_cancel_pending_vpn_jobs",
    { batchId, chapterIds: ids },
  );
}

export async function setPendingVpnDownloadJobsPaused(
  batchId: string,
  chapterIds: readonly number[],
  paused: boolean,
): Promise<number> {
  const ids = [...new Set(chapterIds)];
  if (ids.length === 0) return 0;
  return invokeDbMutation<number>(
    "db_download_queue_set_pending_vpn_paused",
    { batchId, chapterIds: ids, paused },
  );
}

export async function enqueueChapterDownloadQueueJobs(
  jobs: readonly ChapterDownloadJob[],
): Promise<void> {
  if (jobs.length === 0) return;
  await invokeDbMutation("chapter_download_queue_enqueue", { jobs });
}

export async function removeChapterDownloadQueueJobs(
  chapterIds: readonly number[],
): Promise<void> {
  if (chapterIds.length === 0) return;
  await invokeDbMutation("chapter_download_queue_remove", { chapterIds });
}

export async function leaseChapterDownloadQueueJobs(
  limit?: number,
  filters?: {
    excludedPluginIds?: readonly string[];
    excludedChapterIds?: readonly number[];
  },
): Promise<unknown[]> {
  const excludedPluginIds = filters?.excludedPluginIds?.filter(
    (id) => id.trim().length > 0,
  );
  const excludedChapterIds = filters?.excludedChapterIds?.filter(
    (id) => Number.isSafeInteger(id) && id > 0,
  );
  return invokeDbMutation<unknown[]>("chapter_download_queue_lease", {
    limit: Number.isFinite(limit) ? limit : null,
    ...(excludedPluginIds?.length ? { excludedPluginIds } : {}),
    ...(excludedChapterIds?.length ? { excludedChapterIds } : {}),
  });
}
