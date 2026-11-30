import { describe, expect, it, vi } from "vitest";
import {
  applyOptimisticChapterProgress,
  applyReaderProgressOverrideUpdate,
  completeChapterAtReadingEnd,
  createInitialProgressOverride,
  FINISHED_PROGRESS,
  NEAR_END_PROGRESS_THRESHOLD,
  resolveActiveInitialProgressOverride,
  resolveBoundaryPageAction,
  resolveReaderInitialProgressOverride,
  resolveReaderProgressTransition,
  shouldCompleteChapterAtNovelEnd,
  shouldFlushProgressValue,
  shouldMarkUpdatesIndexDirtyOnProgress,
  shouldResetNavigationCompletion,
  shouldResetProgressOnFromStartOpen,
  shouldShowNovelEndCard,
} from "./progress-policy";

describe("reader progress policy", () => {
  it("keeps finished progress (100) distinct from near-end flush/reset threshold (97)", () => {
    expect(FINISHED_PROGRESS).toBe(100);
    expect(NEAR_END_PROGRESS_THRESHOLD).toBe(97);

    expect(shouldFlushProgressValue(96, 96)).toBe(false);
    expect(shouldFlushProgressValue(97, 97)).toBe(true);
    expect(shouldFlushProgressValue(51, 50)).toBe(true);

    expect(shouldResetNavigationCompletion(96.9)).toBe(true);
    expect(shouldResetNavigationCompletion(97)).toBe(false);
    expect(shouldResetNavigationCompletion(100)).toBe(false);
  });

  it("consumes allowProgressReset only on positive progress movement", () => {
    const initial = createInitialProgressOverride(42, 0);
    expect(initial).toEqual({
      chapterId: 42,
      progress: 0,
      allowProgressReset: true,
    });

    const zeroMove = resolveReaderProgressTransition({
      chapterId: 42,
      routeChapterId: 42,
      fromStart: true,
      nextProgress: 0,
      currentOverride: initial,
      consumedFromStartResetChapterId: null,
    });
    expect(zeroMove.allowProgressReset).toBe(false);
    expect(zeroMove.nextConsumedFromStartResetChapterId).toBeNull();
    expect(zeroMove.nextOverrideRef).toEqual(initial);

    const positiveMove = resolveReaderProgressTransition({
      chapterId: 42,
      routeChapterId: 42,
      fromStart: true,
      nextProgress: 18,
      currentOverride: initial,
      consumedFromStartResetChapterId: null,
    });
    expect(positiveMove.allowProgressReset).toBe(true);
    expect(positiveMove.nextConsumedFromStartResetChapterId).toBe(42);
    expect(positiveMove.nextOverrideRef).toEqual({
      chapterId: 42,
      progress: 18,
      allowProgressReset: false,
    });
    expect(
      applyReaderProgressOverrideUpdate(initial, {
        chapterId: 42,
        routeChapterId: 42,
        fromStart: true,
        nextProgress: 18,
        allowProgressReset: true,
        consumedFromStartResetChapterId: 42,
      }),
    ).toEqual({
      chapterId: 42,
      progress: 18,
      allowProgressReset: false,
    });

    const followUp = resolveReaderProgressTransition({
      chapterId: 42,
      routeChapterId: 42,
      fromStart: true,
      nextProgress: 45,
      currentOverride: positiveMove.nextOverrideRef,
      consumedFromStartResetChapterId: 42,
    });
    expect(followUp.allowProgressReset).toBe(false);
  });

  it("resolves active overrides and route reset behavior", () => {
    const override = createInitialProgressOverride(10, 0);
    expect(resolveReaderInitialProgressOverride(false, 10, 0, override)).toBeNull();
    expect(resolveReaderInitialProgressOverride(true, 10, undefined, override)).toBe(override);
    expect(resolveReaderInitialProgressOverride(true, 11, undefined, override)).toBeNull();

    expect(resolveActiveInitialProgressOverride(override, 10, 10, false)).toBe(0);
    expect(resolveActiveInitialProgressOverride(null, 10, 10, true)).toBe(0);
    expect(resolveActiveInitialProgressOverride(null, 10, 10, false)).toBeNull();

    expect(shouldResetProgressOnFromStartOpen(0)).toBe(false);
    expect(shouldResetProgressOnFromStartOpen(45)).toBe(true);
    expect(shouldResetProgressOnFromStartOpen(100)).toBe(false);
  });

  it("evaluates end-of-chapter completion and boundary actions", () => {
    expect(
      resolveBoundaryPageAction({ direction: 1, chapterId: 10, isLastChapter: true }),
    ).toEqual({
      shouldFinishChapter: true,
      endReachedChapterId: 10,
      skipCompleteOnAdjacent: true,
    });
    expect(
      resolveBoundaryPageAction({ direction: -1, chapterId: 10, isLastChapter: true }),
    ).toEqual({
      shouldFinishChapter: false,
      endReachedChapterId: null,
      skipCompleteOnAdjacent: false,
    });

    expect(
      shouldShowNovelEndCard({
        hasChapterContent: true,
        chapterId: 10,
        endReachedChapterId: 10,
        isLastChapter: true,
        novelEndCheckStatus: "idle",
      }),
    ).toBe(true);
    expect(
      shouldCompleteChapterAtNovelEnd({
        showNovelEnd: true,
        persistenceReady: true,
        chapter: { id: 10, progress: 50 },
        completedEndChapterId: null,
      }),
    ).toBe(true);
    expect(
      shouldCompleteChapterAtNovelEnd({
        showNovelEnd: true,
        persistenceReady: true,
        chapter: { id: 10, progress: 100 },
        completedEndChapterId: null,
      }),
    ).toBe(false);

    const markCompleted = vi.fn();
    const onFallbackComplete = vi.fn();
    completeChapterAtReadingEnd({
      chapterId: 10,
      persistenceReady: true,
      markCompleted,
      completeContentAtEnd: () => false,
      onFallbackComplete,
    });
    expect(markCompleted).toHaveBeenCalledWith(10);
    expect(onFallbackComplete).toHaveBeenCalledWith(FINISHED_PROGRESS);
  });

  it("applies optimistic chapter progress and dirty-index rules", () => {
    const finished = { progress: 100, readAt: 500 };
    expect(
      applyOptimisticChapterProgress(finished, {
        progress: 20,
        recordHistory: true,
        nowSeconds: 900,
      }),
    ).toEqual({ progress: 100, readAt: 900 });
    expect(
      applyOptimisticChapterProgress(finished, {
        progress: 20,
        recordHistory: true,
        allowProgressReset: true,
        nowSeconds: 900,
      }),
    ).toEqual({ progress: 20, readAt: 900 });
    expect(
      applyOptimisticChapterProgress(finished, {
        progress: 20,
        recordHistory: false,
        nowSeconds: 900,
      }),
    ).toEqual({ progress: 100, readAt: 500 });

    expect(shouldMarkUpdatesIndexDirtyOnProgress(99)).toBe(false);
    expect(shouldMarkUpdatesIndexDirtyOnProgress(100)).toBe(true);
    expect(shouldMarkUpdatesIndexDirtyOnProgress(20, true)).toBe(true);
  });
});
