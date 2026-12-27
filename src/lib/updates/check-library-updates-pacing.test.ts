import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useBrowseStore } from "../../store/browse";

const mocks = vi.hoisted(() => ({
  novels: [] as Array<{ id: number; pluginId: string; path: string; name: string }>,
  syncNovelFromSource: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (command: string, args?: { novelIds?: number[] }) => {
    if (command === "db_novel_list_for_update_check") {
      if (!args?.novelIds) return mocks.novels;
      const wanted = new Set(args.novelIds);
      return mocks.novels.filter((novel) => wanted.has(novel.id));
    }
    throw new Error(`Unexpected command: ${command}`);
  }),
}));
vi.mock("../../db/queries/chapter", () => ({
  listLibraryUpdatesPage: vi.fn(async () => ({ hasMore: false, nextCursor: null, updates: [] })),
}));
vi.mock("../../db/queries/novel", () => ({
  listLibraryNovelRefreshTargets: vi.fn(async () => mocks.novels),
}));
vi.mock("../../db/queries/novel-freshness", () => ({
  countRecentChecksBySource: vi.fn(async () => new Map()),
  recordNovelCheck: vi.fn(async () => undefined),
}));
vi.mock("../plugins/manager", () => ({
  pluginManager: {
    getPlugin: (id: string) => ({
      id,
      name: `Source ${id}`,
      getBaseUrl: () => `https://${id}.example`,
    }),
    getPluginForExecutor: (id: string) => ({
      id,
      name: `Source ${id}`,
      getBaseUrl: () => `https://${id}.example`,
    }),
  },
}));
vi.mock("../plugins/sync-novel", () => ({
  syncNovelFromSource: mocks.syncNovelFromSource,
}));

import { taskScheduler, SNAPSHOT_FLUSH_MIN_INTERVAL_MS } from "../tasks/scheduler";
import { MIN_AUTOMATIC_CHECK_COOLDOWN_MS } from "./check-cadence";
import {
  cancelLibraryUpdateCheck,
  checkForNewChapters,
  checkNovelForNewChapters,
  resetAutomaticCheckPacingForTests,
} from "./check-library-updates";

function makeNovel(id: number, pluginId = "source-a") {
  return {
    id,
    pluginId,
    path: `/novel/${id}`,
    name: `${pluginId} Novel ${id}`,
  };
}

function hasActiveUpdateCheck(): boolean {
  return taskScheduler
    .getSnapshot()
    .records.some(
      (record) =>
        record.kind === "library.checkUpdates" &&
        (record.status === "queued" || record.status === "running"),
    );
}

async function flushMicrotasks(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

describe("automatic library update check per-source pacing", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    vi.clearAllMocks();
    resetAutomaticCheckPacingForTests();
    useBrowseStore.setState({ chapterDownloadCooldownSeconds: 10 });
    taskScheduler.cancelActiveTasks({ discardQueued: true });
    taskScheduler.resumeTaskGroup("libraryUpdates");
    taskScheduler.hydrateSourceAccessBlocks([]);
    taskScheduler.hydrateDownloadFailureStops({ sourceErrors: {} });
    taskScheduler.setNetworkAvailable(true);
    taskScheduler.setBackgroundExecutionSuspended(false);
    mocks.novels = [];
    mocks.syncNovelFromSource.mockResolvedValue({
      changed: false,
      changedChapters: 0,
      newChapters: 0,
      novelId: 1,
      chapterCount: 1,
      duplicateChapters: [],
    });
  });

  afterEach(async () => {
    taskScheduler.cancelActiveTasks({ discardQueued: true });
    taskScheduler.resumeTaskGroup("libraryUpdates");
    taskScheduler.hydrateSourceAccessBlocks([]);
    taskScheduler.hydrateDownloadFailureStops({ sourceErrors: {} });
    resetAutomaticCheckPacingForTests();
    await vi.advanceTimersByTimeAsync(SNAPSHOT_FLUSH_MIN_INTERVAL_MS);
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("spaces consecutive automatic checks on the same source by the configured cooldown without trailing delay", async () => {
    mocks.novels = [makeNovel(1), makeNovel(2), makeNovel(3)];
    const started: Array<{ path: string; at: number }> = [];
    const baseTime = Date.now();
    mocks.syncNovelFromSource.mockImplementation(async (_plugin, item: { path: string }) => {
      started.push({ path: item.path, at: Date.now() - baseTime });
      return {
        changed: false,
        changedChapters: 0,
        newChapters: 0,
        novelId: 1,
        chapterCount: 1,
        duplicateChapters: [],
      };
    });

    const checkPromise = checkForNewChapters({
      automatic: true,
      limit: 10,
      novelIds: [1, 2, 3],
    });

    await flushMicrotasks();
    expect(started).toEqual([{ path: "/novel/1", at: 0 }]);

    await vi.advanceTimersByTimeAsync(9_999);
    expect(started).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(started).toEqual([
      { path: "/novel/1", at: 0 },
      { path: "/novel/2", at: 10_000 },
    ]);

    await vi.advanceTimersByTimeAsync(9_999);
    expect(started).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(1);
    const result = await checkPromise;
    expect(started).toEqual([
      { path: "/novel/1", at: 0 },
      { path: "/novel/2", at: 10_000 },
      { path: "/novel/3", at: 20_000 },
    ]);
    expect(result.checkedNovels).toBe(3);
    expect(Date.now() - baseTime).toBe(20_000);
    expect(hasActiveUpdateCheck()).toBe(false);
  });

  it("applies the minimum cooldown floor when configured cooldown is 1s and disables pacing when 0s", async () => {
    useBrowseStore.setState({ chapterDownloadCooldownSeconds: 1 });
    mocks.novels = [makeNovel(1), makeNovel(2)];
    const started: number[] = [];
    const baseTime = Date.now();
    mocks.syncNovelFromSource.mockImplementation(async () => {
      started.push(Date.now() - baseTime);
      return {
        changed: false,
        changedChapters: 0,
        newChapters: 0,
        novelId: 1,
        chapterCount: 1,
        duplicateChapters: [],
      };
    });

    const paced = checkForNewChapters({ automatic: true, limit: 10, novelIds: [1, 2] });
    await flushMicrotasks();
    expect(started).toEqual([0]);

    await vi.advanceTimersByTimeAsync(MIN_AUTOMATIC_CHECK_COOLDOWN_MS - 1);
    expect(started).toEqual([0]);

    await vi.advanceTimersByTimeAsync(1);
    await paced;
    expect(started).toEqual([0, MIN_AUTOMATIC_CHECK_COOLDOWN_MS]);

    // Turning cooldown off removes inter-check waiting immediately.
    useBrowseStore.setState({ chapterDownloadCooldownSeconds: 0 });
    started.length = 0;
    const unpacedStart = Date.now();
    mocks.syncNovelFromSource.mockImplementation(async () => {
      started.push(Date.now() - unpacedStart);
      return {
        changed: false,
        changedChapters: 0,
        newChapters: 0,
        novelId: 1,
        chapterCount: 1,
        duplicateChapters: [],
      };
    });

    await checkForNewChapters({ automatic: true, limit: 10, novelIds: [1, 2] });
    expect(started).toEqual([0, 0]);
  });

  it("paces back-to-back automatic runs for the same source across separate runs", async () => {
    mocks.novels = [makeNovel(1), makeNovel(2)];
    const started: Array<{ path: string; at: number }> = [];
    const baseTime = Date.now();
    mocks.syncNovelFromSource.mockImplementation(async (_plugin, item: { path: string }) => {
      started.push({ path: item.path, at: Date.now() - baseTime });
      return {
        changed: false,
        changedChapters: 0,
        newChapters: 0,
        novelId: 1,
        chapterCount: 1,
        duplicateChapters: [],
      };
    });

    await checkForNewChapters({ automatic: true, limit: 10, novelIds: [1] });
    expect(started).toEqual([{ path: "/novel/1", at: 0 }]);

    await vi.advanceTimersByTimeAsync(3_000);
    const secondRun = checkForNewChapters({ automatic: true, limit: 10, novelIds: [2] });
    await flushMicrotasks();
    expect(started).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(6_999);
    expect(started).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    await secondRun;
    expect(started).toEqual([
      { path: "/novel/1", at: 0 },
      { path: "/novel/2", at: 10_000 },
    ]);
  });

  it("allows independent sources to proceed in parallel without blocking each other during cooldown", async () => {
    mocks.novels = [
      makeNovel(1, "source-a"),
      makeNovel(2, "source-a"),
      makeNovel(101, "source-b"),
      makeNovel(102, "source-b"),
    ];
    const started: Array<{ sourceId: string; path: string; at: number }> = [];
    const baseTime = Date.now();
    mocks.syncNovelFromSource.mockImplementation(async (plugin: { id: string }, item: { path: string }) => {
      started.push({ sourceId: plugin.id, path: item.path, at: Date.now() - baseTime });
      return {
        changed: false,
        changedChapters: 0,
        newChapters: 0,
        novelId: 1,
        chapterCount: 1,
        duplicateChapters: [],
      };
    });

    const checkPromise = checkForNewChapters({
      automatic: true,
      limit: 10,
      novelIds: [1, 2, 101, 102],
    });

    await flushMicrotasks();
    // Both sources run their first novel immediately at t=0 without waiting on each other.
    expect(started).toEqual([
      { sourceId: "source-a", path: "/novel/1", at: 0 },
      { sourceId: "source-b", path: "/novel/101", at: 0 },
    ]);

    await vi.advanceTimersByTimeAsync(10_000);
    const result = await checkPromise;
    expect(started).toEqual([
      { sourceId: "source-a", path: "/novel/1", at: 0 },
      { sourceId: "source-b", path: "/novel/101", at: 0 },
      { sourceId: "source-a", path: "/novel/2", at: 10_000 },
      { sourceId: "source-b", path: "/novel/102", at: 10_000 },
    ]);
    expect(result.checkedNovels).toBe(4);
  });

  it("aborts immediately during a cooldown wait when cancelled without starting the next novel", async () => {
    useBrowseStore.setState({ chapterDownloadCooldownSeconds: 30 });
    mocks.novels = [makeNovel(1), makeNovel(2), makeNovel(3)];

    const checkPromise = checkForNewChapters({
      automatic: true,
      limit: 10,
      novelIds: [1, 2, 3],
    });

    await flushMicrotasks();
    expect(mocks.syncNovelFromSource).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(cancelLibraryUpdateCheck()).toBe(true);
    await expect(checkPromise).rejects.toThrow();

    // Advancing well past the 30s cooldown must not fire any further requests.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.syncNovelFromSource).toHaveBeenCalledTimes(1);
    expect(hasActiveUpdateCheck()).toBe(false);
  });

  it("respects libraryUpdates group pause during cooldown and resumes cleanly", async () => {
    mocks.novels = [makeNovel(1), makeNovel(2), makeNovel(3)];

    const checkPromise = checkForNewChapters({
      automatic: true,
      limit: 10,
      novelIds: [1, 2, 3],
    });

    await flushMicrotasks();
    expect(mocks.syncNovelFromSource).toHaveBeenCalledTimes(1);

    // Pause during cooldown between novel 1 and novel 2.
    await vi.advanceTimersByTimeAsync(2_000);
    taskScheduler.pauseTaskGroup("libraryUpdates");
    await vi.advanceTimersByTimeAsync(SNAPSHOT_FLUSH_MIN_INTERVAL_MS);

    // Even after 60s elapse while paused, novel 2 must not start.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.syncNovelFromSource).toHaveBeenCalledTimes(1);

    // Resuming after cooldown already elapsed starts novel 2 immediately.
    taskScheduler.resumeTaskGroup("libraryUpdates");
    await vi.advanceTimersByTimeAsync(SNAPSHOT_FLUSH_MIN_INTERVAL_MS);
    expect(mocks.syncNovelFromSource).toHaveBeenCalledTimes(2);

    // Pause and resume BEFORE novel 3's 10s cooldown elapses: must still wait the remaining time.
    await vi.advanceTimersByTimeAsync(2_000);
    taskScheduler.pauseTaskGroup("libraryUpdates");
    await vi.advanceTimersByTimeAsync(SNAPSHOT_FLUSH_MIN_INTERVAL_MS);
    await vi.advanceTimersByTimeAsync(1_000);
    taskScheduler.resumeTaskGroup("libraryUpdates");
    await vi.advanceTimersByTimeAsync(SNAPSHOT_FLUSH_MIN_INTERVAL_MS);
    expect(mocks.syncNovelFromSource).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(10_000);
    const result = await checkPromise;
    expect(mocks.syncNovelFromSource).toHaveBeenCalledTimes(3);
    expect(result.checkedNovels).toBe(3);
  });

  it("aborts immediately when cancelled while paused in a cooldown wait", async () => {
    mocks.novels = [makeNovel(1), makeNovel(2)];

    const checkPromise = checkForNewChapters({
      automatic: true,
      limit: 10,
      novelIds: [1, 2],
    });

    await flushMicrotasks();
    expect(mocks.syncNovelFromSource).toHaveBeenCalledTimes(1);

    taskScheduler.pauseTaskGroup("libraryUpdates");
    await vi.advanceTimersByTimeAsync(SNAPSHOT_FLUSH_MIN_INTERVAL_MS);
    expect(cancelLibraryUpdateCheck()).toBe(true);
    await expect(checkPromise).rejects.toThrow();

    taskScheduler.resumeTaskGroup("libraryUpdates");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.syncNovelFromSource).toHaveBeenCalledTimes(1);
    expect(hasActiveUpdateCheck()).toBe(false);
  });

  it("short-circuits immediately during cooldown when a source-access block is raised", async () => {
    useBrowseStore.setState({ chapterDownloadCooldownSeconds: 30 });
    mocks.novels = [
      makeNovel(1, "source-a"),
      makeNovel(2, "source-a"),
      makeNovel(3, "source-a"),
    ];

    const baseTime = Date.now();
    const checkPromise = checkForNewChapters({
      automatic: true,
      limit: 10,
      novelIds: [1, 2, 3],
    });

    await flushMicrotasks();
    expect(mocks.syncNovelFromSource).toHaveBeenCalledTimes(1);

    // Raise a source-access block for source-a 1s into the 30s cooldown.
    await vi.advanceTimersByTimeAsync(1_000);
    taskScheduler.hydrateSourceAccessBlocks([
      {
        challenge: { kind: "cloudflare", url: "https://source-a.example/novel/1" },
        challengeUrlRedacted: true,
        detectedAt: Date.now(),
        revision: 1,
        scopeKey: "plugin:source-a:site:source-a.example",
        sourceId: "source-a",
        verificationRequested: false,
      },
    ]);

    await vi.advanceTimersByTimeAsync(SNAPSHOT_FLUSH_MIN_INTERVAL_MS);
    const result = await checkPromise;

    // Settled far before the 30s cooldown and deferred the remaining 2 novels.
    expect(Date.now() - baseTime).toBeLessThan(5_000);
    expect(result.checkedNovels).toBe(1);
    expect(result.deferredNovels).toBe(2);
    expect(result.failures).toEqual([]);
    expect(mocks.syncNovelFromSource).toHaveBeenCalledTimes(1);
    expect(hasActiveUpdateCheck()).toBe(false);
  });

  it("keeps manual library checks, single-novel refreshes, and joined manual checks responsive", async () => {
    useBrowseStore.setState({ chapterDownloadCooldownSeconds: 30 });
    mocks.novels = [makeNovel(1), makeNovel(2), makeNovel(3)];

    // 1. Standalone manual batch check does not wait for automatic cooldown.
    const manualStart = Date.now();
    const manualResult = await checkForNewChapters({
      automatic: false,
      limit: 10,
      novelIds: [1, 2, 3],
    });
    expect(manualResult.checkedNovels).toBe(3);
    expect(Date.now() - manualStart).toBe(0);
    mocks.syncNovelFromSource.mockClear();

    // 2. Manual single-novel check runs immediately while an automatic check is in cooldown.
    const automaticPromise = checkForNewChapters({
      automatic: true,
      limit: 10,
      novelIds: [1, 2, 3],
    });
    await flushMicrotasks();
    expect(mocks.syncNovelFromSource).toHaveBeenCalledTimes(1);

    const singleStart = Date.now();
    await checkNovelForNewChapters(
      { id: "source-a", name: "Source source-a", getBaseUrl: () => "https://source-a.example" },
      makeNovel(99),
      { priority: "user", title: "Refresh Novel 99" },
    ).promise;
    expect(Date.now() - singleStart).toBe(0);
    expect(mocks.syncNovelFromSource).toHaveBeenCalledTimes(2);

    // 3. Manual batch check joining the active automatic run wakes the cooldown waiter immediately.
    const joinStart = Date.now();
    const joinedPromise = checkForNewChapters({
      limit: 10,
      novelIds: [1, 2, 3],
    });
    await flushMicrotasks();
    const [autoRes, joinedRes] = await Promise.all([automaticPromise, joinedPromise]);
    expect(Date.now() - joinStart).toBe(0);
    expect(autoRes.checkedNovels).toBe(3);
    expect(joinedRes.checkedNovels).toBe(3);
  });

  it("paces consecutive failures until source backoff triggers and then defers immediately", async () => {
    mocks.novels = [makeNovel(1), makeNovel(2), makeNovel(3), makeNovel(4), makeNovel(5)];
    const attemptTimes: number[] = [];
    const baseTime = Date.now();
    mocks.syncNovelFromSource.mockImplementation(async () => {
      attemptTimes.push(Date.now() - baseTime);
      throw new Error("HTTP 429 Too Many Requests");
    });

    const checkPromise = checkForNewChapters({
      automatic: true,
      limit: 10,
      novelIds: [1, 2, 3, 4, 5],
    });

    await flushMicrotasks();
    expect(attemptTimes).toEqual([0]);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(attemptTimes).toEqual([0, 10_000]);

    await vi.advanceTimersByTimeAsync(10_000);
    const result = await checkPromise;

    // 3rd failure triggers backoff; novels 4 and 5 defer immediately at t=20s with no extra cooldown.
    expect(attemptTimes).toEqual([0, 10_000, 20_000]);
    expect(Date.now() - baseTime).toBe(20_000);
    expect(result.failures).toHaveLength(3);
    expect(result.deferredNovels).toBe(2);
  });
});
