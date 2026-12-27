import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SourceAccessRequiredError } from "../plugins/source-access";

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

import { useBrowseStore } from "../../store/browse";
import { taskScheduler } from "../tasks/scheduler";
import { checkForNewChapters, resetAutomaticCheckPacingForTests } from "./check-library-updates";

function makeNovels(pluginId: string, startId: number, count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: startId + index,
    pluginId,
    path: `/novel/${startId + index}`,
    name: `${pluginId} Novel ${startId + index}`,
  }));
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

describe("library.checkUpdates cross-source starvation resistance", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetAutomaticCheckPacingForTests();
    useBrowseStore.setState({ chapterDownloadCooldownSeconds: 0 });
    taskScheduler.cancelActiveTasks({ discardQueued: true });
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
    taskScheduler.hydrateSourceAccessBlocks([]);
    taskScheduler.hydrateDownloadFailureStops({ sourceErrors: {} });
    for (let index = 0; index < 10; index += 1) await Promise.resolve();
  });

  it("checks all 20+ healthy Source B novels without deadlocking when Source A is pre-blocked with 20+ due novels", async () => {
    const blockedNovels = makeNovels("source-a", 1, 22);
    const healthyNovels = makeNovels("source-b", 101, 22);
    mocks.novels = [...blockedNovels, ...healthyNovels];

    taskScheduler.hydrateSourceAccessBlocks([
      {
        challenge: { kind: "cloudflare", url: "https://source-a.example" },
        challengeUrlRedacted: true,
        detectedAt: 1,
        revision: 1,
        scopeKey: "plugin:source-a:site:source-a.example",
        sourceId: "source-a",
        verificationRequested: false,
      },
    ]);

    const result = await checkForNewChapters({
      automatic: true,
      limit: 10,
      novelIds: mocks.novels.map((novel) => novel.id),
    });

    expect(result.checkedNovels).toBe(22);
    expect(result.deferredNovels).toBe(22);
    expect(result.failures).toEqual([]);
    expect(
      mocks.syncNovelFromSource.mock.calls.map(([plugin]) => (plugin as { id: string }).id),
    ).toEqual(Array(22).fill("source-b"));
    expect(hasActiveUpdateCheck()).toBe(false);
  });

  it("defers remaining Source A novels and finishes all 20+ healthy Source B novels when Source A becomes blocked mid-run", async () => {
    const blockedNovels = makeNovels("source-a", 1, 20);
    const healthyNovels = makeNovels("source-b", 101, 20);
    mocks.novels = [...blockedNovels, ...healthyNovels];

    mocks.syncNovelFromSource.mockImplementation(async (plugin: { id: string }, item: { path: string }) => {
      if (plugin.id === "source-a") {
        throw new SourceAccessRequiredError("Challenge required", {
          kind: "captcha",
          url: `https://source-a.example${item.path}`,
        });
      }
      return {
        changed: true,
        changedChapters: 1,
        newChapters: 1,
        novelId: 1,
        chapterCount: 2,
        duplicateChapters: [],
      };
    });

    const result = await checkForNewChapters({
      automatic: true,
      limit: 10,
      novelIds: mocks.novels.map((novel) => novel.id),
    });

    expect(result.checkedNovels).toBe(20);
    expect(result.newChapters).toBe(20);
    expect(result.deferredNovels).toBe(20);
    expect(result.failures).toEqual([]);
    // The challenge block remains registered so the user can verify Source A.
    expect(taskScheduler.getSnapshot().sourceAccessBlocks).toMatchObject([
      {
        challenge: { kind: "captcha", url: "https://source-a.example/novel/1" },
        scopeKey: "plugin:source-a:site:source-a.example",
        sourceId: "source-a",
      },
    ]);
    expect(hasActiveUpdateCheck()).toBe(false);
  });

  it("isolates per-source workers so 20+ slow Source A novels cannot starve healthy Source B", async () => {
    const slowNovels = makeNovels("source-a", 1, 20);
    const fastNovels = makeNovels("source-b", 101, 20);
    mocks.novels = [...slowNovels, ...fastNovels];

    let releaseFirstSlow!: () => void;
    let healthyCompletedCount = 0;
    const allHealthyDoneWhileFirstSlowHeld = new Promise<void>((resolve) => {
      mocks.syncNovelFromSource.mockImplementation(async (plugin: { id: string }, item: { path: string }) => {
        if (plugin.id === "source-a" && item.path === "/novel/1") {
          await new Promise<void>((release) => {
            releaseFirstSlow = release;
          });
        }
        if (plugin.id === "source-b") {
          healthyCompletedCount += 1;
          if (healthyCompletedCount === 20) resolve();
        }
        return {
          changed: false,
          changedChapters: 0,
          newChapters: 0,
          novelId: 1,
          chapterCount: 1,
          duplicateChapters: [],
        };
      });
    });

    const checkPromise = checkForNewChapters({
      automatic: true,
      limit: 10,
      novelIds: mocks.novels.map((novel) => novel.id),
    });

    // All 20 Source B novels finish while Source A's very first novel is still held.
    await allHealthyDoneWhileFirstSlowHeld;
    expect(healthyCompletedCount).toBe(20);

    releaseFirstSlow();
    const result = await checkPromise;
    expect(result.checkedNovels).toBe(40);
    expect(hasActiveUpdateCheck()).toBe(false);
  });
});
