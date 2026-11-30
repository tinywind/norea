import { beforeEach, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("../../lib/observability", () => ({
  startPerformanceObservation: () => () => undefined,
  recordPerformanceObservation: () => undefined,
}));

import {
  excludeChaptersFromDownloadGoals,
  getNovelDownloadGoal,
  isChapterProtectedByDownloadGoal,
  listDownloadGoalExcludedChapterIds,
  listDownloadGoalExcludedChapterIdsByNovels,
  listDownloadGoalNovels,
  listDownloadGoalProtectedChapterIds,
  listGoalNovelIdsForDownloadScope,
  listLibraryNovelsWithoutDownloadGoal,
  listNovelDownloadGoals,
  resumeStoppedNovelDownloadGoal,
  resumeStoppedNovelDownloadGoals,
  setNovelDownloadGoal,
  setNovelDownloadGoals,
} from "./novel-download-goal";

beforeEach(() => {
  invokeMock.mockReset();
});

it("stores, reads, lists, and clears novel download goals via Rust IPC", async () => {
  invokeMock
    .mockResolvedValueOnce({ value: 1, effects: {} })
    .mockResolvedValueOnce({
      novelId: 1,
      goal: { kind: "keep_ahead", count: 3 },
      updatedAt: 10,
    })
    .mockResolvedValueOnce([
      { novelId: 1, goal: { kind: "keep_ahead", count: 3 }, updatedAt: 10 },
    ])
    .mockResolvedValueOnce({ value: 1, effects: {} });

  await expect(
    setNovelDownloadGoal(1, { kind: "keep_ahead", count: 3 }, 10),
  ).resolves.toBe(1);
  await expect(getNovelDownloadGoal(1)).resolves.toEqual({
    novelId: 1,
    goal: { kind: "keep_ahead", count: 3 },
    updatedAt: 10,
  });
  await expect(listNovelDownloadGoals()).resolves.toHaveLength(1);
  await expect(setNovelDownloadGoal(1, null, 20)).resolves.toBe(1);

  expect(invokeMock).toHaveBeenNthCalledWith(1, "db_novel_goal_set", {
    novelId: 1,
    goal: { kind: "keep_ahead", count: 3 },
    now: 10,
  });
  expect(invokeMock).toHaveBeenNthCalledWith(4, "db_novel_goal_set", {
    novelId: 1,
    goal: null,
    now: 20,
  });
});

it("short-circuits none activeFilter or empty id sets and deduplicates safe integer ids", async () => {
  await expect(listDownloadGoalNovels({ kind: "none" })).resolves.toEqual([]);
  await expect(listDownloadGoalNovels({ kind: "since", seconds: 400 }, [])).resolves.toEqual([]);
  await expect(listGoalNovelIdsForDownloadScope("novel", [], { kind: "since", seconds: 400 })).resolves.toEqual([]);
  await expect(listGoalNovelIdsForDownloadScope("all", [], { kind: "none" })).resolves.toEqual([]);
  await excludeChaptersFromDownloadGoals([]);
  expect(invokeMock).not.toHaveBeenCalled();

  invokeMock
    .mockResolvedValueOnce([
      {
        id: 3,
        pluginId: "source",
        path: "/active",
        name: "Active",
        lastReadAt: 500,
        goal: null,
      },
    ])
    .mockResolvedValueOnce([2])
    .mockResolvedValueOnce([]);

  await expect(
    listDownloadGoalNovels({ kind: "since", seconds: 400 }, [3, 4, 3, Number.NaN]),
  ).resolves.toHaveLength(1);
  expect(invokeMock).toHaveBeenNthCalledWith(1, "db_novel_goal_list_novels", {
    activeFilter: { kind: "since", seconds: 400 },
    novelIds: [3, 4],
    mode: "queued",
  });

  await expect(
    listGoalNovelIdsForDownloadScope("chapter", [10, 20, 20], { kind: "since", seconds: 400 }),
  ).resolves.toEqual([2]);
  expect(invokeMock).toHaveBeenNthCalledWith(
    2,
    "db_novel_goal_list_ids_for_scope",
    {
      scope: "chapter",
      ids: [10, 20],
      activeFilter: { kind: "since", seconds: 400 },
      mode: "queued",
    },
  );

  await expect(listDownloadGoalNovels({ kind: "all" })).resolves.toEqual([]);
  expect(invokeMock).toHaveBeenNthCalledWith(3, "db_novel_goal_list_novels", {
    activeFilter: { kind: "all" },
    novelIds: null,
    mode: "queued",
  });
});

it("routes exclusions, resumeStoppedNovelDownloadGoal, and novels without goals", async () => {
  invokeMock
    .mockResolvedValueOnce({ value: null, effects: {} })
    .mockResolvedValueOnce([10, 11])
    .mockResolvedValueOnce({ value: 1, effects: {} })
    .mockResolvedValueOnce([{ id: 1, pluginId: "source" }]);

  await excludeChaptersFromDownloadGoals([11, 10, 11], 5);
  await expect(listDownloadGoalExcludedChapterIds(1)).resolves.toEqual([10, 11]);
  await expect(resumeStoppedNovelDownloadGoal(1)).resolves.toBe(1);
  await expect(listLibraryNovelsWithoutDownloadGoal()).resolves.toEqual([
    { id: 1, pluginId: "source" },
  ]);

  expect(invokeMock).toHaveBeenNthCalledWith(
    1,
    "db_novel_goal_exclude_chapters",
    {
      chapterIds: [11, 10],
      now: 5,
    },
  );
  expect(invokeMock).toHaveBeenNthCalledWith(
    3,
    "db_novel_goal_resume_stopped",
    { novelId: 1 },
  );
});

it("batches multi-novel goal writes, exclusions, and protection queries with short-circuiting", async () => {
  await expect(setNovelDownloadGoals([], { kind: "none" }, 10)).resolves.toBe(0);
  await expect(resumeStoppedNovelDownloadGoals([])).resolves.toEqual([]);
  await expect(listDownloadGoalExcludedChapterIdsByNovels([])).resolves.toEqual([]);
  await expect(
    listDownloadGoalProtectedChapterIds({ kind: "none" }, { kind: "entire" }, [1], []),
  ).resolves.toEqual([]);
  await expect(
    isChapterProtectedByDownloadGoal({ kind: "all" }, { kind: "none" }, 1, 10),
  ).resolves.toBe(false);
  expect(invokeMock).not.toHaveBeenCalled();

  invokeMock
    .mockResolvedValueOnce({ value: 2, effects: {} })
    .mockResolvedValueOnce({ value: [1, 2], effects: {} })
    .mockResolvedValueOnce([11, 21])
    .mockResolvedValueOnce([12, 22])
    .mockResolvedValueOnce(true);

  await expect(setNovelDownloadGoals([1, 2, 1, Number.NaN], { kind: "none" }, 15)).resolves.toBe(2);
  await expect(resumeStoppedNovelDownloadGoals([2, 1, 2])).resolves.toEqual([1, 2]);
  await expect(listDownloadGoalExcludedChapterIdsByNovels([1, 2, 1])).resolves.toEqual([11, 21]);
  await expect(
    listDownloadGoalProtectedChapterIds(
      { kind: "all" },
      { kind: "keep_ahead", count: 2 },
      [1, 2, 1],
      [{ novelId: 1, chapterId: 10 }],
    ),
  ).resolves.toEqual([12, 22]);
  await expect(
    isChapterProtectedByDownloadGoal(
      { kind: "all" },
      { kind: "keep_ahead", count: 2 },
      1,
      12,
      10,
    ),
  ).resolves.toBe(true);

  expect(invokeMock).toHaveBeenNthCalledWith(1, "db_novel_goal_set_many", {
    novelIds: [1, 2],
    goal: { kind: "none" },
    now: 15,
  });
  expect(invokeMock).toHaveBeenNthCalledWith(2, "db_novel_goal_resume_stopped_many", {
    novelIds: [2, 1],
  });
  expect(invokeMock).toHaveBeenNthCalledWith(
    3,
    "db_novel_goal_list_excluded_chapter_ids_by_novels",
    { novelIds: [1, 2], mode: "queued" },
  );
  expect(invokeMock).toHaveBeenNthCalledWith(
    4,
    "db_novel_goal_list_protected_chapter_ids",
    {
      activeFilter: { kind: "all" },
      goal: { kind: "keep_ahead", count: 2 },
      novelIds: [1, 2],
      rememberedChapters: [{ novelId: 1, chapterId: 10 }],
      mode: "queued",
    },
  );
  expect(invokeMock).toHaveBeenNthCalledWith(
    5,
    "db_novel_goal_is_chapter_protected",
    {
      activeFilter: { kind: "all" },
      goal: { kind: "keep_ahead", count: 2 },
      novelId: 1,
      chapterId: 12,
      rememberedChapterId: 10,
      mode: "queued",
    },
  );
});
