import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { RefObject } from "react";
import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import {
  getChapterById,
  markChapterOpened,
  updateChapterProgress,
  type ChapterListRow,
} from "../../db/queries/chapter";
import {
  chapterDetailQueryKey,
  chapterListQueryKey,
  invalidateReaderOpenedQueries,
  invalidateReaderProgressQueries,
  novelChaptersQueryKey,
} from "../../lib/reader-query-invalidation";
import type { ReaderChapterRow } from "../../lib/reader-chapter";
import { markUpdatesIndexDirty } from "../../lib/updates/update-index-events";
import { useLibraryStore } from "../../store/library";
import { getPortableReaderAnchor, isApplyingSharedReaderResume, useReaderStore } from "../../store/reader";
import { recordUserResume } from "../../db/user-state";
import type { PortableReaderAnchor } from "../../lib/user-state/types";
import { describeError } from "../../lib/errors";
import { useContentSyncStore } from "../../store/content-sync";
import { useUserStateStore } from "../../store/user-state";
import { registerBeforeAppSuspend } from "../../lib/app-lifecycle";
import { beginPendingReaderWrite } from "../../lib/tasks/sync-runtime";
import { requestUserStateFlush } from "../../lib/user-state/events";
const FINISHED_PROGRESS = 100;

function reportResumeFailure(error: unknown): void {
  const server = useContentSyncStore.getState().serverUrl;
  if (server) useUserStateStore.getState().setRuntime(server, "error", describeError(error));
  console.warn("[user-state] reading position could not be recorded", error);
}

interface ReaderProgressUpdate {
  chapterId: number;
  novelId: number;
  progress: number;
  allowProgressReset?: boolean;
}
export function useReaderPersistence(
  chapter: Pick<ReaderChapterRow, "id" | "novelId" | "content"> | undefined,
  openedChapterRef: RefObject<number | null>,
) {
  const queryClient = useQueryClient();
  const readerWriteQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  const pendingProgressFlushesRef = useRef<Set<Promise<unknown>>>(new Set());
  const incognitoMode = useLibraryStore((state) => state.incognitoMode);
  const incognitoModeRef = useRef(incognitoMode);
  useLayoutEffect(() => {
    incognitoModeRef.current = incognitoMode;
  }, [incognitoMode]);
  const setLastReadChapter = useReaderStore(
    (state) => state.setLastReadChapter,
  );
  const enqueueReaderWrite = useCallback(<T,>(write: () => Promise<T>) => {
    const endWrite = beginPendingReaderWrite();
    const run = readerWriteQueueRef.current
      .catch(() => undefined)
      .then(write)
      .finally(endWrite);
    readerWriteQueueRef.current = run.catch(() => undefined);
    return run;
  }, []);

  useEffect(
    () =>
      registerBeforeAppSuspend(async () => {
        for (;;) {
          const flushes = [...pendingProgressFlushesRef.current];
          const tail = readerWriteQueueRef.current;
          await Promise.all([
            tail.then(() => undefined, () => undefined),
            ...flushes,
          ]);
          if (
            pendingProgressFlushesRef.current.size === 0 &&
            readerWriteQueueRef.current === tail
          ) {
            return;
          }
        }
      }, "drain"),
    [],
  );

  const progressMutation = useMutation({
    meta: { errorPresentation: "toast" },
    mutationFn: ({
      chapterId: targetChapterId,
      progress,
      recordHistory,
      allowProgressReset,
      anchor,
      openedAt,
    }: {
      chapterId: number;
      novelId: number;
      progress: number;
      recordHistory: boolean;
      allowProgressReset?: boolean;
      anchor: PortableReaderAnchor | null;
      openedAt: number;
    }) =>
      enqueueReaderWrite(async () => {
        await updateChapterProgress(targetChapterId, progress, {
          recordHistory,
          allowProgressReset,
        });
        if (recordHistory) await recordUserResume(targetChapterId, anchor, openedAt);
      }),
    onMutate: ({
      chapterId: targetChapterId,
      novelId: targetNovelId,
      progress,
      recordHistory,
      allowProgressReset,
    }) => {
      const detailKey = chapterDetailQueryKey(targetChapterId);
      const listKey = targetNovelId > 0 ? chapterListQueryKey(targetNovelId) : null;
      const novelChaptersKey = targetNovelId > 0 ? novelChaptersQueryKey(targetNovelId) : null;
      const previousDetail =
        queryClient.getQueryData<Awaited<ReturnType<typeof getChapterById>>>(detailKey);
      const previousList = listKey
        ? queryClient.getQueryData<ChapterListRow[]>(listKey)
        : undefined;
      const previousNovelChapters = novelChaptersKey
        ? queryClient.getQueryData<ChapterListRow[]>(novelChaptersKey)
        : undefined;
      const applyProgress = <T extends ChapterListRow>(chapter: T): T => ({
        ...chapter,
        progress:
          !allowProgressReset && chapter.progress >= FINISHED_PROGRESS
            ? chapter.progress
            : progress,
        readAt:
          !recordHistory || progress <= 0
            ? chapter.readAt
            : Math.floor(Date.now() / 1000),
      });
      queryClient.setQueryData<Awaited<ReturnType<typeof getChapterById>>>(
        detailKey,
        (chapter) => (chapter ? applyProgress(chapter) : chapter),
      );
      if (listKey && novelChaptersKey) {
        const updateChapterList = (chapters: ChapterListRow[] | undefined) =>
          chapters?.map((chapter) =>
            chapter.id === targetChapterId ? applyProgress(chapter) : chapter,
          );
        queryClient.setQueryData<ChapterListRow[]>(listKey, updateChapterList);
        queryClient.setQueryData<ChapterListRow[]>(
          novelChaptersKey,
          updateChapterList,
        );
      }
      return {
        detailKey,
        listKey,
        novelChaptersKey,
        previousDetail,
        previousList,
        previousNovelChapters,
      };
    },
    onError: (error, { recordHistory }, context) => {
      if (recordHistory) reportResumeFailure(error);
      if (!context) return;
      if (context.previousDetail !== undefined) {
        queryClient.setQueryData(context.detailKey, context.previousDetail);
      }
      if (context.listKey && context.previousList !== undefined) {
        queryClient.setQueryData(context.listKey, context.previousList);
      }
      if (context.novelChaptersKey && context.previousNovelChapters !== undefined) {
        queryClient.setQueryData(
          context.novelChaptersKey,
          context.previousNovelChapters,
        );
      }
      void queryClient.invalidateQueries({
        exact: true,
        queryKey: context.detailKey,
      });
      if (context.listKey) {
        void queryClient.invalidateQueries({
          exact: true,
          queryKey: context.listKey,
        });
      }
      if (context.novelChaptersKey) {
        void queryClient.invalidateQueries({
          exact: true,
          queryKey: context.novelChaptersKey,
        });
      }
    },
    onSuccess: (
      _result,
      { novelId: targetNovelId, progress, recordHistory, allowProgressReset },
    ) => {
      void invalidateReaderProgressQueries(queryClient, {
        novelId: targetNovelId,
        progress,
        recordHistory,
      });
      if (progress >= FINISHED_PROGRESS || allowProgressReset) {
        markUpdatesIndexDirty("read-progress");
      }
    },
  });
  const progressMutateAsyncRef = useRef(progressMutation.mutateAsync);

  useEffect(() => {
    progressMutateAsyncRef.current = progressMutation.mutateAsync;
  }, [progressMutation.mutateAsync]);

  useEffect(() => {
    if (
      !chapter ||
      !chapter.content ||
      openedChapterRef.current === chapter.id
    ) {
      return;
    }
    openedChapterRef.current = chapter.id;
    setLastReadChapter(chapter.novelId, chapter.id);
    if (!incognitoMode) {
      const anchor = getPortableReaderAnchor(useReaderStore.getState().chapterScrollAnchors[chapter.id]);
      const openedAt = Math.floor(Date.now() / 1000);
      void enqueueReaderWrite(async () => {
        await markChapterOpened(chapter.id);
        await recordUserResume(chapter.id, anchor, openedAt);
      }).then(() => {
        requestUserStateFlush();
        void invalidateReaderOpenedQueries(queryClient, { novelId: chapter.novelId });
      }).catch(reportResumeFailure);
    }
  }, [
    chapter,
    enqueueReaderWrite,
    incognitoMode,
    queryClient,
    setLastReadChapter,
  ]);

  useEffect(() => {
    if (!chapter?.id || !chapter.content) return;
    const chapterId = chapter.id;
    return useReaderStore.subscribe((state, previous) => {
      if (isApplyingSharedReaderResume() || incognitoModeRef.current ||
          state.chapterScrollAnchors[chapterId] === previous.chapterScrollAnchors[chapterId]) return;
      const anchor = getPortableReaderAnchor(state.chapterScrollAnchors[chapterId]);
      const prior = getPortableReaderAnchor(previous.chapterScrollAnchors[chapterId]);
      if (JSON.stringify(anchor) === JSON.stringify(prior)) return;
      const openedAt = Math.floor(Date.now() / 1000);
      void enqueueReaderWrite(() => recordUserResume(chapterId, anchor, openedAt)).catch(reportResumeFailure);
    });
  }, [chapter?.id, chapter?.content, enqueueReaderWrite]);

  const persistProgress = useCallback((update: ReaderProgressUpdate) => {
    const endPendingWrite = beginPendingReaderWrite();
    const pending = progressMutateAsyncRef
      .current({
        ...update,
        recordHistory: !incognitoModeRef.current,
        anchor: getPortableReaderAnchor(
          useReaderStore.getState().chapterScrollAnchors[update.chapterId],
        ),
        openedAt: Math.floor(Date.now() / 1000),
      })
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        pendingProgressFlushesRef.current.delete(pending);
        endPendingWrite();
      });
    pendingProgressFlushesRef.current.add(pending);
  }, []);
  return { incognitoMode, persistProgress };
}
