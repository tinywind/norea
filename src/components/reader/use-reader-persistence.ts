import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { RefObject } from "react";
import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import type { ChapterListRow, ChapterRow } from "../../db/queries/chapter";
import type { ReaderChapterRow } from "../../lib/reader-chapter";
import {
  captureReaderProgressWriteInput,
  createReaderPersistenceQueue,
  notifyReaderProgressPersisted,
  persistReaderChapterOpened,
  persistReaderProgressWrite,
  reportReaderResumeFailure,
  subscribeReaderScrollAnchorPersistence,
  type ReaderPersistenceQueue,
  type ReaderProgressUpdate,
  type ReaderProgressWriteInput,
} from "../../lib/reader/persistence-runtime";
import { applyOptimisticChapterProgress } from "../../lib/reader/progress-policy";
import {
  chapterDetailQueryKey,
  chapterListQueryKey,
  invalidateReaderOpenedQueries,
  invalidateReaderProgressQueries,
  novelChaptersQueryKey,
} from "../../lib/reader-query-invalidation";
import { useLibraryStore } from "../../store/library";
import { useReaderStore } from "../../store/reader";

export function useReaderPersistence(
  chapter: Pick<ReaderChapterRow, "id" | "novelId" | "content"> | undefined,
  openedChapterRef: RefObject<number | null>,
) {
  const queryClient = useQueryClient();
  const persistenceQueueRef = useRef<ReaderPersistenceQueue | null>(null);
  if (!persistenceQueueRef.current) {
    persistenceQueueRef.current = createReaderPersistenceQueue();
  }
  const persistenceQueue = persistenceQueueRef.current;

  const incognitoMode = useLibraryStore((state) => state.incognitoMode);
  const incognitoModeRef = useRef(incognitoMode);
  useLayoutEffect(() => {
    incognitoModeRef.current = incognitoMode;
  }, [incognitoMode]);
  const setLastReadChapter = useReaderStore(
    (state) => state.setLastReadChapter,
  );

  useEffect(
    () => persistenceQueue.registerSuspendDrain(),
    [persistenceQueue],
  );

  const progressMutation = useMutation({
    meta: { errorPresentation: "toast" },
    mutationFn: (input: ReaderProgressWriteInput) =>
      persistReaderProgressWrite(persistenceQueue, input),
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
        queryClient.getQueryData<ChapterRow | null>(detailKey);
      const previousList = listKey
        ? queryClient.getQueryData<ChapterListRow[]>(listKey)
        : undefined;
      const previousNovelChapters = novelChaptersKey
        ? queryClient.getQueryData<ChapterListRow[]>(novelChaptersKey)
        : undefined;
      const applyProgress = <T extends ChapterListRow>(entry: T): T =>
        applyOptimisticChapterProgress(entry, {
          progress,
          recordHistory,
          allowProgressReset,
        });
      queryClient.setQueryData<ChapterRow | null>(
        detailKey,
        (entry) => (entry ? applyProgress(entry) : entry),
      );
      if (listKey && novelChaptersKey) {
        const updateChapterList = (chapters: ChapterListRow[] | undefined) =>
          chapters?.map((entry) =>
            entry.id === targetChapterId ? applyProgress(entry) : entry,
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
      if (recordHistory) reportReaderResumeFailure(error);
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
      notifyReaderProgressPersisted(progress, allowProgressReset);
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
      persistReaderChapterOpened(persistenceQueue, {
        chapterId: chapter.id,
        onPersisted: () => {
          void invalidateReaderOpenedQueries(queryClient, {
            novelId: chapter.novelId,
          });
        },
      });
    }
  }, [
    chapter,
    incognitoMode,
    openedChapterRef,
    persistenceQueue,
    queryClient,
    setLastReadChapter,
  ]);

  useEffect(() => {
    if (!chapter?.id || !chapter.content) return;
    return subscribeReaderScrollAnchorPersistence(persistenceQueue, {
      chapterId: chapter.id,
      isIncognito: () => incognitoModeRef.current,
    });
  }, [chapter?.id, chapter?.content, persistenceQueue]);

  const persistProgress = useCallback(
    (update: ReaderProgressUpdate) => {
      persistenceQueue.trackPendingFlush(() =>
        progressMutateAsyncRef.current(
          captureReaderProgressWriteInput(update, !incognitoModeRef.current),
        ),
      );
    },
    [persistenceQueue],
  );

  return { incognitoMode, persistProgress };
}
