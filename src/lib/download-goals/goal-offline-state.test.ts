import { beforeEach, expect, it, vi } from "vitest";
import type { NovelDownloadGoal, RememberedNovelChapter } from "../../db/queries/novel-download-goal";
import { goalReadingChapterId, goalTargetChapters, type GoalChapter } from "./goal-targets";

const mocks = vi.hoisted(() => ({
  novels: [] as unknown[],
  chapters: new Map<number, (GoalChapter & { isDownloadQueued: boolean })[]>(),
  excluded: new Map<number, number[]>(),
  failed: [] as { chapterId: number }[],
  plugins: new Set(["source"]),
  queued: new Set<number>(),
  listWindows: vi.fn(),
  listExcluded: vi.fn(),
}));
vi.mock("../../db/queries/chapter", () => ({
  hasStoredChapterContent: (row: { isDownloaded: boolean; contentBytes: number }) => row.isDownloaded || row.contentBytes > 0,
  listDownloadGoalWindowChapters: (...args: unknown[]) => mocks.listWindows(...args),
}));
vi.mock("../../db/queries/novel-download-goal", () => ({
  listDownloadGoalNovels: async () => mocks.novels,
  listDownloadGoalExcludedChapterIdsByNovels: (...args: unknown[]) => mocks.listExcluded(...args),
}));
vi.mock("../plugins/manager", () => ({
  pluginManager: { loadInstalledFromDb: async () => undefined, getPlugin: (id: string) => mocks.plugins.has(id) ? { id } : undefined },
}));
vi.mock("../tasks/chapter-download", () => ({ isChapterDownloadQueued: (id: number) => mocks.queued.has(id) }));
vi.mock("../tasks/chapter-download-failures", () => ({ getChapterDownloadFailureSnapshot: () => mocks.failed }));

import { useDownloadGoalSettingsStore } from "../../store/download-goals";
import { useReaderStore } from "../../store/reader";
import { describeDownloadGoalOfflineStates } from "./goal-offline-state";

const row = (id: number, extra: Record<string, unknown> = {}) => ({
  id, isDownloaded: false, contentBytes: 0, mediaRepairNeeded: false, readAt: null, progress: 0, isDownloadQueued: false, ...extra,
});
const stored = { isDownloaded: true, contentBytes: 5 };
const novel = (id: number, extra: Record<string, unknown> = {}) =>
  ({ id, pluginId: "source", path: `/${id}`, name: `N${id}`, lastReadAt: 1, goal: null, ...extra });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listWindows.mockImplementation(
    async (
      novelIds: readonly number[],
      goal: NovelDownloadGoal,
      remembered: readonly RememberedNovelChapter[],
    ) => {
      const rememberedByNovel = new Map(remembered.map((entry) => [entry.novelId, entry.chapterId]));
      const windows = new Map<number, (GoalChapter & { isDownloadQueued: boolean })[]>();
      for (const novelId of novelIds) {
        const chapters = mocks.chapters.get(novelId) ?? [];
        const anchor = goalReadingChapterId(chapters, rememberedByNovel.get(novelId));
        windows.set(novelId, goalTargetChapters(goal, chapters, anchor));
      }
      return windows;
    },
  );
  mocks.listExcluded.mockImplementation(async (novelIds: readonly number[]) =>
    novelIds.flatMap((novelId) => mocks.excluded.get(novelId) ?? []),
  );
  useDownloadGoalSettingsStore.setState({ automaticGoal: { kind: "keep_ahead", count: 1 } });
  useReaderStore.setState({ lastReadChapterByNovel: { 1: 10, 2: 20, 3: 30, 4: 40, 5: 50 } });
  mocks.novels = [novel(1, { goal: { kind: "entire" } }), novel(2), novel(3), novel(4, { goal: { kind: "entire" } }), novel(5, { pluginId: "gone" }), novel(6)];
  mocks.chapters = new Map([
    [1, [row(10, { progress: 100 }), row(11, stored)]],
    [2, [row(20, { progress: 100 }), row(21, { isDownloadQueued: true })]],
    [3, [row(30, { progress: 100 }), row(31)]],
    [4, [row(40, { ...stored, progress: 100 }), row(41, { ...stored, mediaRepairNeeded: true })]],
    [6, [row(60, { ...stored, progress: 100 }), row(61)]],
  ]);
  mocks.excluded = new Map([[6, [61]]]);
  mocks.failed = [{ chapterId: 31 }];
});

it("reports offline state from the global range in one batched IPC pair while ignoring retained per-work policies", async () => {
  expect(Object.fromEntries(await describeDownloadGoalOfflineStates())).toEqual({
    1: "ready", 2: "downloading", 3: "attention", 4: "attention", 5: "attention", 6: "ready",
  });
  expect(mocks.listWindows).toHaveBeenCalledTimes(1);
  expect(mocks.listExcluded).toHaveBeenCalledTimes(1);
  expect(mocks.listWindows).toHaveBeenCalledWith(
    [1, 2, 3, 4, 6],
    { kind: "keep_ahead", count: 1 },
    [
      { novelId: 1, chapterId: 10 },
      { novelId: 2, chapterId: 20 },
      { novelId: 3, chapterId: 30 },
      { novelId: 4, chapterId: 40 },
    ],
  );
});

it("reports no automatic goal state when the global policy is off despite retained positive policies", async () => {
  useDownloadGoalSettingsStore.getState().setAutomaticGoal({ kind: "none" });
  expect(await describeDownloadGoalOfflineStates()).toEqual(new Map());
});

it("uses the global entire range for offline state", async () => {
  useDownloadGoalSettingsStore.getState().setAutomaticGoal({ kind: "entire" });
  expect((await describeDownloadGoalOfflineStates()).get(1)).toBe("downloading");
});

it("reports downloading when an unfinished partially-read anchor chapter is not yet stored", async () => {
  mocks.chapters.set(1, [row(10, { progress: 45, readAt: 100 }), row(11, stored)]);
  expect((await describeDownloadGoalOfflineStates()).get(1)).toBe("downloading");
});
