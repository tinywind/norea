import { invoke } from "@tauri-apps/api/core";
import { requestAbortedError } from "../../lib/abort";
import { invokeDbQuery } from "../ipc";

export interface ResolvedChapterPayloadDigestItem {
  chapterId: number;
  bodySha256: string | null;
  bodyBytes: number | null;
  payloadHash: string | null;
  error?: string;
}

export interface BackfillChapterPayloadDigestsResult {
  processed: number;
  nextAfterChapterId: number | null;
  remaining: number;
}

/** Signals the host's in-memory digest scan cancellation flag for `scanId`. */
export async function cancelChapterPayloadDigestScan(
  scanId: string,
): Promise<void> {
  await invoke("db_chapter_cancel_payload_digest_scan", { scanId }).catch(
    () => undefined,
  );
}

export async function resolveChapterPayloadDigests(
  scanId: string,
  items: readonly { chapterId: number; chapterDir: string }[],
  signal?: AbortSignal,
): Promise<ResolvedChapterPayloadDigestItem[]> {
  if (signal?.aborted) throw requestAbortedError();
  if (items.length === 0) return [];
  const onAbort = () => {
    void cancelChapterPayloadDigestScan(scanId);
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const resolved = await invokeDbQuery<ResolvedChapterPayloadDigestItem[]>(
      "db_chapter_resolve_payload_digests",
      { scanId, items },
    );
    if (signal?.aborted) throw requestAbortedError();
    return resolved;
  } catch (error) {
    if (signal?.aborted) throw requestAbortedError();
    throw error;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

export async function backfillChapterPayloadDigests(
  afterChapterId?: number,
  limit?: number,
): Promise<BackfillChapterPayloadDigestsResult> {
  return invokeDbQuery<BackfillChapterPayloadDigestsResult>(
    "db_chapter_backfill_payload_digests",
    {
      afterChapterId: afterChapterId ?? null,
      limit: limit ?? null,
    },
  );
}
