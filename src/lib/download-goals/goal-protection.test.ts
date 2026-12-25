import { beforeEach, expect, it, vi } from "vitest";
import type {
  DownloadGoalActiveFilter,
  NovelDownloadGoal,
  RememberedNovelChapter,
} from "../../db/queries/novel-download-goal";
import { goalReadingChapterId, goalTargetChapters, type GoalChapter } from "./goal-targets";

const mocks = vi.hoisted(() => ({
  chapters: [10, 11, 12, 13].map(id => ({ id, isDownloaded: true, contentBytes: 5, mediaRepairNeeded: false, readAt: null as number | null, progress: id <= 11 ? 100 : 0 })) as GoalChapter[],
  listProtected: vi.fn(),
  isProtected: vi.fn(),
}));
vi.mock("../../db/queries/novel-download-goal", () => ({
  listDownloadGoalProtectedChapterIds: (...args: unknown[]) => mocks.listProtected(...args),
  isChapterProtectedByDownloadGoal: (...args: unknown[]) => mocks.isProtected(...args),
}));

import { useDownloadGoalSettingsStore } from "../../store/download-goals";
import { useReaderStore } from "../../store/reader";
import { isChapterGoalProtected, listGoalProtectedChapterIds } from "./goal-protection";

beforeEach(() => {
  mocks.listProtected.mockReset().mockImplementation(
    async (
      _filter: DownloadGoalActiveFilter,
      goal: NovelDownloadGoal,
      _novelIds: readonly number[],
      remembered: readonly RememberedNovelChapter[],
    ) => {
      const anchor = goalReadingChapterId(mocks.chapters, remembered[0]?.chapterId);
      return goalTargetChapters(goal, mocks.chapters, anchor).map((c) => c.id);
    },
  );
  mocks.isProtected.mockReset().mockResolvedValue(true);
  useDownloadGoalSettingsStore.setState({
    automaticGoal: { kind: "keep_ahead", count: 1 },
    automaticActiveWindow: 14,
  });
  useReaderStore.setState({ lastReadChapterByNovel: { 1: 11 } });
});

it("protects the global range in one batched query rather than per-novel chapter loads", async () => {
  expect(await listGoalProtectedChapterIds([1])).toEqual(new Set([12]));
  expect(mocks.listProtected).toHaveBeenCalledOnce();
});

it("also protects an unfinished partially-read anchor chapter alongside its keep-ahead window", async () => {
  mocks.chapters = [10, 11, 12, 13].map(id => ({
    id, isDownloaded: true, contentBytes: 5, mediaRepairNeeded: false, readAt: id === 11 ? 200 : null, progress: id === 10 ? 100 : id === 11 ? 45 : 0,
  }));
  expect(await listGoalProtectedChapterIds([1])).toEqual(new Set([11, 12]));
});

it("protects every covered chapter from cleanup under the global entire policy", async () => {
  useDownloadGoalSettingsStore.getState().setAutomaticGoal({ kind: "entire" });
  expect(await listGoalProtectedChapterIds([1])).toEqual(new Set([10, 11, 12, 13]));
});

it("adds no global goal protection while the global policy is off", async () => {
  useDownloadGoalSettingsStore.getState().setAutomaticGoal({ kind: "none" });
  expect(await listGoalProtectedChapterIds([1])).toEqual(new Set());
  expect(await isChapterGoalProtected(1, 12)).toBe(false);
  expect(mocks.listProtected).not.toHaveBeenCalled();
  expect(mocks.isProtected).not.toHaveBeenCalled();
});

it("shares the configured active window (including unlimited) with automatic download targeting", async () => {
  useDownloadGoalSettingsStore.getState().setAutomaticActiveWindow("unlimited");
  await listGoalProtectedChapterIds([1]);
  expect(mocks.listProtected).toHaveBeenCalledWith(
    { kind: "all" },
    { kind: "keep_ahead", count: 1 },
    [1],
    [{ novelId: 1, chapterId: 11 }],
  );

  useDownloadGoalSettingsStore.getState().setAutomaticActiveWindow(30);
  await listGoalProtectedChapterIds([1]);
  expect(mocks.listProtected).toHaveBeenLastCalledWith(
    { kind: "since", seconds: expect.any(Number) },
    { kind: "keep_ahead", count: 1 },
    [1],
    [{ novelId: 1, chapterId: 11 }],
  );

  await expect(isChapterGoalProtected(1, 12)).resolves.toBe(true);
  expect(mocks.isProtected).toHaveBeenCalledWith(
    { kind: "since", seconds: expect.any(Number) },
    { kind: "keep_ahead", count: 1 },
    1,
    12,
    11,
  );
});
