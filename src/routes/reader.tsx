import { Box, Loader, Text, Transition } from "@mantine/core";
import { useMediaQuery } from "@mantine/hooks";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { StateView } from "../components/AppFrame";
import { PdfReaderContent } from "../components/reader/PdfReaderContent";
import { SourceAccessNotice } from "../components/SourceAccessVerifyButton";
import {
  ReaderBottomBar,
  ReaderChapterPanel,
  ReaderChapterSheet,
  ReaderMediaRepairNotice,
  ReaderSettingsSheet,
  ReaderSettingsSidePanel,
  ReaderTopBar,
} from "../components/reader/ReaderChrome";
import { getReaderChromeThemeStyle } from "../components/reader/reader-chrome-theme";
import { chapterScrollAnchorForProgress } from "../components/reader/reader-scroll-anchor";
import {
  ReaderEndOfNovel,
  useNovelEndCheck,
} from "../components/reader/ReaderEndOfNovel";
import { useNextReaderChapter } from "../components/reader/use-next-reader-chapter";
import { useReaderChapterDocument } from "../components/reader/use-reader-chapter-document";
import { useReaderChapterNavigation } from "../components/reader/use-reader-chapter-navigation";
import { useReaderChrome } from "../components/reader/use-reader-chrome";
import { useReaderKeyboard } from "../components/reader/use-reader-keyboard";
import { useReaderPersistence } from "../components/reader/use-reader-persistence";
import { type ReaderSavedScrollAnchor } from "../components/reader/use-reader-progress";
import { useReaderSettings } from "../components/reader/use-reader-settings";
import {
  ReaderContent,
  type ReaderChromeContract,
  type ReaderContentHandle,
  type ReaderHtmlDocumentContract,
  type ReaderHtmlNavigationContract,
  type ReaderSeekbarContract,
  type ReaderSettingsContract,
} from "../components/reader/ReaderContent";
import { hasStoredChapterContent, listChaptersByNovel, setChapterBookmark } from "../db/queries/chapter";
import { getNovelById } from "../db/queries/novel";
import { useTranslation } from "../i18n";
import { usePageActivity } from "../lib/page-activity";
import {
  clearActiveReaderChapters,
  setActiveReaderChapters,
} from "../lib/reader-active-chapters";
import { useReaderSystemBarBackground } from "../lib/runtime/system-bars";
import { useBodyFlag } from "../lib/use-body-flag";
import { pluginManager } from "../lib/plugins/manager";
import {
  applyReaderProgressOverrideUpdate,
  completeChapterAtReadingEnd,
  resolveActiveInitialProgressOverride,
  resolveBoundaryPageAction,
  resolveReaderProgressTransition,
  shouldCompleteChapterAtNovelEnd,
  shouldResetProgressOnFromStartOpen,
  shouldShowNovelEndCard,
} from "../lib/reader/progress-policy";
import { readerChapterQueryOptions, type ReaderChapterRow } from "../lib/reader-chapter";
import { getReaderContentPhaseKey } from "../lib/reader-progress-session";
import {
  chapterDetailQueryKey,
  chapterListQueryKey,
  invalidateReaderContentQueries,
  novelDetailQueryKey,
} from "../lib/reader-query-invalidation";
import { enqueueChapterMediaRepair } from "../lib/tasks/chapter-download";
import {
  isServerChapterMissingFailure,
  isServerChapterMissingWithoutSourceFailure,
} from "../lib/tasks/download-failure";
import { useReaderStore } from "../store/reader";
import { useReaderLayoutStore } from "../store/reader-layout";
import { OVERLAY_MOTION } from "../theme/motion";
import "../styles/reader.css";

const FULL_HEIGHT_READER_VIEWPORT = { height: "100%" } as const;

interface ReaderPageProps {
  chapterId: number;
  fromStart?: boolean;
}

export function ReaderPage({ chapterId, fromStart = false }: ReaderPageProps) {
  const { t } = useTranslation();
  const active = usePageActivity();
  const queryClient = useQueryClient();
  const contentRef = useRef<ReaderContentHandle | null>(null);
  const openedChapterRef = useRef<number | null>(null);
  const onBeforeReaderBackRef = useRef<() => void>(() => {});
  const handleBeforeReaderBack = useCallback(() => {
    onBeforeReaderBackRef.current();
  }, []);
  const chapterQuery = useQuery({
    meta: { errorPresentation: "inline" },
    ...readerChapterQueryOptions(chapterId),
    enabled: chapterId > 0,
  });
  const rawChapter = chapterQuery.data;
  const chapter = rawChapter?.id === chapterId ? rawChapter : undefined;
  const currentNovelId = chapter?.novelId ?? 0;
  const currentNovelQuery = useQuery({
    queryKey: novelDetailQueryKey(currentNovelId),
    queryFn: () => getNovelById(currentNovelId, "committed"),
    enabled: currentNovelId > 0,
  });
  const currentNovel = currentNovelQuery.data ?? null;
  const currentSourceId = currentNovel?.pluginId ?? null;
  const currentSourceName = useMemo(
    () =>
      currentSourceId
        ? (pluginManager.getPlugin(currentSourceId)?.name ?? currentSourceId)
        : null,
    [currentSourceId],
  );

  const { effectiveReaderGeneral, effectiveReaderAppearance } =
    useReaderSettings(currentSourceId, currentNovelId);
  useReaderSystemBarBackground(effectiveReaderAppearance.backgroundColor, active);
  const { incognitoMode, persistProgress } = useReaderPersistence(
    chapter,
    openedChapterRef,
  );
  const {
    activeChapterId,
    readerProgressPersistenceReady,
    readerContentKey,
    readerLocalMediaContext,
    hasChapterContent,
    content,
    isPdfChapter,
    readerPreparation,
    showMediaRepair,
    mediaRepairAttention,
    setRemoteMediaError,
    handleRemoteMediaError,
  } = useReaderChapterDocument({
    chapterId,
    chapter,
    currentNovel,
    bionicReading: effectiveReaderGeneral.bionicReading,
    contentRef,
  });
  const fullPageReader = effectiveReaderGeneral.fullPageReader;
  const setNovelPageIndex = useReaderStore((state) => state.setNovelPageIndex);
  const setChapterScrollAnchor = useReaderStore(
    (state) => state.setChapterScrollAnchor,
  );
  const clearedFromStartChapterRef = useRef<number | null>(null);
  const resetFromStartProgressRef = useRef<number | null>(null);
  const consumedFromStartResetRef = useRef<number | null>(null);
  const wasActiveRef = useRef(active);
  useLayoutEffect(() => {
    if (!active || !fromStart) {
      clearedFromStartChapterRef.current = null;
      return;
    }
    if (chapterId <= 0 || clearedFromStartChapterRef.current === chapterId) {
      return;
    }
    clearedFromStartChapterRef.current = chapterId;
    setChapterScrollAnchor(chapterId, null);
  }, [active, chapterId, fromStart, setChapterScrollAnchor]);

  const chapterListQuery = useQuery({
    queryKey: chapterListQueryKey(currentNovelId),
    queryFn: () => listChaptersByNovel(currentNovelId, "committed"),
    enabled: currentNovelId > 0,
  });
  const chapters = chapterListQuery.data ?? [];
  const chapterIndex = chapter
    ? chapters.findIndex((item) => item.id === chapter.id)
    : -1;
  const previousChapter =
    chapterIndex > 0 ? chapters[chapterIndex - 1] : undefined;
  const nextChapter =
    chapterIndex >= 0 && chapterIndex < chapters.length - 1
      ? chapters[chapterIndex + 1]
      : undefined;
  const isLastChapter =
    chapterListQuery.isSuccess &&
    chapterIndex >= 0 &&
    chapterIndex === chapters.length - 1;
  const [endReachedChapterId, setEndReachedChapterId] = useState<number | null>(null);
  const [dismissedMediaNoticeChapterId, setDismissedMediaNoticeChapterId] = useState<number | null>(null);
  const chapterPosition = chapter?.position;
  const { refetch: refetchChapterList } = chapterListQuery;
  const countNewChapters = useCallback(async () => {
    const { data } = await refetchChapterList();
    if (chapterPosition === undefined) return 0;
    return (data ?? []).filter((item) => item.position > chapterPosition).length;
  }, [chapterPosition, refetchChapterList]);
  const novelEndCheck = useNovelEndCheck({
    chapterId,
    countNewChapters,
    novel: currentNovel,
  });
  const bookmarkMutation = useMutation({
    meta: { errorPresentation: "toast" },
    mutationFn: async () => {
      if (!chapter) return;
      await setChapterBookmark(chapter.id, !chapter.bookmark);
    },
    // The bookmark icon flips at once; a failed write puts it back.
    onMutate: async () => {
      const queryKey = chapterDetailQueryKey(chapterId);
      await queryClient.cancelQueries({ queryKey });
      const previous = queryClient.getQueryData<ReaderChapterRow | null>(queryKey);
      queryClient.setQueryData<ReaderChapterRow | null>(queryKey, (current) =>
        current ? { ...current, bookmark: !current.bookmark } : current,
      );
      return { previous, queryKey };
    },
    onError: (_error, _variables, context) => {
      if (context?.previous) {
        queryClient.setQueryData(context.queryKey, context.previous);
      }
    },
    onSettled: () => {
      void queryClient.invalidateQueries({
        queryKey: chapterDetailQueryKey(chapterId),
      });
    },
  });

  const repairMediaMutation = useMutation({
    mutationFn: async () => {
      if (!chapter || !currentNovel) return;
      await enqueueChapterMediaRepair({
        id: chapter.id,
        novelId: currentNovel.id,
        novelName: currentNovel.name,
        pluginId: currentNovel.pluginId,
        pluginName: currentSourceName ?? currentNovel.pluginId,
        priority: "user",
        title: t("tasks.task.repairChapterMedia", { name: chapter.name }),
      }).promise;
    },
    onSuccess: () => {
      setRemoteMediaError(false);
      void invalidateReaderContentQueries(queryClient, {
        chapterId,
        includeDownloadCache: true,
        novelId: currentNovelId,
      });
    },
  });

  const {
    autoDownloadingChapterId,
    awaitingChapterDownload,
    chapterUnavailable,
    retryChapterDownload,
    initialProgressOverride,
    setInitialProgressOverride,
    openChapter,
    openAdjacent,
    handleReaderBack,
    handleBackToNovel,
  } = useReaderChapterNavigation({
    chapterId,
    routeInitialProgress: fromStart ? 0 : undefined,
    chapter,
    previousChapter,
    nextChapter,
    readerProgressPersistenceReady,
    contentRef,
    openedChapterRef,
    onBeforeBack: handleBeforeReaderBack,
  });
  const initialProgressOverrideRef = useRef(initialProgressOverride);
  initialProgressOverrideRef.current = initialProgressOverride;
  const preparedNextChapter = useNextReaderChapter({
    active,
    nextChapter,
    currentNovelId,
    bionicReading: effectiveReaderGeneral.bionicReading,
    currentChapterReady:
      Boolean(chapter && hasStoredChapterContent(chapter)) &&
      (isPdfChapter || Boolean(readerPreparation.document)),
  });
  const preparedNextChapterId = preparedNextChapter?.chapter.id ?? null;
  useEffect(() => {
    if (!active) {
      clearActiveReaderChapters();
      return;
    }
    const ids: number[] = [];
    if (chapterId > 0) ids.push(chapterId);
    if (activeChapterId && activeChapterId > 0 && activeChapterId !== chapterId) {
      ids.push(activeChapterId);
    }
    if (preparedNextChapterId && preparedNextChapterId > 0) {
      ids.push(preparedNextChapterId);
    }
    setActiveReaderChapters(ids, currentNovelId > 0 ? currentNovelId : null);
  }, [active, activeChapterId, chapterId, currentNovelId, preparedNextChapterId]);
  useEffect(() => () => clearActiveReaderChapters(), []);
  const readerBusy =
    readerPreparation.isPending ||
    (chapterId > 0 &&
      !hasChapterContent &&
      (chapterQuery.isLoading || awaitingChapterDownload));
  const progress = chapter?.progress ?? 0;
  const activeInitialProgressOverride = resolveActiveInitialProgressOverride(
    initialProgressOverride,
    activeChapterId ?? null,
    chapterId,
    fromStart,
  );
  const readerProgress = activeInitialProgressOverride ?? progress;
  // Read once per chapter state instead of subscribing: the reader rewrites the anchor while scrolling.
  const readerScrollAnchor = useMemo(
    () =>
      chapter &&
      readerProgressPersistenceReady &&
      activeInitialProgressOverride === null
        ? chapterScrollAnchorForProgress(
            useReaderStore.getState().chapterScrollAnchors[chapter.id],
            chapter.progress,
          )
        : null,
    [activeInitialProgressOverride, chapter, readerProgressPersistenceReady],
  );
  const chapterNovelId = chapter?.novelId;
  const readerStateVisible =
    chapterId <= 0 ||
    readerPreparation.isPending ||
    Boolean(readerPreparation.error) ||
    (chapterId > 0 &&
      !hasChapterContent &&
      (chapterQuery.isLoading ||
        Boolean(chapterQuery.error) ||
        chapterQuery.data === null ||
        Boolean(chapter)));
  const wideReader = useMediaQuery("(min-width: 1200px)", undefined, {
    getInitialValueInEffect: false,
  });
  const {
    readerChromeVisible,
    readerChromeDismissible,
    readerSettingsOpen,
    chapterListOpen,
    openReaderSettingsPanel,
    closeReaderSettingsPanel,
    openChapterList,
    closeChapterList,
    closeTopReaderOverlay,
    handleReaderMenuTap,
    hideReaderChrome,
    handleReaderActivity,
    handleFrequentReaderActivity,
    handleReaderSeekbarActiveChange,
    chromeFocusHandlers,
  } = useReaderChrome({
    chapterId,
    fullPageReader,
    readerStateVisible,
    wideReader,
  });
  useBodyFlag("reader-bars", active && (!fullPageReader || readerChromeVisible));
  const openAdjacentChapter = useCallback(
    (direction: 1 | -1) => {
      void openAdjacent(direction);
    },
    [openAdjacent],
  );
  useReaderKeyboard({
    active,
    contentRef,
    closeTopReaderOverlay,
    modalOverlayOpen:
      (readerSettingsOpen && !wideReader) || (chapterListOpen && !wideReader),
    readerChromeDismissible,
    hideReaderChrome,
    handleReaderActivity,
    handleReaderBack,
    openAdjacentChapter,
  });
  const chapterPanelOpen = useReaderLayoutStore(
    (state) => state.chapterPanelOpen,
  );
  const setChapterPanelOpen = useReaderLayoutStore(
    (state) => state.setChapterPanelOpen,
  );
  const showChapterPanel = wideReader && chapterPanelOpen;
  const toggleChapters = useCallback(() => {
    if (wideReader) {
      setChapterPanelOpen(!chapterPanelOpen);
      return;
    }
    openChapterList();
  }, [chapterPanelOpen, openChapterList, setChapterPanelOpen, wideReader]);
  const toggleReaderSettings = readerSettingsOpen
    ? closeReaderSettingsPanel
    : openReaderSettingsPanel;
  const readerSettingsContent = useMemo(
    () => ({
      kind: isPdfChapter ? ("pdf" as const) : ("html" as const),
      hasImages:
        !isPdfChapter && /<(img|picture|svg|video|canvas)\b/i.test(content),
    }),
    [content, isPdfChapter],
  );
  const openChapterFromList = useCallback(
    (target: (typeof chapters)[number]) => {
      closeChapterList();
      openChapter(target);
    },
    [closeChapterList, openChapter],
  );
  const [seekbarContainer, setSeekbarContainer] =
    useState<HTMLElement | null>(null);
  useEffect(() => {
    if (
      !chapter ||
      hasStoredChapterContent(chapter) ||
      hasChapterContent ||
      autoDownloadingChapterId !== chapter.id
    ) {
      return;
    }

    const interval = window.setInterval(() => {
      void queryClient.invalidateQueries({
        queryKey: chapterDetailQueryKey(chapter.id),
      });
    }, 1_000);

    return () => window.clearInterval(interval);
  }, [
    autoDownloadingChapterId,
    chapter?.id,
    chapter?.isDownloaded,
    chapter?.contentBytes,
    hasChapterContent,
    queryClient,
  ]);
  const handleProgressChange = useCallback(
    (nextProgress: number) => {
      const targetChapterId = chapter?.id;
      if (
        !readerProgressPersistenceReady ||
        !targetChapterId ||
        currentNovelId <= 0
      ) {
        return;
      }
      const transition = resolveReaderProgressTransition({
        chapterId: targetChapterId,
        routeChapterId: chapterId,
        fromStart,
        nextProgress,
        currentOverride: initialProgressOverrideRef.current,
        consumedFromStartResetChapterId: consumedFromStartResetRef.current,
      });
      consumedFromStartResetRef.current =
        transition.nextConsumedFromStartResetChapterId;
      initialProgressOverrideRef.current = transition.nextOverrideRef;
      setInitialProgressOverride((current) =>
        applyReaderProgressOverrideUpdate(current, {
          chapterId: targetChapterId,
          routeChapterId: chapterId,
          fromStart,
          nextProgress,
          allowProgressReset: transition.allowProgressReset,
          consumedFromStartResetChapterId: consumedFromStartResetRef.current,
        }),
      );
      setEndReachedChapterId(transition.endReachedChapterId);
      persistProgress({
        chapterId: targetChapterId,
        novelId: currentNovelId,
        progress: nextProgress,
        ...(transition.allowProgressReset ? { allowProgressReset: true } : {}),
      });
    },
    [
      chapter?.id,
      chapterId,
      currentNovelId,
      fromStart,
      readerProgressPersistenceReady,
      persistProgress,
      setInitialProgressOverride,
    ],
  );
  const handleScrollAnchorChange = useCallback(
    (anchor: ReaderSavedScrollAnchor | null) => {
      const targetChapterId = chapter?.id;
      if (
        !readerProgressPersistenceReady ||
        !targetChapterId ||
        currentNovelId <= 0
      ) {
        return;
      }
      setChapterScrollAnchor(
        targetChapterId,
        anchor ? { ...anchor, novelId: currentNovelId } : null,
      );
    },
    [
      chapter?.id,
      currentNovelId,
      readerProgressPersistenceReady,
      setChapterScrollAnchor,
    ],
  );
  const handlePageIndexChange = useCallback(
    (pageIndex: number) => {
      if (chapterNovelId) setNovelPageIndex(chapterNovelId, pageIndex);
    },
    [chapterNovelId, setNovelPageIndex],
  );
  const completedEndChapterRef = useRef<number | null>(null);
  const finishCurrentChapterAtEnd = useCallback(() => {
    completeChapterAtReadingEnd({
      chapterId: chapter?.id,
      persistenceReady: readerProgressPersistenceReady,
      markCompleted: (completedChapterId) => {
        completedEndChapterRef.current = completedChapterId;
      },
      completeContentAtEnd: () =>
        Boolean(contentRef.current?.completeIfAtEnd({ force: true })),
      onFallbackComplete: handleProgressChange,
    });
  }, [chapter?.id, handleProgressChange, readerProgressPersistenceReady]);
  const handleBoundaryPage = useCallback(
    (direction: 1 | -1) => {
      const action = resolveBoundaryPageAction({
        direction,
        chapterId: chapter?.id,
        isLastChapter,
      });
      if (action.shouldFinishChapter) {
        finishCurrentChapterAtEnd();
      }
      if (action.endReachedChapterId !== null) {
        setEndReachedChapterId(action.endReachedChapterId);
      }
      void openAdjacent(
        direction,
        action.skipCompleteOnAdjacent ? { skipComplete: true } : undefined,
      );
    },
    [chapter?.id, finishCurrentChapterAtEnd, isLastChapter, openAdjacent],
  );
  const showNovelEnd = shouldShowNovelEndCard({
    hasChapterContent,
    chapterId: chapter?.id,
    endReachedChapterId,
    isLastChapter,
    novelEndCheckStatus: novelEndCheck.check.status,
  });
  useLayoutEffect(() => {
    onBeforeReaderBackRef.current = () => {
      if (
        !shouldCompleteChapterAtNovelEnd({
          showNovelEnd,
          persistenceReady: readerProgressPersistenceReady,
          chapter,
          completedEndChapterId: completedEndChapterRef.current,
        })
      ) {
        return;
      }
      finishCurrentChapterAtEnd();
    };
  }, [chapter, finishCurrentChapterAtEnd, readerProgressPersistenceReady, showNovelEnd]);
  useEffect(() => {
    if (!active) {
      wasActiveRef.current = false;
      completedEndChapterRef.current = null;
      resetFromStartProgressRef.current = null;
      consumedFromStartResetRef.current = null;
      setEndReachedChapterId(null);
      setInitialProgressOverride(null);
      return;
    }
    const reactivated = !wasActiveRef.current;
    wasActiveRef.current = true;
    if (reactivated && fromStart && contentRef.current) {
      contentRef.current.scrollToStart();
    }
  }, [active, fromStart, setInitialProgressOverride]);
  useEffect(() => {
    if (completedEndChapterRef.current !== chapterId) {
      completedEndChapterRef.current = null;
    }
    if (consumedFromStartResetRef.current !== chapterId) {
      consumedFromStartResetRef.current = null;
    }
  }, [chapterId]);
  useEffect(() => {
    if (!active || !fromStart) {
      resetFromStartProgressRef.current = null;
      return;
    }
    if (
      !readerProgressPersistenceReady ||
      !chapter ||
      chapter.id !== chapterId ||
      currentNovelId <= 0 ||
      resetFromStartProgressRef.current === chapter.id
    ) {
      return;
    }
    resetFromStartProgressRef.current = chapter.id;
    if (shouldResetProgressOnFromStartOpen(chapter.progress)) {
      persistProgress({
        chapterId: chapter.id,
        novelId: currentNovelId,
        progress: 0,
      });
    }
  }, [
    active,
    chapter,
    chapterId,
    currentNovelId,
    fromStart,
    persistProgress,
    readerProgressPersistenceReady,
  ]);
  useEffect(() => {
    if (
      !shouldCompleteChapterAtNovelEnd({
        showNovelEnd,
        persistenceReady: readerProgressPersistenceReady,
        chapter,
        completedEndChapterId: completedEndChapterRef.current,
      })
    ) {
      return;
    }
    finishCurrentChapterAtEnd();
  }, [
    chapter,
    finishCurrentChapterAtEnd,
    readerProgressPersistenceReady,
    showNovelEnd,
  ]);

  const readerChromeThemeStyle = useMemo(
    () => getReaderChromeThemeStyle(effectiveReaderAppearance),
    [effectiveReaderAppearance],
  );
  const readerSettings = useMemo<ReaderSettingsContract>(
    () => ({
      appearance: effectiveReaderAppearance,
      general: effectiveReaderGeneral,
    }),
    [effectiveReaderAppearance, effectiveReaderGeneral],
  );
  const readerChrome = useMemo<ReaderChromeContract>(
    () => ({
      dismissible: readerChromeDismissible,
      visible: readerChromeVisible,
      onToggle: handleReaderMenuTap,
    }),
    [handleReaderMenuTap, readerChromeDismissible, readerChromeVisible],
  );
  const readerSeekbar = useMemo<ReaderSeekbarContract>(
    () => ({
      container: seekbarContainer,
      onActivity: handleReaderActivity,
      onActiveChange: handleReaderSeekbarActiveChange,
    }),
    [handleReaderActivity, handleReaderSeekbarActiveChange, seekbarContainer],
  );
  const readerNavigation = useMemo<ReaderHtmlNavigationContract>(
    () => ({
      onBoundaryPage: handleBoundaryPage,
      onPageIndexChange: handlePageIndexChange,
      onProgressChange: readerProgressPersistenceReady
        ? handleProgressChange
        : undefined,
      onScrollAnchorChange: readerProgressPersistenceReady
        ? handleScrollAnchorChange
        : undefined,
    }),
    [
      handleBoundaryPage,
      handlePageIndexChange,
      handleProgressChange,
      handleScrollAnchorChange,
      readerProgressPersistenceReady,
    ],
  );
  const preparedNextDocument = useMemo<ReaderHtmlDocumentContract | null>(
    () =>
      preparedNextChapter && currentNovel
        ? {
            contentKey: getReaderContentPhaseKey(preparedNextChapter.chapter.id, true),
            html: preparedNextChapter.chapter.content ?? "",
            initialProgress: 0,
            localMediaContext: {
              chapterId: preparedNextChapter.chapter.id,
              chapterName: preparedNextChapter.chapter.name,
              chapterNumber: preparedNextChapter.chapter.chapterNumber,
              chapterPosition: preparedNextChapter.chapter.position,
              novelId: currentNovel.id,
              novelName: currentNovel.name,
              sourceNovelId: currentNovel.sourceNovelId,
              sourceId: currentNovel.pluginId,
            },
            preparedDocument: preparedNextChapter.document,
            preparing: true,
          }
        : null,
    [currentNovel, preparedNextChapter],
  );
  const retryChapterQuery = () => {
    void chapterQuery.refetch();
  };
  const readerContent = chapterId <= 0 ? (
    <Box className="norea-reader-state-frame">
      <StateView
        color="warn"
        title={t("reader.chapterNotFound")}
        message={t("reader.chapterNotFoundMessage")}
      />
    </Box>
  ) : readerPreparation.error ? (
    <Box className="norea-reader-state-frame">
      <StateView
        action={{ label: t("common.retry"), onClick: readerPreparation.retry }}
        color="danger"
        title={t("reader.loadFailed")}
        message={readerPreparation.error.message}
      />
    </Box>
  ) : readerPreparation.isPending ||
    (chapterId > 0 && !hasChapterContent && chapterQuery.isLoading) ? (
    <Box
      aria-live="polite"
      className="norea-reader-state-frame"
      role="status"
    >
      <Loader aria-hidden="true" size="md" />
      <Text>{t("reader.loadingContent")}</Text>
    </Box>
  ) : chapterId > 0 && !hasChapterContent && chapterQuery.error ? (
    <Box className="norea-reader-state-frame">
      <StateView
        action={{ label: t("common.retry"), onClick: retryChapterQuery }}
        color="danger"
        title={t("reader.loadFailed")}
        message={
          chapterQuery.error instanceof Error
            ? chapterQuery.error.message
            : String(chapterQuery.error)
        }
      />
    </Box>
  ) : chapterId > 0 && !hasChapterContent && chapterQuery.data === null ? (
    <Box className="norea-reader-state-frame">
      <StateView
        action={{ label: t("common.retry"), onClick: retryChapterQuery }}
        color="warn"
        title={t("reader.chapterNotFound")}
        message={t("reader.chapterNotFoundMessage")}
      />
    </Box>
  ) : chapterId > 0 &&
    !hasChapterContent &&
    chapterUnavailable?.reason === "not-found" ? (
    <Box className="norea-reader-state-frame">
      <StateView
        action={{ label: t("common.back"), onClick: () => { handleReaderBack(); } }}
        color="warn"
        title={t("novel.notFound")}
        message={t("novel.notFoundMessage")}
      />
    </Box>
  ) : chapterId > 0 &&
    !hasChapterContent &&
    chapterUnavailable?.reason === "failed" ? (
    <Box className="norea-reader-state-frame">
      {isServerChapterMissingWithoutSourceFailure(chapterUnavailable.message) ? (
        <StateView
          action={{ label: t("common.retry"), onClick: retryChapterDownload }}
          color="warn"
          title={t("novel.serverMissing")}
          message={t("tasks.error.serverMissingNoSource")}
        />
      ) : isServerChapterMissingFailure(chapterUnavailable.message) ? (
        <StateView
          action={{ label: t("novel.downloadFromSource"), onClick: retryChapterDownload }}
          color="warn"
          title={t("novel.serverMissing")}
          message={t("reader.serverMissingMessage")}
        />
      ) : (
        <StateView
          action={{ label: t("common.retry"), onClick: retryChapterDownload }}
          color="danger"
          title={t("reader.downloadFailed")}
          message={chapterUnavailable.message}
        />
      )}
    </Box>
  ) : chapterId > 0 &&
    !hasChapterContent &&
    chapterUnavailable?.reason === "offline" ? (
    <Box className="norea-reader-state-frame">
      <StateView
        color="warn"
        title={t("reader.offline")}
        message={t("network.waiting")}
      />
    </Box>
  ) : chapterId > 0 && chapter && !hasChapterContent ? (
    <Box className="norea-reader-state-frame">
      <StateView
        color="info"
        title={
          autoDownloadingChapterId === chapter.id
            ? t("reader.downloadingChapter")
            : t("reader.notDownloadedYet")
        }
        message={
          autoDownloadingChapterId === chapter.id
            ? t("reader.downloadingChapterMessage")
            : t("reader.notDownloadedMessage")
        }
      />
      {currentSourceId ? (
        <SourceAccessNotice
          active={active}
          enabled={autoDownloadingChapterId === chapter.id}
          sourceId={currentSourceId}
          sourceName={currentSourceName ?? currentSourceId}
        />
      ) : null}
    </Box>
  ) : isPdfChapter ? (
    <PdfReaderContent
      key={readerContentKey}
      ref={contentRef}
      document={{
        dataUrl: content,
        initialProgress: readerProgress,
        localMediaContext: readerLocalMediaContext,
      }}
      settings={readerSettings}
      chrome={readerChrome}
      seekbar={readerSeekbar}
      navigation={readerNavigation}
      viewportHeight="100%"
    />
  ) : (
    <ReaderContent
      key={readerContentKey}
      ref={contentRef}
      document={{
        contentKey: readerContentKey,
        html: content,
        initialProgress: readerProgress,
        initialScrollAnchor: readerScrollAnchor,
        localMediaContext: readerLocalMediaContext,
        onMediaError: handleRemoteMediaError,
        preparedDocument: readerPreparation.document,
      }}
      settings={readerSettings}
      chrome={readerChrome}
      seekbar={readerSeekbar}
      navigation={readerNavigation}
      viewport={FULL_HEIGHT_READER_VIEWPORT}
    />
  );

  return (
    <Box
      className="norea-reader-shell"
      data-chrome-visible={readerChromeVisible}
      data-full-page={fullPageReader}
      aria-busy={readerBusy}
      style={readerChromeThemeStyle}
      onPointerDown={handleReaderActivity}
      onPointerMove={handleFrequentReaderActivity}
      onWheel={handleFrequentReaderActivity}
    >
      <ReaderTopBar
        reader={{
          chapterName: chapter?.name,
          incognitoMode,
          novelName: currentNovel?.name,
        }}
        navigation={{
          focusHandlers: chromeFocusHandlers,
          settingsOpen: readerSettingsOpen,
          onBack: handleReaderBack,
          onOpenSettings: toggleReaderSettings,
        }}
        bookmark={{
          active: Boolean(chapter?.bookmark),
          disabled: !chapter,
          loading: bookmarkMutation.isPending,
          onToggle: () => bookmarkMutation.mutate(),
        }}
        mediaRepair={{
          attention: mediaRepairAttention,
          disabled: !chapter || !currentNovel,
          loading: repairMediaMutation.isPending,
          visible: showMediaRepair,
          onRepair: () => repairMediaMutation.mutate(),
        }}
      />
      <Box className="norea-reader-body">
        {showChapterPanel ? (
          <ReaderChapterPanel
            chapters={chapters}
            currentChapterId={chapter?.id}
            loading={chapterListQuery.isLoading}
            onOpenChapter={openChapter}
          />
        ) : null}
        <Box className="norea-reader-content-frame">
          {readerContent}
          {hasChapterContent &&
          !isPdfChapter &&
          mediaRepairAttention &&
          dismissedMediaNoticeChapterId !== activeChapterId ? (
            <ReaderMediaRepairNotice
              disabled={!chapter || !currentNovel}
              loading={repairMediaMutation.isPending}
              onDismiss={() => setDismissedMediaNoticeChapterId(activeChapterId ?? null)}
              onRepairMedia={() => repairMediaMutation.mutate()}
            />
          ) : null}
          {preparedNextDocument && effectiveReaderAppearance.customJs.trim() === "" ? (
            <ReaderContent
              key={preparedNextDocument.contentKey}
              document={preparedNextDocument}
              settings={readerSettings}
              viewport={FULL_HEIGHT_READER_VIEWPORT}
            />
          ) : null}
          {showNovelEnd ? (
            <ReaderEndOfNovel
              check={novelEndCheck.check}
              novel={currentNovel}
              onBackToNovel={() => handleBackToNovel(currentNovelId)}
              onCheck={() => void novelEndCheck.run()}
              onContinue={() => openAdjacentChapter(1)}
            />
          ) : null}
        </Box>
        <Transition mounted={readerSettingsOpen && wideReader} {...OVERLAY_MOTION.sheetSide}>
          {(style) => (
            <ReaderSettingsSidePanel
              content={readerSettingsContent}
              novelId={chapterNovelId}
              novelName={currentNovel?.name}
              onClose={closeReaderSettingsPanel}
              sourceId={currentSourceId}
              sourceName={currentSourceName}
              style={style}
            />
          )}
        </Transition>
      </Box>
      <ReaderBottomBar
        chapterListExpanded={showChapterPanel || (chapterListOpen && !wideReader)}
        focusHandlers={chromeFocusHandlers}
        hasNextChapter={!!nextChapter}
        hasPreviousChapter={!!previousChapter}
        onNextChapter={() => openAdjacentChapter(1)}
        onOpenChapters={toggleChapters}
        onPreviousChapter={() => openAdjacentChapter(-1)}
        seekSlotRef={setSeekbarContainer}
      />
      <ReaderChapterSheet
        chapters={chapters}
        currentChapterId={chapter?.id}
        loading={chapterListQuery.isLoading}
        onClose={closeChapterList}
        onOpenChapter={openChapterFromList}
        opened={chapterListOpen && !wideReader}
      />
      <ReaderSettingsSheet
        content={readerSettingsContent}
        novelId={chapterNovelId}
        novelName={currentNovel?.name}
        onClose={closeReaderSettingsPanel}
        opened={readerSettingsOpen && !wideReader}
        sourceId={currentSourceId}
        sourceName={currentSourceName}
      />
    </Box>
  );
}
