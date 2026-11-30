import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import { invoke } from "@tauri-apps/api/core";
import {
  backfillChapterPayloadDigests,
  cancelChapterPayloadDigestScan,
  resolveChapterPayloadDigests,
} from "./chapter-digest";

const mockedInvoke = vi.mocked(invoke);

beforeEach(() => {
  vi.clearAllMocks();
});

describe("chapter-digest IPC boundary", () => {
  it("resolves chapter payload digests via db_chapter_resolve_payload_digests", async () => {
    const expected = [
      {
        chapterId: 7,
        bodySha256: "a".repeat(64),
        bodyBytes: 120,
        payloadHash: "b".repeat(64),
      },
    ];
    mockedInvoke.mockResolvedValueOnce(expected);

    await expect(resolveChapterPayloadDigests("scan-0", [])).resolves.toEqual([]);
    expect(mockedInvoke).not.toHaveBeenCalled();

    const items = [{ chapterId: 7, chapterDir: "contents/source/work/7" }];
    await expect(resolveChapterPayloadDigests("scan-1", items)).resolves.toEqual(
      expected,
    );
    expect(mockedInvoke).toHaveBeenCalledExactlyOnceWith(
      "db_chapter_resolve_payload_digests",
      { scanId: "scan-1", items },
    );
  });

  it("cancels an in-flight digest scan when its AbortSignal fires", async () => {
    const controller = new AbortController();
    let release!: () => void;
    mockedInvoke.mockImplementation(async (command: string) => {
      if (command === "db_chapter_resolve_payload_digests") {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return [];
      }
      return undefined;
    });

    const pending = resolveChapterPayloadDigests(
      "scan-abort",
      [{ chapterId: 1, chapterDir: "contents/source/work/1" }],
      controller.signal,
    );
    controller.abort();
    release();

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(mockedInvoke).toHaveBeenCalledWith(
      "db_chapter_cancel_payload_digest_scan",
      { scanId: "scan-abort" },
    );
  });

  it("backfills chapter payload digests with nullable cursor and limit", async () => {
    const response = { processed: 2, nextAfterChapterId: 25, remaining: 5 };
    mockedInvoke.mockResolvedValueOnce(response);

    await expect(backfillChapterPayloadDigests(10, 25)).resolves.toEqual(
      response,
    );
    expect(mockedInvoke).toHaveBeenCalledExactlyOnceWith(
      "db_chapter_backfill_payload_digests",
      { afterChapterId: 10, limit: 25 },
    );
  });

  it("swallows cancellation IPC failures cleanly", async () => {
    mockedInvoke.mockRejectedValueOnce(new Error("unavailable"));
    await expect(
      cancelChapterPayloadDigestScan("scan-2"),
    ).resolves.toBeUndefined();
  });
});
