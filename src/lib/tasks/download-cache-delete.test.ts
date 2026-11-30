import { beforeEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({ invoke: vi.fn() }));
const downloadQueue = vi.hoisted(() => ({
  discardQueuedChapterDownloads: vi.fn(),
  waitForChapterDownloadQueueMutations: vi.fn(),
}));
const queries = vi.hoisted(() => ({
  listNonLocalDownloadCacheDeleteChapters: vi.fn(),
  listNonLocalOrdinaryQueuedDownloadChapterIds: vi.fn(),
}));
const scheduler = vi.hoisted(() => ({
  cancel: vi.fn(),
  getSnapshot: vi.fn(),
  waitForSourceTaskSettlement: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: native.invoke }));
vi.mock("../../db/queries/chapter", () => ({ getChapterById: vi.fn() }));
vi.mock("../../db/queries/download-cache", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../db/queries/download-cache")>()),
  listNonLocalDownloadCacheDeleteChapters: queries.listNonLocalDownloadCacheDeleteChapters,
  listNonLocalOrdinaryQueuedDownloadChapterIds: queries.listNonLocalOrdinaryQueuedDownloadChapterIds,
}));
vi.mock("../../db/queries/novel", () => ({ getNovelById: vi.fn() }));
vi.mock("../tauri-runtime", () => ({
  isAndroidRuntime: vi.fn(() => false),
  isTauriRuntime: vi.fn(() => true),
}));
vi.mock("./chapter-download", () => ({
  discardQueuedChapterDownloads: downloadQueue.discardQueuedChapterDownloads,
  waitForChapterDownloadQueueMutations: downloadQueue.waitForChapterDownloadQueueMutations,
}));
vi.mock("./scheduler", () => ({ taskScheduler: scheduler }));

import {
  deleteDownloadCache,
  startDownloadCacheDeleteWorkExecutor,
  type DownloadCacheDeleteResult,
  type DownloadCacheDeleteWork,
} from "./download-cache-delete";
import { getChapterById } from "../../db/queries/chapter";
import { isAndroidRuntime } from "../tauri-runtime";
import { clearAuthoritativeStorageDirs, rememberAuthoritativeChapterStorageDir } from "../chapter-storage-resolution";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((complete) => { resolve = complete; });
  return { promise, resolve };
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
}

function createWork(id: string): DownloadCacheDeleteWork {
  return {
    id, scope: "chapter", targetIds: [7], title: null, status: "queued",
    total: 1, completed: 0, failed: 0, error: null, cancelRequested: false,
    createdAtMs: 1, updatedAtMs: 1, startedAtMs: null, finishedAtMs: null,
  };
}

const deleted: DownloadCacheDeleteResult = {
  workId: "work-1", total: 1, deleted: 1, failed: 0, cancelled: false,
};

const envelope = <T>(value: T) => ({ value, effects: {} });

beforeEach(() => {
  vi.clearAllMocks();
  clearAuthoritativeStorageDirs();
  queries.listNonLocalDownloadCacheDeleteChapters.mockResolvedValue([{
    id: 7, contentBytes: 128, isDownloaded: true, path: "/chapter/7",
    pluginId: "source-a", sourceContentType: "html",
  }]);
  queries.listNonLocalOrdinaryQueuedDownloadChapterIds.mockResolvedValue([]);
  vi.mocked(getChapterById).mockResolvedValue(null);
  vi.mocked(isAndroidRuntime).mockReturnValue(false);
  downloadQueue.waitForChapterDownloadQueueMutations.mockResolvedValue(undefined);
  scheduler.getSnapshot.mockReturnValue({ records: [] });
  scheduler.waitForSourceTaskSettlement.mockResolvedValue(undefined);
  native.invoke.mockImplementation(async (command: string) => {
    if (command === "chapter_download_queue_remove") return envelope(null);
    if (command === "download_cache_delete_work_enqueue") return envelope(createWork("work-1"));
    if (command === "download_cache_delete_work_cancel") return envelope(null);
    if (command === "download_cache_delete_work_run") return envelope(deleted);
    if (command === "download_cache_delete_work_list_resumable") return [];
    throw new Error(`Unexpected invoke command: ${command}`);
  });
});

describe("deleteDownloadCache", () => {
  it("does not run restored deletion work twice while its first execution is active", async () => {
    const finished = deferred<DownloadCacheDeleteResult>();
    const invoke = native.invoke.getMockImplementation()!;
    native.invoke.mockImplementation(async (...args: unknown[]) => {
      if (args[0] === "download_cache_delete_work_run") return envelope(await finished.promise);
      return invoke(...args);
    });
    const options = { existingWork: createWork("work-1"), scope: "chapter" as const, title: "Delete chapter" };
    const first = deleteDownloadCache(options);
    const second = deleteDownloadCache(options);
    await flushMicrotasks();
    try {
      expect(native.invoke.mock.calls.filter(([command]) => command === "download_cache_delete_work_run")).toHaveLength(1);
    } finally {
      finished.resolve(deleted);
      await Promise.all([first, second]);
    }
  });

  it("cancels only target downloads without waiting for network settlement or the download queue", async () => {
    const pending = new Promise<void>(() => {});
    scheduler.getSnapshot.mockReturnValue({ records: [
      { id: "target", kind: "chapter.download", subject: { chapterId: 7 } },
      { id: "other", kind: "chapter.download", subject: { chapterId: 8 } },
    ] });
    scheduler.cancel.mockReturnValue(true);
    scheduler.waitForSourceTaskSettlement.mockReturnValue(pending);
    downloadQueue.waitForChapterDownloadQueueMutations.mockReturnValue(pending);

    await expect(deleteDownloadCache({
      scope: "chapter", targetIds: [7], title: "Delete chapter", workId: "work-1",
    })).resolves.toEqual(deleted);

    expect(scheduler.cancel).toHaveBeenCalledExactlyOnceWith("target");
    expect(downloadQueue.discardQueuedChapterDownloads).toHaveBeenCalledExactlyOnceWith([7]);
    expect(scheduler.waitForSourceTaskSettlement).not.toHaveBeenCalled();
    expect(downloadQueue.waitForChapterDownloadQueueMutations).not.toHaveBeenCalled();
    expect(native.invoke).toHaveBeenCalledWith("chapter_download_queue_remove", { chapterIds: [7] });
    expect(native.invoke).toHaveBeenCalledWith("download_cache_delete_work_run", { workId: "work-1", clearFiles: true });
  });

  it("removes queued work without probing renderer chapter rows", async () => {
    vi.mocked(isAndroidRuntime).mockReturnValue(true);
    queries.listNonLocalDownloadCacheDeleteChapters.mockResolvedValue([]);
    queries.listNonLocalOrdinaryQueuedDownloadChapterIds.mockResolvedValue([77]);

    await expect(deleteDownloadCache({
      scope: "novel", targetIds: [3], title: "Delete novel", workId: "work-1",
    })).resolves.toEqual(deleted);

    expect(native.invoke).toHaveBeenCalledWith("chapter_download_queue_remove", { chapterIds: [77] });
    expect(getChapterById).not.toHaveBeenCalled();
    expect(native.invoke).toHaveBeenCalledWith("download_cache_delete_work_run", { workId: "work-1", clearFiles: true });
  });

  it.each([false, true])("delegates file cleanup and record clearing to Rust in one native run (Android: %s)", async (android) => {
    vi.mocked(isAndroidRuntime).mockReturnValue(android);
    rememberAuthoritativeChapterStorageDir(9, "contents/source/Older-name/9-Moved");
    queries.listNonLocalDownloadCacheDeleteChapters.mockResolvedValue([7, 8, 9].map(id => ({
      id, contentBytes: 1, isDownloaded: true, path: `/chapter/${id}`, pluginId: "source", sourceContentType: "html",
    })));
    const invokeDefault = native.invoke.getMockImplementation()!;
    native.invoke.mockImplementation(async (command: string, args?: unknown) => command === "download_cache_delete_work_enqueue"
      ? envelope({ ...createWork("work-1"), scope: "novel", targetIds: [3], total: 3 })
      : invokeDefault(command, args));

    await expect(deleteDownloadCache({
      scope: "novel", targetIds: [3], title: "Delete work", workId: "work-1",
    })).resolves.toEqual(deleted);

    expect(native.invoke).toHaveBeenCalledWith("download_cache_delete_work_run", {
      workId: "work-1",
      clearFiles: true,
    });
  });

  it("deletes stored content when its source plugin is unavailable", async () => {
    queries.listNonLocalDownloadCacheDeleteChapters.mockResolvedValue([{
      id: 7, contentBytes: 128, isDownloaded: true, path: "/chapter/7",
      pluginId: "missing-source", sourceContentType: "html",
    }]);
    await expect(deleteDownloadCache({
      scope: "chapter", targetIds: [7], title: "Delete chapter", workId: "work-1",
    })).resolves.toEqual(deleted);
    expect(native.invoke.mock.calls.map(([command]) => command)).toEqual([
      "chapter_download_queue_remove", "download_cache_delete_work_enqueue", "download_cache_delete_work_run",
    ]);
  });

  it("preserves native deletion failures", async () => {
    const failure = new Error("Native deletion failed");
    native.invoke.mockImplementation(async (command: string) => {
      if (command === "chapter_download_queue_remove") return envelope(null);
      if (command === "download_cache_delete_work_enqueue") return envelope(createWork("work-1"));
      if (command === "download_cache_delete_work_run") throw failure;
      throw new Error(`Unexpected invoke command: ${command}`);
    });
    await expect(deleteDownloadCache({
      scope: "chapter", targetIds: [7], title: "Delete chapter", workId: "work-1",
    })).rejects.toBe(failure);
  });

  it("cancels restored native work when deletion was already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(deleteDownloadCache({
      existingWork: createWork("work-1"), scope: "all", title: "Clear downloaded content", signal: controller.signal,
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(native.invoke).toHaveBeenCalledExactlyOnceWith("download_cache_delete_work_cancel", { workId: "work-1" });
  });

  it("does not create deletion work after cancellation during target queue removal", async () => {
    const removed = deferred<void>();
    native.invoke.mockImplementation(async (command: string) => {
      if (command === "chapter_download_queue_remove") {
        await removed.promise;
        return envelope(null);
      }
      throw new Error(`Unexpected invoke command: ${command}`);
    });
    const controller = new AbortController();
    const running = deleteDownloadCache({
      scope: "all", title: "Clear downloaded content", workId: "work-1", signal: controller.signal,
    });
    const rejected = expect(running).rejects.toMatchObject({ name: "AbortError" });
    await flushMicrotasks();
    controller.abort();
    removed.resolve();
    await rejected;
    expect(native.invoke).not.toHaveBeenCalledWith("download_cache_delete_work_enqueue", expect.anything());
  });

  it("cancels native work created after the deletion was aborted", async () => {
    const created = deferred<DownloadCacheDeleteWork>();
    native.invoke.mockImplementation(async (command: string) => {
      if (command === "chapter_download_queue_remove") return envelope(null);
      if (command === "download_cache_delete_work_enqueue") return envelope(await created.promise);
      if (command === "download_cache_delete_work_cancel") return envelope(null);
      throw new Error(`Unexpected invoke command: ${command}`);
    });
    const controller = new AbortController();
    const running = deleteDownloadCache({
      scope: "all", title: "Clear downloaded content", workId: "work-1", signal: controller.signal,
    });
    const rejected = expect(running).rejects.toMatchObject({ name: "AbortError" });
    await flushMicrotasks();
    controller.abort();
    created.resolve(createWork("work-1"));
    await rejected;
    expect(native.invoke).toHaveBeenCalledWith("download_cache_delete_work_cancel", { workId: "work-1" });
    expect(native.invoke).not.toHaveBeenCalledWith("download_cache_delete_work_run", expect.anything());
  });

  it("waits for native cancellation before settling an aborted deletion", async () => {
    const run = deferred<DownloadCacheDeleteResult>();
    const started = deferred<void>();
    const cancelled = deferred<void>();
    native.invoke.mockImplementation(async (command: string) => {
      if (command === "chapter_download_queue_remove") return envelope(null);
      if (command === "download_cache_delete_work_enqueue") return envelope(createWork("work-1"));
      if (command === "download_cache_delete_work_cancel") {
        await cancelled.promise;
        return envelope(null);
      }
      if (command === "download_cache_delete_work_run") {
        started.resolve();
        return envelope(await run.promise);
      }
      throw new Error(`Unexpected invoke command: ${command}`);
    });
    const controller = new AbortController();
    const running = deleteDownloadCache({
      scope: "all", title: "Clear downloaded content", workId: "work-1", signal: controller.signal,
    });
    const rejected = expect(running).rejects.toMatchObject({ name: "AbortError" });
    const settled = vi.fn();
    void running.then(settled, settled);
    await started.promise;
    controller.abort();
    run.resolve({ ...deleted, cancelled: true });
    await flushMicrotasks();
    expect(settled).not.toHaveBeenCalled();
    cancelled.resolve();
    await rejected;
    expect(native.invoke).toHaveBeenCalledWith("download_cache_delete_work_cancel", { workId: "work-1" });
  });

  it("resumes pending native work through the download-cache query wrapper", async () => {
    const invokeDefault = native.invoke.getMockImplementation()!;
    native.invoke.mockImplementation(async (command: string, args?: unknown) =>
      command === "download_cache_delete_work_list_resumable"
        ? [createWork("work-1")]
        : invokeDefault(command, args),
    );

    await startDownloadCacheDeleteWorkExecutor("Delete downloaded content");

    expect(native.invoke).toHaveBeenCalledWith("download_cache_delete_work_list_resumable");
    expect(native.invoke).toHaveBeenCalledWith("download_cache_delete_work_run", {
      workId: "work-1",
      clearFiles: true,
    });
  });
});
