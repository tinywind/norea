import { afterEach, describe, expect, it } from "vitest";
import { useUpdatesStore } from "./updates";

const initialState = useUpdatesStore.getInitialState();

afterEach(() => {
  useUpdatesStore.setState(initialState, true);
});

describe("updates store check results", () => {
  const result = (failedNovelIds: number[], newChapters = 0) => ({
    checkedNovels: 1,
    deferredNovels: 0,
    newChapters,
    skippedNovels: 0,
    failures: failedNovelIds.map((novelId) => ({
      novelId,
      novelName: `Novel ${novelId}`,
      pluginId: "s",
      reason: { kind: "error" as const, message: "x" },
    })),
  });

  it("keeps the failures of novels a retry did not cover", () => {
    useUpdatesStore.getState().applyCheckResult(result([1, 2, 3]));
    useUpdatesStore.getState().applyCheckResult(result([2]), [1, 2]);
    expect(
      useUpdatesStore
        .getState()
        .lastCheckResult?.failures.map((failure) => failure.novelId),
    ).toEqual([3, 2]);
    useUpdatesStore.getState().applyCheckResult(result([]));
    expect(useUpdatesStore.getState().lastCheckResult?.failures).toEqual([]);
  });

  it("stores only summary metadata and omits paginated rows from Zustand state", () => {
    useUpdatesStore.getState().applyCheckResult({
      ...result([], 4),
      hasMoreUpdates: true,
      nextUpdateCursor: null,
      updates: [],
    } as Parameters<ReturnType<typeof useUpdatesStore.getState>["applyCheckResult"]>[0]);

    expect(useUpdatesStore.getState().lastCheckResult).toEqual({
      checkedNovels: 1,
      deferredNovels: 0,
      failures: [],
      newChapters: 4,
      skippedNovels: 0,
    });
  });
});

describe("updates store views", () => {
  it("tracks the selected updates scope independently of check results", () => {
    useUpdatesStore.getState().setView("backlog");
    expect(useUpdatesStore.getState().view).toBe("backlog");

    useUpdatesStore.getState().applyCheckResult({
      checkedNovels: 1,
      deferredNovels: 0,
      newChapters: 1,
      skippedNovels: 0,
      failures: [],
    });
    expect(useUpdatesStore.getState().view).toBe("backlog");
    expect(useUpdatesStore.getState().lastCheckResult?.newChapters).toBe(1);
  });
});
