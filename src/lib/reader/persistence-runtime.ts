import {
  markChapterOpened,
  updateChapterProgress,
} from "../../db/queries/chapter";
import { recordUserResume } from "../../db/user-state";
import { registerBeforeAppSuspend } from "../app-lifecycle";
import { describeError } from "../errors";
import { beginPendingReaderWrite } from "../tasks/sync-runtime";
import { markUpdatesIndexDirty } from "../updates/update-index-events";
import { requestUserStateFlush } from "../user-state/events";
import type { PortableReaderAnchor } from "../user-state/types";
import { useContentSyncStore } from "../../store/content-sync";
import {
  getPortableReaderAnchor,
  isApplyingSharedReaderResume,
  useReaderStore,
} from "../../store/reader";
import { useUserStateStore } from "../../store/user-state";
import { shouldMarkUpdatesIndexDirtyOnProgress } from "./progress-policy";

export interface ReaderProgressUpdate {
  chapterId: number;
  novelId: number;
  progress: number;
  allowProgressReset?: boolean;
}

export interface ReaderProgressWriteInput extends ReaderProgressUpdate {
  recordHistory: boolean;
  anchor: PortableReaderAnchor | null;
  openedAt: number;
}

export function reportReaderResumeFailure(error: unknown): void {
  const server = useContentSyncStore.getState().serverUrl;
  if (server) {
    useUserStateStore.getState().setRuntime(server, "error", describeError(error));
  }
  console.warn("[user-state] reading position could not be recorded", error);
}

export interface ReaderPersistenceQueue {
  enqueueWrite: <T>(write: () => Promise<T>) => Promise<T>;
  trackPendingFlush: <T>(run: () => Promise<T>) => void;
  drain: () => Promise<void>;
  registerSuspendDrain: () => () => void;
}

export function createReaderPersistenceQueue(): ReaderPersistenceQueue {
  let writeQueue: Promise<unknown> = Promise.resolve();
  const pendingFlushes = new Set<Promise<unknown>>();

  const enqueueWrite = <T,>(write: () => Promise<T>): Promise<T> => {
    const endWrite = beginPendingReaderWrite();
    const run = writeQueue
      .catch(() => undefined)
      .then(write)
      .finally(endWrite);
    writeQueue = run.catch(() => undefined);
    return run;
  };

  const trackPendingFlush = <T,>(run: () => Promise<T>): void => {
    const endPendingWrite = beginPendingReaderWrite();
    let promise: Promise<T>;
    try {
      promise = run();
    } catch {
      endPendingWrite();
      return;
    }
    const pending = promise
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        pendingFlushes.delete(pending);
        endPendingWrite();
      });
    pendingFlushes.add(pending);
  };

  const drain = async (): Promise<void> => {
    for (;;) {
      const flushes = [...pendingFlushes];
      const tail = writeQueue;
      await Promise.all([
        tail.then(() => undefined, () => undefined),
        ...flushes,
      ]);
      if (pendingFlushes.size === 0 && writeQueue === tail) {
        return;
      }
    }
  };

  const registerSuspendDrain = (): (() => void) =>
    registerBeforeAppSuspend(drain, "drain");

  return {
    enqueueWrite,
    trackPendingFlush,
    drain,
    registerSuspendDrain,
  };
}

export function captureReaderProgressWriteInput(
  update: ReaderProgressUpdate,
  recordHistory: boolean,
): ReaderProgressWriteInput {
  return {
    ...update,
    recordHistory,
    anchor: getPortableReaderAnchor(
      useReaderStore.getState().chapterScrollAnchors[update.chapterId],
    ),
    openedAt: Math.floor(Date.now() / 1000),
  };
}

export function persistReaderProgressWrite(
  queue: ReaderPersistenceQueue,
  {
    chapterId,
    progress,
    recordHistory,
    allowProgressReset,
    anchor,
    openedAt,
  }: ReaderProgressWriteInput,
): Promise<void> {
  return queue.enqueueWrite(async () => {
    await updateChapterProgress(chapterId, progress, {
      recordHistory,
      allowProgressReset,
    });
    if (recordHistory) {
      await recordUserResume(chapterId, anchor, openedAt);
    }
  });
}

export function persistReaderChapterOpened(
  queue: ReaderPersistenceQueue,
  {
    chapterId,
    onPersisted,
  }: {
    chapterId: number;
    onPersisted?: () => void;
  },
): void {
  const anchor = getPortableReaderAnchor(
    useReaderStore.getState().chapterScrollAnchors[chapterId],
  );
  const openedAt = Math.floor(Date.now() / 1000);
  void queue
    .enqueueWrite(async () => {
      await markChapterOpened(chapterId);
      await recordUserResume(chapterId, anchor, openedAt);
    })
    .then(() => {
      requestUserStateFlush();
      onPersisted?.();
    })
    .catch(reportReaderResumeFailure);
}

export function subscribeReaderScrollAnchorPersistence(
  queue: ReaderPersistenceQueue,
  {
    chapterId,
    isIncognito,
  }: {
    chapterId: number;
    isIncognito: () => boolean;
  },
): () => void {
  return useReaderStore.subscribe((state, previous) => {
    if (
      isApplyingSharedReaderResume() ||
      isIncognito() ||
      state.chapterScrollAnchors[chapterId] ===
        previous.chapterScrollAnchors[chapterId]
    ) {
      return;
    }
    const anchor = getPortableReaderAnchor(
      state.chapterScrollAnchors[chapterId],
    );
    const prior = getPortableReaderAnchor(
      previous.chapterScrollAnchors[chapterId],
    );
    if (JSON.stringify(anchor) === JSON.stringify(prior)) return;
    const openedAt = Math.floor(Date.now() / 1000);
    void queue
      .enqueueWrite(() => recordUserResume(chapterId, anchor, openedAt))
      .catch(reportReaderResumeFailure);
  });
}

export function notifyReaderProgressPersisted(
  progress: number,
  allowProgressReset?: boolean,
): void {
  if (shouldMarkUpdatesIndexDirtyOnProgress(progress, allowProgressReset)) {
    markUpdatesIndexDirty("read-progress");
  }
}
