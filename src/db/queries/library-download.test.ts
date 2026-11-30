import { beforeEach, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("../../lib/observability", () => ({
  startPerformanceObservation: () => () => undefined,
  recordPerformanceObservation: () => undefined,
}));

import {
  listDownloadGoalWindowChapters,
  listExistingChapterIds,
  listLibraryDownloadChapters,
  listLibraryDownloadChaptersByNovels,
  listUnqueuedChapterDownloads,
} from "./chapter";

beforeEach(() => {
  invokeMock.mockReset();
});

it("deduplicates chapter IDs and skips empty lists in listExistingChapterIds", async () => {
  await expect(listExistingChapterIds([])).resolves.toEqual([]);
  expect(invokeMock).not.toHaveBeenCalled();

  invokeMock.mockResolvedValueOnce([1000, 1001]);
  await expect(listExistingChapterIds([1000, 1001, 1000])).resolves.toEqual([
    1000, 1001,
  ]);
  expect(invokeMock).toHaveBeenCalledWith("db_chapter_list_existing_ids", {
    chapterIds: [1000, 1001],
  });
});

it("forwards novelId and cursor to library download queries", async () => {
  invokeMock
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([]);

  await listLibraryDownloadChapters(1);
  expect(invokeMock).toHaveBeenNthCalledWith(
    1,
    "db_chapter_list_library_download",
    { novelId: 1 },
  );

  await listUnqueuedChapterDownloads(2);
  expect(invokeMock).toHaveBeenNthCalledWith(
    2,
    "db_chapter_list_unqueued_downloads",
    { novelId: 2, afterChapterId: 0 },
  );

  await listUnqueuedChapterDownloads(2, 1498);
  expect(invokeMock).toHaveBeenNthCalledWith(
    3,
    "db_chapter_list_unqueued_downloads",
    { novelId: 2, afterChapterId: 1498 },
  );
});

it("batches multi-novel download chapters and goal windows and groups rows by novelId", async () => {
  await expect(listLibraryDownloadChaptersByNovels([])).resolves.toEqual(new Map());
  await expect(
    listDownloadGoalWindowChapters([1], { kind: "none" }, []),
  ).resolves.toEqual(new Map());
  expect(invokeMock).not.toHaveBeenCalled();

  invokeMock
    .mockResolvedValueOnce([
      { id: 10, novelId: 1 },
      { id: 11, novelId: 1 },
      { id: 20, novelId: 2 },
    ])
    .mockResolvedValueOnce([{ id: 11, novelId: 1 }]);

  const grouped = await listLibraryDownloadChaptersByNovels([1, 2, 1]);
  expect(grouped.get(1)?.map((c) => c.id)).toEqual([10, 11]);
  expect(grouped.get(2)?.map((c) => c.id)).toEqual([20]);
  expect(invokeMock).toHaveBeenNthCalledWith(
    1,
    "db_chapter_list_library_download_by_novels",
    { novelIds: [1, 2] },
  );

  const windows = await listDownloadGoalWindowChapters(
    [1, 2],
    { kind: "keep_ahead", count: 1 },
    [{ novelId: 1, chapterId: 10 }],
  );
  expect(windows.get(1)?.map((c) => c.id)).toEqual([11]);
  expect(invokeMock).toHaveBeenNthCalledWith(
    2,
    "db_chapter_list_goal_windows",
    {
      novelIds: [1, 2],
      goal: { kind: "keep_ahead", count: 1 },
      rememberedChapters: [{ novelId: 1, chapterId: 10 }],
    },
  );
});
