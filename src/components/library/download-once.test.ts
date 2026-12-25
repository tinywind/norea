import { beforeEach, expect, it, vi } from "vitest";
import type { QueryClient } from "@tanstack/react-query";
import type { LibraryDownloadChapter } from "../../db/queries/chapter";

const mocks = vi.hoisted(() => ({
  chapters: [] as unknown[], libraryChaptersByNovels: vi.fn(), unqueued: vi.fn(), listNovels: vi.fn(), queued: new Set<number>(),
  reading: {} as Record<number, number>, serverSource: vi.fn(), available: vi.fn(), submit: vi.fn(), invalidate: vi.fn(async () => undefined),
}));
vi.mock("../../db/queries/chapter", async original => ({
  ...await original<typeof import("../../db/queries/chapter")>(),
  listLibraryDownloadChaptersByNovels: mocks.libraryChaptersByNovels,
  listUnqueuedChapterDownloads: mocks.unqueued,
}));
vi.mock("../../db/queries/novel", () => ({ listNovelsByIds: mocks.listNovels }));
vi.mock("../../lib/content-sync/novel-source", () => ({ readServerNovelSource: mocks.serverSource, listServerChapterAvailability: mocks.available }));
vi.mock("../../lib/tasks/chapter-download", () => ({ isChapterDownloadQueued: (id: number) => mocks.queued.has(id) }));
vi.mock("../../lib/tasks/chapter-download-requests", () => ({ submitChapterDownloadRequest: mocks.submit }));
vi.mock("../../store/reader", () => ({ useReaderStore: { getState: () => ({ lastReadChapterByNovel: mocks.reading }) } }));
import { queueChapterDownloadsOnce, selectDownloadChaptersOnce } from "./download-once";
const chapter = (id: number, extra: Partial<LibraryDownloadChapter> = {}) => ({
  id, novelId: 1, name: `Chapter ${id}`, path: `/chapter/${id}`, chapterNumber: String(id), position: id,
  isDownloaded: false, contentBytes: 0, mediaRepairNeeded: false, isDownloadQueued: false, readAt: null, progress: 0, contentType: "html",
  ...extra,
}) as LibraryDownloadChapter;
const t = (key: string) => key;
const client = { invalidateQueries: mocks.invalidate } as unknown as QueryClient;
beforeEach(() => {
  vi.clearAllMocks();
  mocks.queued = new Set(); mocks.reading = { 1: 2 };
  mocks.chapters = [chapter(1), chapter(2), chapter(3, { contentBytes: 10, mediaRepairNeeded: true }),
    chapter(4, { isDownloadQueued: true }), chapter(5), chapter(6)];
  mocks.listNovels.mockImplementation(async (ids: readonly number[]) =>
    ids.map((id) => ({ id, pluginId: "source", name: "Book", path: "/book", isLocal: false })),
  );
  mocks.libraryChaptersByNovels.mockImplementation(async (ids: readonly number[]) =>
    new Map(ids.map((id) => [id, mocks.chapters])),
  );
  mocks.unqueued.mockResolvedValue([]);
  mocks.serverSource.mockResolvedValue(null);
  mocks.available.mockReset().mockResolvedValue({ paths: new Map(), numbers: new Map() });
  mocks.submit.mockReturnValue({ id: "request", materialized: Promise.resolve(), promise: Promise.resolve() });
});

it("queues N chapters starting after the last downloaded chapter regardless of reading position", () => {
  const rows = [
    chapter(1, { isDownloaded: true, readAt: 50 }),
    chapter(2), // skipped gap before last downloaded
    chapter(3, { contentBytes: 10, mediaRepairNeeded: true }), // last downloaded (partial body)
    chapter(4, { isDownloadQueued: true }),
    chapter(5),
    chapter(6),
    chapter(7),
  ];
  mocks.queued.add(6);
  expect(selectDownloadChaptersOnce(rows, { kind: "afterLastDownloaded", count: 2 }, 1).map(row => row.id))
    .toEqual([5, 7]);
  expect(selectDownloadChaptersOnce(rows, { kind: "afterLastDownloaded", count: 1 }, 6).map(row => row.id))
    .toEqual([5]);
});

it("starts from chapter 1 for afterLastDownloaded when nothing is downloaded and returns empty when the last chapter is stored", () => {
  const noneStored = [chapter(1), chapter(2, { isDownloadQueued: true }), chapter(3), chapter(4)];
  expect(selectDownloadChaptersOnce(noneStored, { kind: "afterLastDownloaded", count: 2 }, 4).map(row => row.id))
    .toEqual([1, 3]);

  const lastStored = [chapter(1), chapter(2), chapter(3, { isDownloaded: true })];
  expect(selectDownloadChaptersOnce(lastStored, { kind: "afterLastDownloaded", count: 3 }, undefined)).toEqual([]);
});

it("queues N missing chapters from chapter 1 including skipped gaps and ignoring reading position", () => {
  const rows = [
    chapter(1, { isDownloaded: true }),
    chapter(2),
    chapter(3, { contentBytes: 10, mediaRepairNeeded: true }),
    chapter(4, { isDownloadQueued: true }),
    chapter(5),
    chapter(6),
  ];
  expect(selectDownloadChaptersOnce(rows, { kind: "fromStartMissing", count: 2 }, 6).map(row => row.id))
    .toEqual([2, 5]);
  expect(selectDownloadChaptersOnce(rows, { kind: "fromStartMissing", count: 5 }, 6).map(row => row.id))
    .toEqual([2, 5, 6]);
  mocks.queued.add(2);
  expect(selectDownloadChaptersOnce(rows, { kind: "fromStartMissing", count: 2 }, undefined).map(row => row.id))
    .toEqual([5, 6]);
});

it("handles empty chapter lists and non-positive or non-finite counts safely", () => {
  const rows = mocks.chapters as LibraryDownloadChapter[];
  for (const kind of ["afterLastDownloaded", "fromStartMissing"] as const) {
    expect(selectDownloadChaptersOnce([], { kind, count: 3 }, undefined)).toEqual([]);
    expect(selectDownloadChaptersOnce(rows, { kind, count: 0 }, undefined)).toEqual([]);
    expect(selectDownloadChaptersOnce(rows, { kind, count: -3 }, undefined)).toEqual([]);
    expect(selectDownloadChaptersOnce(rows, { kind, count: Number.NaN }, undefined)).toEqual([]);
    expect(selectDownloadChaptersOnce(rows, { kind, count: Number.POSITIVE_INFINITY }, undefined)).toEqual([]);
  }
  expect(selectDownloadChaptersOnce(rows, { kind: "fromStartMissing", count: 2.9 }, undefined).map(row => row.id))
    .toEqual([1, 2]);
});

it("uses the remembered or latest finished reading position and leaves all-before-current chapters out", () => {
  const rows = (mocks.chapters as LibraryDownloadChapter[]).map(row =>
    row.id === 2
      ? { ...row, readAt: 20, progress: 100 }
      : row.id === 5
        ? { ...row, progress: 100 }
        : row,
  );
  mocks.queued.add(6);
  expect(selectDownloadChaptersOnce(rows, { kind: "remaining" }, undefined).map(row => row.id)).toEqual([5]);
  expect(selectDownloadChaptersOnce(rows, { kind: "remaining" }, 5).map(row => row.id)).toEqual([]);
});

it("includes an unfinished partially-read chapter for remaining downloads locally and after content-server sync", () => {
  const syncedOnSecondDevice = [
    chapter(1, { progress: 100, readAt: 100 }),
    chapter(2, { progress: 100, readAt: 200 }),
    chapter(3, { progress: 45, readAt: 300 }),
    chapter(4, { progress: 0 }),
    chapter(5, { progress: 0 }),
  ];

  // With synced Resume anchor (rememberedChapterId = 3)
  expect(selectDownloadChaptersOnce(syncedOnSecondDevice, { kind: "remaining" }, 3).map(row => row.id))
    .toEqual([3, 4, 5]);
  // Without Resume anchor (only Reading progress + readAt materialized)
  expect(selectDownloadChaptersOnce(syncedOnSecondDevice, { kind: "remaining" }, undefined).map(row => row.id))
    .toEqual([3, 4, 5]);

  // If the partially-read chapter is already stored (e.g. on Device A), stored chapters are skipped as usual.
  const storedOnFirstDevice = syncedOnSecondDevice.map(row =>
    row.id === 3 ? { ...row, isDownloaded: true, contentBytes: 120 } : row,
  );
  expect(selectDownloadChaptersOnce(storedOnFirstDevice, { kind: "remaining" }, 3).map(row => row.id))
    .toEqual([4, 5]);

  // Opened at 0% (or marked unread with preserved readAt) is still unfinished and included.
  const openedZero = [
    chapter(1, { progress: 100, readAt: 100 }),
    chapter(2, { progress: 0, readAt: 200 }),
    chapter(3, { progress: 0 }),
  ];
  expect(selectDownloadChaptersOnce(openedZero, { kind: "remaining" }, 2).map(row => row.id))
    .toEqual([2, 3]);
  expect(selectDownloadChaptersOnce(openedZero, { kind: "remaining" }, undefined).map(row => row.id))
    .toEqual([2, 3]);
});

it("handles remaining-download edge cases across unread, completed, partial-only, multiple partials, and reversed order", () => {
  // No chapters read
  const unread = [chapter(1), chapter(2), chapter(3)];
  expect(selectDownloadChaptersOnce(unread, { kind: "remaining" }, undefined).map(row => row.id))
    .toEqual([1, 2, 3]);

  // All chapters completed
  const allCompleted = [
    chapter(1, { progress: 100, readAt: 10 }),
    chapter(2, { progress: 100, readAt: 20 }),
  ];
  expect(selectDownloadChaptersOnce(allCompleted, { kind: "remaining" }, 2)).toEqual([]);
  expect(selectDownloadChaptersOnce(allCompleted, { kind: "remaining" }, undefined)).toEqual([]);

  // Last chapter partially read -> downloads the last chapter itself
  const lastPartial = [
    chapter(1, { progress: 100, readAt: 10 }),
    chapter(2, { progress: 35, readAt: 20 }),
  ];
  expect(selectDownloadChaptersOnce(lastPartial, { kind: "remaining" }, 2).map(row => row.id))
    .toEqual([2]);

  // Partial chapter K only, with earlier chapters unread
  const partialMidOnly = [
    chapter(1),
    chapter(2),
    chapter(3, { progress: 40, readAt: 300 }),
    chapter(4),
  ];
  expect(selectDownloadChaptersOnce(partialMidOnly, { kind: "remaining" }, 3).map(row => row.id))
    .toEqual([3, 4]);
  expect(selectDownloadChaptersOnce(partialMidOnly, { kind: "remaining" }, undefined).map(row => row.id))
    .toEqual([3, 4]);

  // Multiple partial chapters: follows the active/latest reading anchor and includes it
  const multiPartialForward = [
    chapter(1, { progress: 100, readAt: 100 }),
    chapter(2, { progress: 40, readAt: 200 }),
    chapter(3, { progress: 20, readAt: 300 }),
    chapter(4),
  ];
  expect(selectDownloadChaptersOnce(multiPartialForward, { kind: "remaining" }, undefined).map(row => row.id))
    .toEqual([3, 4]);
  const multiPartialBackward = [
    chapter(1, { progress: 100, readAt: 100 }),
    chapter(2, { progress: 40, readAt: 300 }),
    chapter(3, { progress: 20, readAt: 200 }),
    chapter(4),
  ];
  expect(selectDownloadChaptersOnce(multiPartialBackward, { kind: "remaining" }, undefined).map(row => row.id))
    .toEqual([2, 3, 4]);

  // Reversed (descending) chapter input still resolves in reading order
  const descending = [...multiPartialForward].reverse();
  expect(selectDownloadChaptersOnce(descending, { kind: "remaining" }, 3).map(row => row.id))
    .toEqual([3, 4]);
});

it("queues the partially-read chapter when running download-once remaining on a server-backed novel", async () => {
  mocks.listNovels.mockResolvedValue([{ id: 1, pluginId: "source", name: "Book", path: "/book", isLocal: true }]);
  mocks.serverSource.mockResolvedValue({ serverUrl: "https://content.example", workId: "server-work" });
  mocks.reading = { 1: 3 };
  mocks.chapters = [
    chapter(1, { progress: 100, readAt: 100 }),
    chapter(2, { progress: 100, readAt: 200 }),
    chapter(3, { progress: 60, readAt: 300 }),
    chapter(4, { progress: 0 }),
  ];

  await expect(queueChapterDownloadsOnce([1], t, client, { kind: "remaining" }))
    .resolves.toEqual({ queued: 2, skippedLocal: 0 });
  const batch = await mocks.submit.mock.calls[0]![0].prepare();
  expect(batch.jobs.map((job: { id: number }) => job.id)).toEqual([3, 4]);
});

it("queues the same immediate range once per selected work at user priority without an automatic goal", async () => {
  await expect(queueChapterDownloadsOnce([1, 1], t, client, { kind: "afterLastDownloaded", count: 3 }))
    .resolves.toEqual({ queued: 2, skippedLocal: 0 });
  expect(mocks.submit).toHaveBeenCalledOnce();
  const request = mocks.submit.mock.calls[0]![0];
  const batch = await request.prepare();
  expect(batch.jobs.map((job: { id: number }) => job.id)).toEqual([5, 6]);
  for (const job of batch.jobs) {
    expect(job).toMatchObject({ pluginId: "source", novelId: 1, priority: "user" });
    expect(job.goal).toBeUndefined();
  }
  expect(mocks.unqueued).not.toHaveBeenCalled();
});

it("queues fromStartMissing chapters including earlier gaps once per selected work", async () => {
  await expect(queueChapterDownloadsOnce([1], t, client, { kind: "fromStartMissing", count: 3 }))
    .resolves.toEqual({ queued: 3, skippedLocal: 0 });
  expect(mocks.submit).toHaveBeenCalledOnce();
  const batch = await mocks.submit.mock.calls[0]![0].prepare();
  expect(batch.jobs.map((job: { id: number }) => job.id)).toEqual([1, 2, 5]);
  expect(mocks.unqueued).not.toHaveBeenCalled();
});

it("aggregates mixed multi-novel selections across gaps, already-at-end, empty, and local works", async () => {
  const chaptersByNovel = new Map<number, LibraryDownloadChapter[]>([
    [1, [chapter(1, { isDownloaded: true }), chapter(2), chapter(3, { contentBytes: 10, mediaRepairNeeded: true }), chapter(4), chapter(5), chapter(6)]],
    [2, [chapter(21), chapter(22), chapter(23, { isDownloaded: true })]],
    [3, []],
  ]);
  mocks.listNovels.mockImplementation(async (ids: readonly number[]) =>
    ids.map((id) => ({ id, pluginId: "source", name: `Book ${id}`, path: `/book/${id}`, isLocal: id === 4 })),
  );
  mocks.libraryChaptersByNovels.mockImplementation(async (ids: readonly number[]) =>
    new Map(ids.map((id) => [id, chaptersByNovel.get(id) ?? []])),
  );

  await expect(queueChapterDownloadsOnce([1, 2, 3, 4], t, client, { kind: "afterLastDownloaded", count: 2 }))
    .resolves.toEqual({ queued: 2, skippedLocal: 1 });
  expect(mocks.listNovels).toHaveBeenCalledTimes(1);
  expect(mocks.libraryChaptersByNovels).toHaveBeenCalledTimes(1);
  expect(mocks.submit).toHaveBeenCalledOnce();
  expect((await mocks.submit.mock.calls[0]![0].prepare()).jobs.map((job: { id: number }) => job.id)).toEqual([4, 5]);

  mocks.submit.mockClear();
  await expect(queueChapterDownloadsOnce([1, 2, 3, 4], t, client, { kind: "fromStartMissing", count: 2 }))
    .resolves.toEqual({ queued: 4, skippedLocal: 1 });
  expect(mocks.submit).toHaveBeenCalledTimes(2);
  expect((await mocks.submit.mock.calls[0]![0].prepare()).jobs.map((job: { id: number }) => job.id)).toEqual([2, 4]);
  expect((await mocks.submit.mock.calls[1]![0].prepare()).jobs.map((job: { id: number }) => job.id)).toEqual([21, 22]);
});

it("keeps the all-missing path paged and skips only local works without a remembered server", async () => {
  mocks.unqueued.mockResolvedValue([chapter(1), chapter(5)]);
  mocks.listNovels.mockImplementation(async (ids: readonly number[]) =>
    ids.map((id) => ({ id, pluginId: "source", name: "Book", path: "/book", isLocal: id === 2 })),
  );
  mocks.queued.add(5);
  await expect(queueChapterDownloadsOnce([1, 2], t, client, { kind: "all" })).resolves.toEqual({ queued: 1, skippedLocal: 1 });
  expect(mocks.serverSource).toHaveBeenCalledExactlyOnceWith(2);
  expect(mocks.unqueued).toHaveBeenCalledExactlyOnceWith(1, 0);
  expect((await mocks.submit.mock.calls[0]![0].prepare()).jobs.map((job: { id: number }) => job.id)).toEqual([1]);
});

it.each([
  { kind: "all" } as const,
  { kind: "afterLastDownloaded", count: 4 } as const,
  { kind: "fromStartMissing", count: 4 } as const,
])("queues a local server-backed work through the existing user-request path for $kind", async selection => {
  mocks.listNovels.mockResolvedValue([{ id: 1, pluginId: "source", name: "Book", path: "/book", isLocal: true }]);
  mocks.serverSource.mockResolvedValue({ serverUrl: "https://content.example", workId: "server-work" });
  mocks.chapters = [chapter(3, { contentBytes: 10 }), chapter(4, { isDownloadQueued: true }), chapter(5), chapter(6)];

  await expect(queueChapterDownloadsOnce([1], t, client, selection)).resolves.toEqual({ queued: 2, skippedLocal: 0 });
  expect(mocks.serverSource).toHaveBeenCalledExactlyOnceWith(1);
  expect(mocks.unqueued).not.toHaveBeenCalled();
  expect(mocks.libraryChaptersByNovels).toHaveBeenCalledExactlyOnceWith([1]);
  expect(mocks.submit).toHaveBeenCalledOnce();
  const batch = await mocks.submit.mock.calls[0]![0].prepare();
  expect(batch.jobs.map((job: { id: number }) => job.id)).toEqual([5, 6]);
  expect(batch.jobs).toEqual(expect.arrayContaining([expect.objectContaining({ novelId: 1, pluginId: "source", priority: "user" })]));
  expect(batch.jobs.every((job: { goal?: boolean }) => job.goal === undefined)).toBe(true);
});


it("queues server-bound works without filtering missing or partial server bodies", async () => {
  mocks.serverSource.mockResolvedValue({ serverUrl: "https://content.example", workId: "server-work" });
  mocks.unqueued.mockResolvedValue([chapter(5), chapter(6), chapter(7)]);
  mocks.available.mockResolvedValue({ paths: new Map([["/chapter/5", false]]), numbers: new Map([[6, true]]) });
  await expect(queueChapterDownloadsOnce([1], t, client, { kind: "all" }))
    .resolves.toEqual({ queued: 3, skippedLocal: 0 });
  const batch = await mocks.submit.mock.calls[0]![0].prepare();
  expect(batch.jobs.map((job: { id: number }) => job.id)).toEqual([5, 6, 7]);
  expect(batch.jobs.every((job: { serverOnly?: boolean }) => job.serverOnly === undefined)).toBe(true);
  expect(mocks.available).not.toHaveBeenCalled();
});

it("stops before DB queries when aborted via AbortSignal", async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(
    queueChapterDownloadsOnce([1, 2], t, client, { kind: "all" }, controller.signal),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(mocks.listNovels).not.toHaveBeenCalled();
  expect(mocks.submit).not.toHaveBeenCalled();
});
