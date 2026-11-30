/** Reading progress value at which a chapter is considered finished (matches Rust `db/chapter.rs`). */
export const FINISHED_PROGRESS = 100;

/**
 * Near-end threshold used to force final progress flushes and to guard
 * resetting navigation completion state when reopening or seeking.
 * Intentionally distinct from {@link FINISHED_PROGRESS}.
 */
export const NEAR_END_PROGRESS_THRESHOLD = 97;

export interface ReaderInitialProgressOverride {
  chapterId: number;
  progress: number;
  allowProgressReset?: boolean;
}

export function createInitialProgressOverride(
  chapterId: number,
  initialProgress: number,
): ReaderInitialProgressOverride {
  return {
    chapterId,
    progress: initialProgress,
    allowProgressReset: initialProgress === 0,
  };
}

export function resolveReaderInitialProgressOverride(
  active: boolean,
  chapterId: number,
  routeInitialProgress: number | undefined,
  current: ReaderInitialProgressOverride | null,
): ReaderInitialProgressOverride | null {
  if (!active) return null;
  if (chapterId > 0 && routeInitialProgress !== undefined) {
    return createInitialProgressOverride(chapterId, routeInitialProgress);
  }
  return current?.chapterId === chapterId ? current : null;
}

export function resolveActiveInitialProgressOverride(
  override: ReaderInitialProgressOverride | null,
  activeChapterId: number | null,
  routeChapterId: number,
  fromStart: boolean,
): number | null {
  if (override && override.chapterId === activeChapterId) {
    return override.progress;
  }
  if (fromStart && activeChapterId === routeChapterId) {
    return 0;
  }
  return null;
}

export interface ReaderProgressTransitionInput {
  chapterId: number;
  routeChapterId: number;
  fromStart: boolean;
  nextProgress: number;
  currentOverride: ReaderInitialProgressOverride | null;
  consumedFromStartResetChapterId: number | null;
}

export interface ReaderProgressTransition {
  allowProgressReset: boolean;
  endReachedChapterId: number | null;
  nextConsumedFromStartResetChapterId: number | null;
  nextOverrideRef: ReaderInitialProgressOverride | null;
}

export function resolveReaderProgressTransition({
  chapterId,
  routeChapterId,
  fromStart,
  nextProgress,
  currentOverride,
  consumedFromStartResetChapterId,
}: ReaderProgressTransitionInput): ReaderProgressTransition {
  const overrideAllowsReset = Boolean(
    currentOverride?.chapterId === chapterId &&
      currentOverride.allowProgressReset,
  );
  const routeFromStartAllowsReset = Boolean(
    fromStart &&
      chapterId === routeChapterId &&
      consumedFromStartResetChapterId !== chapterId &&
      currentOverride?.chapterId !== chapterId,
  );
  const allowProgressReset = Boolean(
    nextProgress > 0 && (overrideAllowsReset || routeFromStartAllowsReset),
  );
  const nextConsumedFromStartResetChapterId = allowProgressReset
    ? chapterId
    : consumedFromStartResetChapterId;
  const nextOverrideRef =
    allowProgressReset && currentOverride?.chapterId === chapterId
      ? {
          ...currentOverride,
          progress: nextProgress,
          allowProgressReset: false,
        }
      : currentOverride;

  return {
    allowProgressReset,
    endReachedChapterId:
      nextProgress >= FINISHED_PROGRESS ? chapterId : null,
    nextConsumedFromStartResetChapterId,
    nextOverrideRef,
  };
}

export function applyReaderProgressOverrideUpdate(
  current: ReaderInitialProgressOverride | null,
  {
    chapterId,
    routeChapterId,
    fromStart,
    nextProgress,
    allowProgressReset,
    consumedFromStartResetChapterId,
  }: {
    chapterId: number;
    routeChapterId: number;
    fromStart: boolean;
    nextProgress: number;
    allowProgressReset: boolean;
    consumedFromStartResetChapterId: number | null;
  },
): ReaderInitialProgressOverride | null {
  if (current?.chapterId === chapterId) {
    return {
      ...current,
      progress: nextProgress,
      ...(allowProgressReset ? { allowProgressReset: false } : {}),
    };
  }
  if (fromStart && chapterId === routeChapterId) {
    return {
      chapterId,
      progress: nextProgress,
      allowProgressReset:
        !allowProgressReset &&
        consumedFromStartResetChapterId !== chapterId,
    };
  }
  return current;
}

export function shouldResetProgressOnFromStartOpen(progress: number): boolean {
  return progress > 0 && progress < FINISHED_PROGRESS;
}

export function shouldShowNovelEndCard({
  hasChapterContent,
  chapterId,
  endReachedChapterId,
  isLastChapter,
  novelEndCheckStatus,
}: {
  hasChapterContent: boolean;
  chapterId: number | undefined;
  endReachedChapterId: number | null;
  isLastChapter: boolean;
  novelEndCheckStatus: string;
}): boolean {
  return Boolean(
    hasChapterContent &&
      chapterId !== undefined &&
      endReachedChapterId === chapterId &&
      (isLastChapter || novelEndCheckStatus === "found"),
  );
}

export function shouldCompleteChapterAtNovelEnd({
  showNovelEnd,
  persistenceReady,
  chapter,
  completedEndChapterId,
}: {
  showNovelEnd: boolean;
  persistenceReady: boolean;
  chapter: { id: number; progress: number } | undefined;
  completedEndChapterId: number | null;
}): boolean {
  return Boolean(
    showNovelEnd &&
      persistenceReady &&
      chapter &&
      completedEndChapterId !== chapter.id &&
      chapter.progress < FINISHED_PROGRESS,
  );
}

export function resolveBoundaryPageAction({
  direction,
  chapterId,
  isLastChapter,
}: {
  direction: 1 | -1;
  chapterId: number | undefined;
  isLastChapter: boolean;
}): {
  shouldFinishChapter: boolean;
  endReachedChapterId: number | null;
  skipCompleteOnAdjacent: boolean;
} {
  if (direction === 1 && chapterId !== undefined) {
    return {
      shouldFinishChapter: true,
      endReachedChapterId: isLastChapter ? chapterId : null,
      skipCompleteOnAdjacent: true,
    };
  }
  return {
    shouldFinishChapter: false,
    endReachedChapterId: null,
    skipCompleteOnAdjacent: false,
  };
}

export function completeChapterAtReadingEnd({
  chapterId,
  persistenceReady,
  markCompleted,
  completeContentAtEnd,
  onFallbackComplete,
}: {
  chapterId: number | undefined;
  persistenceReady: boolean;
  markCompleted: (chapterId: number) => void;
  completeContentAtEnd: () => boolean;
  onFallbackComplete: (progress: number) => void;
}): void {
  if (chapterId === undefined || !persistenceReady) return;
  markCompleted(chapterId);
  if (!completeContentAtEnd()) {
    onFallbackComplete(FINISHED_PROGRESS);
  }
}

export function shouldFlushProgressValue(
  roundedProgress: number,
  lastSavedProgress: number,
): boolean {
  return (
    roundedProgress >= NEAR_END_PROGRESS_THRESHOLD ||
    Math.abs(roundedProgress - lastSavedProgress) >= 1
  );
}

export function shouldResetNavigationCompletion(progress: number): boolean {
  return progress < NEAR_END_PROGRESS_THRESHOLD;
}

export function applyOptimisticChapterProgress<
  T extends { progress: number; readAt: number | null },
>(
  chapter: T,
  {
    progress,
    recordHistory,
    allowProgressReset,
    nowSeconds = Math.floor(Date.now() / 1000),
  }: {
    progress: number;
    recordHistory: boolean;
    allowProgressReset?: boolean;
    nowSeconds?: number;
  },
): T {
  return {
    ...chapter,
    progress:
      !allowProgressReset && chapter.progress >= FINISHED_PROGRESS
        ? chapter.progress
        : progress,
    readAt:
      !recordHistory || progress <= 0 ? chapter.readAt : nowSeconds,
  };
}

export function shouldMarkUpdatesIndexDirtyOnProgress(
  progress: number,
  allowProgressReset?: boolean,
): boolean {
  return progress >= FINISHED_PROGRESS || Boolean(allowProgressReset);
}
