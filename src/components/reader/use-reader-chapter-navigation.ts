import { useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import type { RefObject } from "react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "../../i18n";
import { usePageBackNavigation } from "../../lib/android-back-navigation";
import {
  findPreviousAppHistoryEntry,
  trimAppNavigationHistoryTo,
} from "../../lib/navigation-history";
import { useNetworkStore } from "../../lib/network";
import { usePageActivity } from "../../lib/page-activity";
import {
  createReaderChapterOpenController,
  deriveReaderChapterAvailability,
  fetchReaderChapterNovel,
  hasReaderStoredChapterContent,
  resolveAdjacentReaderChapter,
  shouldUseSourceFallbackOnChapterRetry,
  type ReaderChapterDownloadFailure,
  type ReaderChapterOpenController,
  type ReaderNavigationChapter,
} from "../../lib/reader/chapter-session";
import {
  createInitialProgressOverride,
  resolveReaderInitialProgressOverride,
  type ReaderInitialProgressOverride,
} from "../../lib/reader/progress-policy";
import {
  chapterDetailQueryKey,
  chapterListQueryKey,
  novelChaptersQueryKey,
  novelDetailQueryKey,
  novelLibraryQueryKey,
} from "../../lib/reader-query-invalidation";
import { type ReaderContentHandle } from "../ReaderContent";

interface ReaderChapterNavigationOptions {
  chapterId: number;
  routeInitialProgress?: number;
  chapter: ReaderNavigationChapter | undefined;
  previousChapter: ReaderNavigationChapter | undefined;
  nextChapter: ReaderNavigationChapter | undefined;
  readerProgressPersistenceReady: boolean;
  contentRef: RefObject<ReaderContentHandle | null>;
  openedChapterRef: RefObject<number | null>;
  onBeforeBack?: () => void;
}

function isNovelHrefForId(href: string, novelId: number): boolean {
  try {
    const parsed = new URL(href, "http://norea.local");
    return (
      parsed.pathname === "/novel" &&
      Number(parsed.searchParams.get("id")) === novelId
    );
  } catch {
    return false;
  }
}

export function useReaderChapterNavigation({
  chapterId,
  routeInitialProgress,
  chapter,
  previousChapter,
  nextChapter,
  readerProgressPersistenceReady,
  contentRef,
  openedChapterRef,
  onBeforeBack,
}: ReaderChapterNavigationOptions) {
  const { t } = useTranslation();
  const active = usePageActivity();
  const navigate = useNavigate();
  const currentHref = useRouterState({
    select: (state) => state.location.href,
  });
  const queryClient = useQueryClient();
  const connectivity = useNetworkStore((status) => status.connectivity);
  const openControllerRef = useRef<ReaderChapterOpenController | null>(null);
  if (!openControllerRef.current) {
    openControllerRef.current = createReaderChapterOpenController();
  }
  const openController = openControllerRef.current;

  const readerContentReadyRef = useRef(false);
  const [autoDownloadingChapterId, setAutoDownloadingChapterId] = useState<
    number | null
  >(null);
  const [downloadFailure, setDownloadFailure] =
    useState<ReaderChapterDownloadFailure | null>(null);
  const [missingNovelChapterId, setMissingNovelChapterId] = useState<
    number | null
  >(null);
  const [initialProgressOverride, setInitialProgressOverride] =
    useState<ReaderInitialProgressOverride | null>(() =>
      active && chapterId > 0 && routeInitialProgress !== undefined
        ? createInitialProgressOverride(chapterId, routeInitialProgress)
        : null,
    );

  useEffect(() => {
    setInitialProgressOverride((current) =>
      resolveReaderInitialProgressOverride(
        active,
        chapterId,
        routeInitialProgress,
        current,
      ),
    );
  }, [active, chapterId, routeInitialProgress]);

  useLayoutEffect(() => {
    readerContentReadyRef.current = readerProgressPersistenceReady;
  }, [readerProgressPersistenceReady]);

  const cancelPendingChapterOpen = useCallback(() => {
    openController.cancelPending(
      chapterId,
      readerContentReadyRef.current,
      () => setAutoDownloadingChapterId(null),
    );
  }, [chapterId, openController]);

  const openChapter = useCallback(
    (
      targetChapter: ReaderNavigationChapter,
      options?: { initialProgress?: number; sourceFallback?: boolean },
    ) => {
      if (options?.initialProgress !== undefined) {
        setInitialProgressOverride(
          createInitialProgressOverride(
            targetChapter.id,
            options.initialProgress,
          ),
        );
      } else if (targetChapter.id !== chapterId) {
        setInitialProgressOverride(null);
      }

      if (openController.shouldSkipSameChapterOpen(targetChapter, chapterId)) {
        return;
      }

      const requestId = openController.beginRequest();
      if (targetChapter.id !== chapterId) {
        readerContentReadyRef.current = false;
        openedChapterRef.current = null;
        void navigate({
          to: "/reader",
          search: { chapterId: targetChapter.id },
          replace: true,
        });
      }

      if (hasReaderStoredChapterContent(targetChapter)) {
        return;
      }

      setAutoDownloadingChapterId(targetChapter.id);
      setDownloadFailure(null);
      setMissingNovelChapterId(null);
      openController.startDownload(targetChapter, requestId, {
        sourceFallback: options?.sourceFallback,
        title: t("tasks.task.downloadChapter", {
          name: targetChapter.name,
        }),
        loadNovel: (novelId) =>
          queryClient.fetchQuery({
            queryKey: novelDetailQueryKey(novelId),
            queryFn: () => fetchReaderChapterNovel(novelId),
          }),
        onNovelMissing: (missingChapterId) => {
          setMissingNovelChapterId(missingChapterId);
          void queryClient.invalidateQueries({
            exact: true,
            queryKey: chapterDetailQueryKey(missingChapterId),
          });
        },
        onDownloaded: async (downloadedChapter) => {
          await Promise.all([
            queryClient.invalidateQueries({
              queryKey: chapterDetailQueryKey(downloadedChapter.id),
            }),
            queryClient.invalidateQueries({
              queryKey: chapterListQueryKey(downloadedChapter.novelId),
            }),
            queryClient.invalidateQueries({
              queryKey: novelChaptersQueryKey(downloadedChapter.novelId),
            }),
          ]);
          void queryClient.invalidateQueries({
            queryKey: novelLibraryQueryKey,
          });
        },
        onFailed: (failedChapterId, message) => {
          setDownloadFailure({ chapterId: failedChapterId, message });
        },
        onFinished: (finishedChapterId) => {
          setAutoDownloadingChapterId((current) =>
            current === finishedChapterId ? null : current,
          );
        },
      });
    },
    [chapterId, navigate, openController, openedChapterRef, queryClient, t],
  );

  useEffect(() => {
    if (!chapter || hasReaderStoredChapterContent(chapter)) return;
    if (openController.isAutoDownloading(chapter.id)) return;
    if (openController.isAutoDownloadSuppressed(chapter.id)) return;
    if (downloadFailure?.chapterId === chapter.id) return;
    if (missingNovelChapterId === chapter.id) return;

    void openChapter(chapter);
  }, [
    chapter,
    downloadFailure,
    missingNovelChapterId,
    openChapter,
    openController,
  ]);

  const retryChapterDownload = useCallback(() => {
    if (!chapter) return;
    const serverMissing = shouldUseSourceFallbackOnChapterRetry(
      chapter.id,
      downloadFailure,
    );
    openChapter(chapter, serverMissing ? { sourceFallback: true } : undefined);
  }, [chapter, downloadFailure, openChapter]);

  const { chapterMissingContent, chapterUnavailable } =
    deriveReaderChapterAvailability({
      chapter,
      missingNovelChapterId,
      downloadFailure,
      connectivity,
    });

  const openAdjacent = useCallback(
    async (direction: 1 | -1, options?: { skipComplete?: boolean }) => {
      if (!chapter?.novelId || chapter.position === undefined) return;
      if (direction === 1 && !options?.skipComplete) {
        contentRef.current?.completeIfAtEnd();
      }
      const listedAdjacent = direction === 1 ? nextChapter : previousChapter;
      const adjacent = await resolveAdjacentReaderChapter(
        chapter,
        direction,
        listedAdjacent,
      );
      if (!adjacent) return;
      openChapter(
        adjacent,
        direction === 1 ? { initialProgress: 0 } : undefined,
      );
    },
    [
      chapter,
      contentRef,
      nextChapter,
      openChapter,
      previousChapter,
    ],
  );

  const handleReaderBack = useCallback((): boolean => {
    onBeforeBack?.();
    cancelPendingChapterOpen();
    const target = findPreviousAppHistoryEntry(currentHref, ["/reader"]);
    if (target) {
      trimAppNavigationHistoryTo(target);
      window.history.go(-target.steps);
      return true;
    }

    const novelId =
      missingNovelChapterId === chapter?.id ? undefined : chapter?.novelId;
    if (novelId) {
      void navigate({ to: "/novel", search: { id: novelId }, replace: true });
      return true;
    }
    if (window.history.length > 1) {
      window.history.back();
      return true;
    }
    void navigate({ to: "/" });
    return true;
  }, [
    cancelPendingChapterOpen,
    chapter?.id,
    chapter?.novelId,
    currentHref,
    missingNovelChapterId,
    navigate,
    onBeforeBack,
  ]);

  const handleBackToNovel = useCallback(
    (novelId: number): void => {
      onBeforeBack?.();
      cancelPendingChapterOpen();
      if (novelId > 0) {
        const target = findPreviousAppHistoryEntry(currentHref, ["/reader"]);
        if (target && isNovelHrefForId(target.href, novelId)) {
          trimAppNavigationHistoryTo(target);
          window.history.go(-target.steps);
          return;
        }
        void navigate({ to: "/novel", search: { id: novelId }, replace: true });
        return;
      }
      handleReaderBack();
    },
    [
      cancelPendingChapterOpen,
      currentHref,
      handleReaderBack,
      navigate,
      onBeforeBack,
    ],
  );

  usePageBackNavigation(handleReaderBack);

  useEffect(() => {
    const novelId = chapter?.novelId;
    if (!active || !novelId) return;

    const handleReaderPopState = () => {
      window.setTimeout(() => {
        if (window.location.pathname !== "/reader") return;
        onBeforeBack?.();

        const currentHref = `${window.location.pathname}${window.location.search}${window.location.hash}`;
        const target = findPreviousAppHistoryEntry(currentHref, ["/reader"]);
        if (target) {
          trimAppNavigationHistoryTo(target);
          window.history.go(-target.steps);
          return;
        }

        void navigate({ to: "/novel", search: { id: novelId }, replace: true });
      }, 0);
    };

    window.addEventListener("popstate", handleReaderPopState);
    return () => {
      window.removeEventListener("popstate", handleReaderPopState);
    };
  }, [active, chapter?.novelId, navigate, onBeforeBack]);

  return {
    autoDownloadingChapterId,
    awaitingChapterDownload: chapterMissingContent && !chapterUnavailable,
    chapterUnavailable,
    retryChapterDownload,
    initialProgressOverride,
    setInitialProgressOverride,
    openChapter,
    openAdjacent,
    handleReaderBack,
    handleBackToNovel,
  };
}
