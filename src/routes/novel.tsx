import { Button, Text, TextInput, VisuallyHidden } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useQuery } from "@tanstack/react-query";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { PageFrame, PageHeader, StateView } from "../components/AppFrame";
import { SourceAccessNotice } from "../components/SourceAccessVerifyButton";
import { ChipButton } from "../components/ChipButton";
import { IconButton } from "../components/IconButton";
import {
  ChapterListIcon,
  CheckIcon,
  CloseIcon,
  TrashIcon,
  DownloadIcon,
  DragIcon,
  EditIcon,
  FilterIcon,
  ImportIcon,
  MarkReadIcon,
  MarkUnreadIcon,
  MigrateIcon,
  ReaderSettingsIcon,
  RefreshAllIcon,
  RefreshIcon,
  SelectAllIcon,
  SelectIcon,
  ServerIcon,
  SourceIcon,
} from "../components/ui/icons";
import { OverflowMenu, type OverflowMenuItem } from "../components/ui/OverflowMenu";
import { ResponsiveSheet } from "../components/ui/ResponsiveSheet";
import { SelectionAction, SelectionBar, SelectionOverflowMenu } from "../components/ui/SelectionBar";
import {
  buildMissingChapterDownloadTargets,
  buildPreviousChapterDownloadTargets,
  chapterIdsBetween,
  chapterNumberValue,
  chaptersKey,
  EMPTY_CHAPTERS,
  filterChapterList,
  findChapterForJump,
  findContinueReadingTarget,
  FINISHED_PROGRESS,
  getNovelChapterStats,
  hasChapterListFilters,
  hasReadingHistory,
  NO_CHAPTER_LIST_FILTERS,
  novelKey,
  type ChapterListFilters,
  resolveNovelSourceUrl,
  sourceDuplicateChapterCountsById,
} from "../components/novel/novel-detail-model";
import { ChapterSortPicker } from "../components/novel/NovelActions";
import { ChapterRangeSheet } from "../components/novel/ChapterRangeSheet";
import { takeChapterSelectionHint } from "../components/novel/chapter-selection-hint";
import {
  ChapterRowsSkeleton,
  VirtualChapterList,
  type ServerAwareChapterListRow,
} from "../components/novel/NovelChapterList";
import { ChapterDifferenceManager } from "../components/novel/ChapterDifferenceManager";
import { useChapterDifferences } from "../components/novel/use-chapter-differences";
import { NovelHeroSkeleton, NovelWorkspace } from "../components/novel/NovelWorkspace";
import { NovelCategoryEditor } from "../components/novel/NovelCategoryEditor";
import { NovelMetadataOverrideEditor } from "../components/novel/NovelMetadataOverrideEditor";
import {
  ServerChapterManager,
  useManagedServerWork,
} from "../components/novel/ServerChapterManager";
import type { ServerNovelSource } from "../lib/content-sync/novel-source";
import { useLocalNovelEditor } from "../components/novel/use-local-novel-editor";
import { useNovelChapterActions } from "../components/novel/use-novel-chapter-actions";
import { useNovelDownloadStatuses } from "../components/novel/use-novel-download-statuses";
import { useNovelMetadata } from "../components/novel/use-novel-metadata";
import { useServerNovelSync } from "../components/novel/use-server-novel-sync";
import { ReaderSettingsPanel } from "../components/ReaderSettingsPanel";
import {
  hasStoredChapterContent,
  listChaptersByNovel,
  type ChapterListRow,
} from "../db/queries/chapter";
import { getNovelById } from "../db/queries/novel";
import { useTranslation } from "../i18n";
import { useDownloadGoalOfflineStates } from "../components/library/use-download-goal-offline-states";
import { NovelCheckPausedNotice } from "../components/novel/NovelCheckPausedNotice";
import { describeError } from "../lib/errors";
import { isAbortError } from "../lib/abort";
import { isNetworkUnavailableError } from "../lib/network";
import { normalizeSourceAccessRequiredError } from "../lib/plugins/source-access";
import { listServerChapterAvailability, readServerNovelSource } from "../lib/content-sync/novel-source";
import { usePageBackNavigation } from "../lib/android-back-navigation";
import {
  findPreviousAppHistoryEntry,
  trimAppNavigationHistoryTo,
} from "../lib/navigation-history";
import { pluginManager } from "../lib/plugins/manager";
import { usePageActivity } from "../lib/page-activity";
import { enqueueOpenSiteTask } from "../lib/tasks/source-tasks";
import { useLibraryStore } from "../store/library";
import { useReaderStore } from "../store/reader";
import "../styles/novel.css";
interface NovelDetailPageProps {
  id: number;
}

export function NovelDetailPage({ id }: NovelDetailPageProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const currentHref = useRouterState({ select: (state) => state.location.href });
  const active = usePageActivity();
  const defaultChapterSort = useLibraryStore((s) => s.defaultChapterSort);
  const setDefaultChapterSort = useLibraryStore((s) => s.setDefaultChapterSort);
  const showTagInLibrary = useLibraryStore((s) => s.showTagInLibrary);
  const lastReadChapterId = useReaderStore(
    (state) => state.lastReadChapterByNovel[id],
  );
  const [differenceManagerOpen, setDifferenceManagerOpen] = useState(false);
  const [readerSettingsOpen, setReaderSettingsOpen] = useState(false);
  const [serverManagerSource, setServerManagerSource] =
    useState<ServerNovelSource | null>(null);
  const [reorderMode, setReorderMode] = useState(false);
  const [categorySheetOpen, setCategorySheetOpen] = useState(false);
  const [completionSheetOpen, setCompletionSheetOpen] = useState(false);
  const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const chaptersHeadingId = useId();
  const [titleScrolledAway, setTitleScrolledAway] = useState(false);
  const [chapterSelectionMode, setChapterSelectionMode] = useState(false);
  const [selectedChapterIds, setSelectedChapterIds] = useState<
    ReadonlySet<number>
  >(() => new Set());
  const [lastToggledChapterId, setLastToggledChapterId] = useState<number | null>(null);
  const [chapterSelectionHintShown, setChapterSelectionHintShown] = useState(false);
  const [rangeSheetOpen, setRangeSheetOpen] = useState(false);
  const [jumpOpen, setJumpOpen] = useState(false);
  const [jumpQuery, setJumpQuery] = useState("");
  const [jumpMissed, setJumpMissed] = useState(false);
  const [jumpRequest, setJumpRequest] = useState<{ chapterId: number } | null>(null);
  const [chapterFiltersOpen, setChapterFiltersOpen] = useState(false);
  const [chapterFilters, setChapterFilters] = useState<ChapterListFilters>(NO_CHAPTER_LIST_FILTERS);
  const chapterSelectionGuardRef = useRef(false);

  const novelQuery = useQuery({
    meta: { errorPresentation: "inline" },
    queryKey: novelKey(id),
    queryFn: () => getNovelById(id, "committed"),
    enabled: active && id > 0,
    staleTime: Infinity,
  });

  const chaptersQuery = useQuery({
    queryKey: chaptersKey(id),
    queryFn: () => listChaptersByNovel(id, "committed"),
    enabled: active && id > 0,
    staleTime: Infinity,
  });
  const serverSourceQuery = useQuery({
    queryKey: ["content-server", "novel-source", id],
    queryFn: () => readServerNovelSource(id),
    enabled: active && id > 0,
    networkMode: "always",
    staleTime: Infinity,
  });
  const displayNovel = useMemo(
    () => serverSourceQuery.data && novelQuery.data
      ? { ...novelQuery.data, isLocal: false }
      : novelQuery.data,
    [novelQuery.data, serverSourceQuery.data],
  );
  const hasSourcePlugin = Boolean(novelQuery.data && !novelQuery.data.isLocal &&
    !novelQuery.data.path.startsWith("norea-folder:") && pluginManager.getPlugin(novelQuery.data.pluginId));
  const serverChaptersQuery = useQuery({
    queryKey: ["content-server", "novel-chapters", serverSourceQuery.data?.serverUrl, serverSourceQuery.data?.workId],
    queryFn: ({ signal }) => serverSourceQuery.data
      ? listServerChapterAvailability(serverSourceQuery.data, signal)
      : Promise.resolve({ paths: new Map<string, boolean>(), numbers: new Map<number, boolean>() }),
    enabled: active && Boolean(serverSourceQuery.data && novelQuery.data),
    staleTime: 30_000,
  });
  const serverSync = useServerNovelSync(id, active, novelQuery.data?.name ?? "");
  const offlineStates = useDownloadGoalOfflineStates(active && Boolean(novelQuery.data?.inLibrary));
  // Download goals cover only library works; a disabled query still holds the state from before removal.
  const offlineState = novelQuery.data?.inLibrary ? offlineStates?.get(id) : undefined;
  const { work: managedServerWork, confirmedAbsent: serverWorkAbsent } = useManagedServerWork(
    novelQuery.data ?? undefined,
    serverSourceQuery.data,
    active,
  );

  const differenceQuery = useChapterDifferences(novelQuery.data ?? undefined, chaptersQuery.data, managedServerWork);
  const differentIds = useMemo(() => new Set(differenceQuery.data?.differences.map(row => row.chapter.chapterId)), [differenceQuery.data]);

  const rows = useMemo<ServerAwareChapterListRow[]>(() => {
    const storedRows = chaptersQuery.data ?? EMPTY_CHAPTERS;
    if (!serverSourceQuery.data || !serverChaptersQuery.data) {
      return storedRows.map((chapter, index) => ({
        ...chapter,
        ordinal: index + 1,
        serverDifferent: differentIds.has(chapter.id),
      }));
    }
    const available = serverChaptersQuery.data;
    return storedRows.map((chapter, index) => {
      const serverComplete = available.paths.get(chapter.path)
        ?? (chapter.chapterNumber != null && /^\d+(?:\.\d+)?$/.test(chapter.chapterNumber)
          ? available.numbers.get(Number(chapter.chapterNumber)) : undefined);
      return {
        ...chapter,
        ordinal: index + 1,
        serverAvailable: serverComplete !== undefined,
        serverComplete,
        serverDifferent: differentIds.has(chapter.id),
      };
    });
  }, [chaptersQuery.data, serverChaptersQuery.data, serverSourceQuery.data, differentIds]);
  const chapters = useMemo(
    () => (defaultChapterSort === "desc" ? [...rows].reverse() : rows),
    [defaultChapterSort, rows],
  );
  const continueReadingTarget = useMemo(
    () => hasReadingHistory(rows, lastReadChapterId)
      ? findContinueReadingTarget(rows, lastReadChapterId)
      : null,
    [lastReadChapterId, rows],
  );
  const continueChapterId = continueReadingTarget?.chapter.id;
  const {
    sourceDuplicateChapters,
    toggle,
    refreshMetadata,
    fullRefreshMetadata,
  } = useNovelMetadata(id, novelQuery.data);
  const {
    clearDownload,
    clearSelectedDownloads,
    setSelectedChapterReadState,
    setRelativeChapterReadState,
    repairMedia,
    downloadChapter,
    downloadChapters,
  } = useNovelChapterActions(id, displayNovel, chapters);
  const statuses = useNovelDownloadStatuses(id, rows, active, novelQuery.data?.pluginId);
  const chapterFiltersActive = hasChapterListFilters(chapterFilters);
  const visibleChapters = useMemo(
    () => filterChapterList(chapters, chapterFilters, statuses),
    [chapterFilters, chapters, statuses],
  );
  const {
    addLocalChapters,
    reorderLocalChapters,
    localChapterError,
    openLocalChapterInput,
    openLocalMetadataEditor,
    reorderLocalChapter,
    editor: localNovelEditor,
  } = useLocalNovelEditor(id, displayNovel, chapters, defaultChapterSort);
  const sourceDuplicateChapterCounts = useMemo(
    () => sourceDuplicateChapterCountsById(chapters, sourceDuplicateChapters),
    [chapters, sourceDuplicateChapters],
  );
  const chapterStats = useMemo(() => getNovelChapterStats(rows), [rows]);
  const selectedChapters = useMemo(
    () => visibleChapters.filter((chapter) => selectedChapterIds.has(chapter.id)),
    [visibleChapters, selectedChapterIds],
  );
  const selectedChapterIdList = useMemo(
    () => selectedChapters.map((chapter) => chapter.id),
    [selectedChapters],
  );
  const selectedDownloadTargets = useMemo(
    () => buildMissingChapterDownloadTargets(selectedChapters, statuses),
    [selectedChapters, statuses],
  );
  const selectedDownloadedChapterIds = useMemo(
    () =>
      selectedChapters
        .filter(hasStoredChapterContent)
        .map((chapter) => chapter.id),
    [selectedChapters],
  );
  const previousDownloadTargets = useMemo(
    () => buildPreviousChapterDownloadTargets(chapters, selectedChapterIds, statuses),
    [chapters, selectedChapterIds, statuses],
  );
  const selectedUnreadCount = selectedChapters.filter(
    (chapter) => chapter.progress < FINISHED_PROGRESS,
  ).length;
  const selectedReadCount = selectedChapters.filter(
    (chapter) => chapter.progress > 0,
  ).length;
  const selectedChapterCount = selectedChapters.length;
  const selectedAnchorChapter =
    selectedChapterCount === 1 ? selectedChapters[0] : undefined;
  const selectedAnchorIndex = selectedAnchorChapter
    ? rows.findIndex((chapter) => chapter.id === selectedAnchorChapter.id)
    : -1;
  const selectedAnchorBeforeCount = Math.max(0, selectedAnchorIndex);
  const selectedAnchorAfterCount =
    selectedAnchorIndex < 0
      ? 0
      : Math.max(0, rows.length - selectedAnchorIndex - 1);
  const rangeStartChapterId =
    lastToggledChapterId !== null &&
    visibleChapters.some((chapter) => chapter.id === lastToggledChapterId)
      ? lastToggledChapterId
      : null;
  const allChaptersSelected =
    visibleChapters.length > 0 && selectedChapterCount === visibleChapters.length;
  const chapterSelectionBusy =
    clearSelectedDownloads.isPending ||
    setSelectedChapterReadState.isPending ||
    setRelativeChapterReadState.isPending;

  useEffect(() => {
    setChapterSelectionMode(false);
    setSelectedChapterIds(new Set());
    setReorderMode(false);
    setCategorySheetOpen(false);
    setRangeSheetOpen(false);
    setJumpOpen(false);
    setJumpQuery("");
    setJumpMissed(false);
    setJumpRequest(null);
    setChapterFiltersOpen(false);
    setChapterFilters(NO_CHAPTER_LIST_FILTERS);
    setDifferenceManagerOpen(false);
    chapterSelectionGuardRef.current = false;
  }, [id]);

  useEffect(() => {
    const title = titleRef.current;
    if (!title || !scrollElement || typeof IntersectionObserver === "undefined") {
      return;
    }
    const barHeight = scrollElement.querySelector<HTMLElement>(".norea-novel-app-bar")?.offsetHeight ?? 0;
    const observer = new IntersectionObserver(
      ([entry]) => setTitleScrolledAway(entry ? !entry.isIntersecting : false),
      { root: scrollElement, rootMargin: `-${barHeight}px 0px 0px` },
    );
    observer.observe(title);
    return () => observer.disconnect();
  }, [scrollElement, novelQuery.data?.id]);

  useEffect(() => {
    if (rows.length === 0) {
      setChapterSelectionMode(false);
      setSelectedChapterIds(new Set());
      return;
    }

    const availableChapterIds = new Set(rows.map((chapter) => chapter.id));
    setSelectedChapterIds((current) => {
      let changed = false;
      const next = new Set<number>();
      for (const chapterId of current) {
        if (availableChapterIds.has(chapterId)) {
          next.add(chapterId);
        } else {
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [rows]);

  useEffect(() => {
    if (!chapterSelectionMode) return;

    if (!chapterSelectionGuardRef.current) {
      const currentState =
        window.history.state && typeof window.history.state === "object"
          ? window.history.state
          : {};
      window.history.pushState(
        { ...currentState, noreaChapterSelection: true },
        "",
        currentHref,
      );
      chapterSelectionGuardRef.current = true;
    }

    const handlePopState = () => {
      if (!chapterSelectionGuardRef.current) return;
      chapterSelectionGuardRef.current = false;
      setSelectedChapterIds(new Set());
      setChapterSelectionMode(false);
    };

    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, [chapterSelectionMode, currentHref]);

  useEffect(() => {
    setChapterSelectionHintShown(chapterSelectionMode && takeChapterSelectionHint());
    if (!chapterSelectionMode) setLastToggledChapterId(null);
  }, [chapterSelectionMode]);

  function clearChapterSelectionState(): void {
    setSelectedChapterIds(new Set());
    setChapterSelectionMode(false);
  }

  function closeChapterSelectionMode(): void {
    if (chapterSelectionGuardRef.current) {
      window.history.back();
      return;
    }
    clearChapterSelectionState();
  }

  /** A tap while selecting: selects the row, or deselects it when it is selected. */
  function toggleChapterSelected(chapterId: number): void {
    setChapterSelectionMode(true);
    const next = new Set(selectedChapterIds);
    if (next.has(chapterId)) {
      next.delete(chapterId);
    } else {
      next.add(chapterId);
    }
    setSelectedChapterIds(next);
    setLastToggledChapterId(chapterId);
  }

  /**
   * A long press, right-click or Shift-click. Outside selection it starts one
   * with this row selected; inside it selects every row from the last toggled
   * row to this one. It only ever adds rows, and this row becomes the next
   * range start.
   */
  function extendChapterSelection(chapterId: number): void {
    const added =
      chapterSelectionMode && rangeStartChapterId !== null
        ? chapterIdsBetween(visibleChapters, rangeStartChapterId, chapterId)
        : [chapterId];
    setChapterSelectionMode(true);
    setSelectedChapterIds(new Set([...selectedChapterIds, ...added]));
    setLastToggledChapterId(chapterId);
  }

  function selectChapterRange(chapterIds: number[]): void {
    setRangeSheetOpen(false);
    setChapterSelectionMode(true);
    if (rangeStartChapterId === null && chapterIds[0] !== undefined) {
      setLastToggledChapterId(chapterIds[0]);
    }
    setSelectedChapterIds(new Set([...selectedChapterIds, ...chapterIds]));
  }

  function jumpToChapter(): void {
    const match = findChapterForJump(visibleChapters, jumpQuery);
    setJumpMissed(!match);
    if (match) setJumpRequest({ chapterId: match.id });
  }

  function closeChapterJump(): void {
    setJumpOpen(false);
    setJumpQuery("");
    setJumpMissed(false);
  }

  function selectAllChapters(): void {
    setChapterSelectionMode(true);
    setSelectedChapterIds(new Set(visibleChapters.map((chapter) => chapter.id)));
  }

  /** Applies the filters and drops selected rows they hide, so actions only touch what is shown. */
  function changeChapterFilters(next: ChapterListFilters): void {
    setChapterFilters(next);
    const shown = new Set(filterChapterList(chapters, next, statuses).map((chapter) => chapter.id));
    setSelectedChapterIds((current) => {
      const kept = new Set([...current].filter((chapterId) => shown.has(chapterId)));
      return kept.size === current.size ? current : kept;
    });
  }

  function deselectAllChapters(): void {
    setSelectedChapterIds(new Set());
    setLastToggledChapterId(null);
  }

  function goBack(): boolean {
    if (chapterSelectionMode) {
      closeChapterSelectionMode();
      return true;
    }

    const target = findPreviousAppHistoryEntry(currentHref, ["/reader"]);
    if (target) {
      trimAppNavigationHistoryTo(target);
      window.history.go(-target.steps);
      return true;
    }

    void navigate({ to: "/", replace: true });
    return true;
  }

  usePageBackNavigation(goBack);
  const closeReaderSettings = () => setReaderSettingsOpen(false);

  function openChapter(
    chapter: ChapterListRow,
    options?: { fromStart?: boolean },
  ): void {
    void navigate({
      to: "/reader",
      search: options?.fromStart
        ? { chapterId: chapter.id, fromStart: true }
        : { chapterId: chapter.id },
    });
  }

  function deleteChapterDownload(chapterId: number): void {
    clearDownload.mutate(chapterId);
  }

  function showAddedToLibrary(novelId: number): void {
    const toastId = `novel-added-to-library:${novelId}`;
    notifications.show({
      color: "ok",
      id: toastId,
      message: (
        <span className="norea-novel-toast">
          <span>{t("novel.addedToLibrary")}</span>
          <Button
            onClick={() => {
              notifications.hide(toastId);
              setCategorySheetOpen(true);
            }}
            size="compact-sm"
            variant="subtle"
          >
            {t("novel.changeCategory")}
          </Button>
        </span>
      ),
    });
  }

  function openSourceNovel(pluginId: string, url: string | null) {
    if (!url) return;
    const plugin = pluginManager.getPlugin(pluginId);
    if (!plugin) return;
    void enqueueOpenSiteTask(
      plugin,
      url,
      t("tasks.task.openSite", { source: plugin.name }),
    ).promise.catch(() => undefined);
  }

  if (id <= 0) {
    return (
      <>
        <PageHeader onBack={goBack} />
        <PageFrame>
          <StateView
            color="warn"
            title={t("novel.missingId")}
            message={t("novel.missingIdMessage")}
          />
        </PageFrame>
      </>
    );
  }

  if (novelQuery.isLoading) {
    return (
      <div aria-busy="true" className="norea-novel-page">
        <PageHeader className="norea-novel-app-bar" onBack={goBack} />
        <PageFrame className="norea-novel-frame" size="wide">
          <div className="norea-novel-layout" role="status">
            <VisuallyHidden>{t("novel.loading")}</VisuallyHidden>
            <aside className="norea-novel-info-pane">
              <NovelHeroSkeleton />
            </aside>
            <section className="norea-novel-chapters">
              <ChapterRowsSkeleton />
            </section>
          </div>
        </PageFrame>
      </div>
    );
  }

  const loadError = novelQuery.error;
  if (loadError) {
    return (
      <>
        <PageHeader onBack={goBack} />
        <PageFrame>
          <StateView
            color="danger"
            title={t("novel.loadFailed")}
            message={
              loadError instanceof Error
                ? loadError.message
                : String(loadError)
            }
          />
        </PageFrame>
      </>
    );
  }

  const novel = displayNovel;
  if (!novel) {
    return (
      <>
        <PageHeader onBack={goBack} />
        <PageFrame>
          <StateView
            color="warn"
            title={t("novel.notFound")}
            message={t("novel.notFoundMessage", { id })}
          />
        </PageFrame>
      </>
    );
  }

  const allowSourceAccess = hasSourcePlugin;
  const sourceUrl = allowSourceAccess ? resolveNovelSourceUrl(novel) : null;
  const sourcePlugin = novel.isLocal || !allowSourceAccess
    ? null
    : pluginManager.getPlugin(novel.pluginId);
  const sourceName = novel.isLocal
    ? t("novel.localSource")
    : (novel.pluginName ?? sourcePlugin?.name ?? novel.pluginId);
  const metadataRefreshError =
    refreshMetadata.error ?? fullRefreshMetadata.error;
  // Automatic content-server lookups stay silent on normal pages (docs/content-sync.md);
  // offline and challenge failures are already surfaced by the task queue.
  const sourceRefreshFailure = serverSync.sourceError &&
    !isAbortError(serverSync.sourceError) &&
    !isNetworkUnavailableError(serverSync.sourceError) &&
    normalizeSourceAccessRequiredError(serverSync.sourceError) === null
    ? serverSync.sourceError
    : null;

  const toggleLibrary = () => toggle.mutate(novel.inLibrary ? {
    downloadedCount: chapterStats.downloaded,
    serverWork: !serverWorkAbsent,
  } : undefined, {
    onSuccess: (result) => {
      if (result?.inLibrary) showAddedToLibrary(result.novel.id);
      else if (!result && serverSourceQuery.data) serverSync.retry();
    },
  });
  const overflowItems: OverflowMenuItem[] = [];
  if (!novel.isLocal) {
    overflowItems.push({
      disabled: refreshMetadata.isPending || fullRefreshMetadata.isPending,
      icon: RefreshAllIcon,
      label: t("novel.refreshAllDetails"),
      onClick: () => fullRefreshMetadata.mutate(),
    });
  }
  if (!novel.isLocal) {
    overflowItems.push({
      icon: EditIcon,
      label: t("novel.metadataOverride.edit"),
      onClick: () => setCompletionSheetOpen(true),
    });
  }
  if (novel.inLibrary && allowSourceAccess && !novel.isLocal) {
    overflowItems.push({
      icon: MigrateIcon,
      label: t("novel.mergeSource"),
      onClick: () =>
        void navigate({
          replace: true,
          search: { sourceNovelId: novel.id },
          to: "/novel-merge",
        }),
    });
  }
  if (managedServerWork) {
    overflowItems.push({
      icon: ServerIcon,
      label: t("contentSync.manageChapters"),
      onClick: () => setServerManagerSource({ ...managedServerWork }),
    });
  }
  if (novel.isLocal) {
    overflowItems.push(
      {
        icon: EditIcon,
        label: t("novel.local.editMetadata"),
        onClick: openLocalMetadataEditor,
      },
      {
        disabled: chapters.length < 2,
        icon: DragIcon,
        label: t("novel.local.reorderChapters"),
        onClick: () => {
          clearChapterSelectionState();
          changeChapterFilters(NO_CHAPTER_LIST_FILTERS);
          setChapterFiltersOpen(false);
          setReorderMode(true);
        },
      },
    );
  }

  if (novel.inLibrary) {
    overflowItems.push({
      danger: true,
      disabled: toggle.isPending,
      label: t("novel.removeFromLibrary"),
      onClick: toggleLibrary,
    });
  }

  const rangeStartChapter = rangeStartChapterId === null
    ? undefined
    : chapters.find((chapter) => chapter.id === rangeStartChapterId);
  const selectionMoreItems: OverflowMenuItem[] = [];
  if (!novel.isLocal) {
    selectionMoreItems.push({
      disabled: previousDownloadTargets.length === 0,
      icon: DownloadIcon,
      label: t("novel.selection.downloadPrevious", { count: previousDownloadTargets.length }),
      onClick: () => downloadChapters(previousDownloadTargets),
    });
  }
  if (selectedAnchorChapter) {
    const anchorChapterId = selectedAnchorChapter.id;
    selectionMoreItems.push(
      {
        disabled: selectedAnchorBeforeCount === 0,
        icon: MarkReadIcon,
        label: t("novel.selection.markPreviousRead", { count: selectedAnchorBeforeCount }),
        onClick: () =>
          setRelativeChapterReadState.mutate({ anchorChapterId, direction: "before", unread: false }),
      },
      {
        disabled: selectedAnchorAfterCount === 0,
        icon: MarkUnreadIcon,
        label: t("novel.selection.markFollowingUnread", { count: selectedAnchorAfterCount }),
        onClick: () =>
          setRelativeChapterReadState.mutate({ anchorChapterId, direction: "after", unread: true }),
      },
    );
  }

  if (!novel.isLocal) {
    selectionMoreItems.push({
      danger: true,
      disabled: selectedDownloadedChapterIds.length === 0,
      icon: TrashIcon,
      label: t("novel.selection.deleteDownloads"),
      onClick: () => clearSelectedDownloads.mutate(selectedDownloadedChapterIds),
    });
  }

  return (
    <>
      <div className="norea-novel-page" ref={setScrollElement}>
        {chapterSelectionMode ? (
          <SelectionBar
            actions={
              <>
                <SelectionAction
                  disabled={selectedDownloadTargets.length === 0 || chapterSelectionBusy}
                  icon={DownloadIcon}
                  label={t("novel.selection.downloadSelected")}
                  onClick={() => downloadChapters(selectedDownloadTargets)}
                />
                <SelectionAction
                  disabled={selectedUnreadCount === 0 || chapterSelectionBusy}
                  icon={MarkReadIcon}
                  aria-label={t("novel.selection.markRead")}
                  label={t("selection.markRead")}
                  onClick={() =>
                    setSelectedChapterReadState.mutate({
                      chapterIds: selectedChapterIdList,
                      unread: false,
                    })
                  }
                />
                <SelectionAction
                  disabled={selectedReadCount === 0 || chapterSelectionBusy}
                  icon={MarkUnreadIcon}
                  aria-label={t("novel.selection.markUnread")}
                  label={t("selection.markUnread")}
                  onClick={() =>
                    setSelectedChapterReadState.mutate({
                      chapterIds: selectedChapterIdList,
                      unread: true,
                    })
                  }
                />
                <SelectionAction
                  disabled={chapterSelectionBusy}
                  icon={SelectAllIcon}
                  aria-label={t("novel.selection.selectRange")}
                  label={t("selection.selectRange")}
                  onClick={() => setRangeSheetOpen(true)}
                />
                {selectionMoreItems.length > 0 ? (
                  <SelectionOverflowMenu
                    disabled={
                      chapterSelectionBusy ||
                      selectionMoreItems.every((item) => item.disabled)
                    }
                    items={selectionMoreItems}
                    label={t("common.more")}
                  />
                ) : null}
              </>
            }
            allSelected={allChaptersSelected}
            hint={chapterSelectionHintShown ? t("novel.selection.hint") : undefined}
            label={t("novel.selection.selectedCount", { count: selectedChapterCount })}
            onDeselectAll={deselectAllChapters}
            onExit={closeChapterSelectionMode}
            onSelectAll={selectAllChapters}
            selectAllDisabled={visibleChapters.length === 0}
            selectAllPending={false}
          />
        ) : (
          <PageHeader
            actions={
              <>
                {novel.isLocal ? (
                  <IconButton
                    disabled={addLocalChapters.isPending}
                    label={t("novel.local.addChapters")}
                    loading={addLocalChapters.isPending}
                    onClick={openLocalChapterInput}
                    size="lg"
                  >
                    <ImportIcon />
                  </IconButton>
                ) : (
                  <IconButton
                    disabled={refreshMetadata.isPending || fullRefreshMetadata.isPending}
                    label={t("novel.checkNewChapters")}
                    loading={refreshMetadata.isPending || fullRefreshMetadata.isPending}
                    onClick={() => refreshMetadata.mutate()}
                    size="lg"
                  >
                    <RefreshIcon />
                  </IconButton>
                )}
                {allowSourceAccess && !novel.isLocal ? (
                  <IconButton
                    disabled={!sourceUrl}
                    label={t("novel.openInWebView")}
                    onClick={() => openSourceNovel(novel.pluginId, sourceUrl)}
                    size="lg"
                  >
                    <SourceIcon />
                  </IconButton>
                ) : null}
                <IconButton
                  active={readerSettingsOpen}
                  aria-expanded={readerSettingsOpen}
                  label={t("novel.readerSettingsForNovel")}
                  onClick={() => setReaderSettingsOpen(true)}
                  size="lg"
                >
                  <ReaderSettingsIcon />
                </IconButton>
                <OverflowMenu items={overflowItems} label={t("novel.moreOptions")} />
              </>
            }
            className="norea-novel-app-bar"
            data-title-visible={titleScrolledAway ? "true" : undefined}
            onBack={goBack}
            title={<span aria-hidden="true">{novel.name}</span>}
            titleElement="span"
          />
        )}
        <PageFrame className="norea-novel-frame" size="wide">
          <div className="norea-novel-layout">
            <aside className="norea-novel-info-pane">
              <NovelWorkspace
                key={novel.id}
                novel={novel}
                source={{
                  allowAccess: allowSourceAccess,
                  hasServer: Boolean(serverSourceQuery.data),
                  name: sourceName,
                }}
                chapters={{
                  items: chapters,
                  stats: chaptersQuery.data ? chapterStats : undefined,
                  checkingNew: serverSync.checking,
                  downloadStatuses: statuses,
                  lastReadId: lastReadChapterId,
                  offlineState,
                }}
                actions={{
                  libraryBusy: toggle.isPending,
                  onRead: openChapter,
                  onSelectChapters: () => setChapterSelectionMode(true),
                  onSelectGenre: (genre) => {
                    showTagInLibrary(genre);
                    void navigate({ to: "/" });
                  },
                  onToggleLibrary: toggleLibrary,
                }}
                categoryChips={novel.inLibrary || novel.categories?.length || serverSourceQuery.data ? (
                  <NovelCategoryEditor
                    key={novel.id}
                    active={active}
                    novel={{
                      id: novel.id,
                      name: novel.name,
                      initialCategories: novel.categories,
                    }}
                    sheet={{
                      opened: categorySheetOpen,
                      onClose: () => setCategorySheetOpen(false),
                      onOpen: () => setCategorySheetOpen(true),
                    }}
                  />
                ) : null}
                titleRef={titleRef}
              />
            </aside>

            <section aria-labelledby={chaptersHeadingId} className="norea-novel-chapters">
              <div
                className="norea-novel-chapters-header"
                data-jump-open={(jumpOpen || chapterFiltersOpen) && !reorderMode ? "true" : undefined}
              >
                <h2 className="norea-novel-chapters-title" id={chaptersHeadingId}>
                  {chapterFiltersActive
                    ? t("novel.chapterSummaryFiltered", {
                        shown: visibleChapters.length,
                        total: chapters.length,
                        downloaded: chapterStats.downloaded,
                        unread: chapterStats.unread,
                      })
                    : t("novel.chapterSummary", {
                        total: chapters.length,
                        downloaded: chapterStats.downloaded,
                        unread: chapterStats.unread,
                      })}
                </h2>
                {managedServerWork ? <ChipButton
                  disabled={!chaptersQuery.data}
                  onClick={() => {
                    setDifferenceManagerOpen(true);
                    if (!differenceQuery.isFetching) void differenceQuery.refetch();
                  }}
                >{differenceQuery.isFetching && !differenceQuery.data
                    ? (differenceQuery.progress.total > 0
                      ? t("chapterDifference.checking", differenceQuery.progress)
                      : t("chapterDifference.checkingStart"))
                    : differenceQuery.error ? t("chapterDifference.checkFailed")
                    : differentIds.size > 0 ? t("chapterDifference.manage", { count: differentIds.size })
                    : differenceQuery.data?.errors.length ? t("chapterDifference.unchecked", { count: differenceQuery.data.errors.length })
                    : t("chapterDifference.none")}</ChipButton> : null}
                {reorderMode ? (
                  <IconButton
                    label={t("novel.local.finishReorder")}
                    onClick={() => setReorderMode(false)}
                    size="lg"
                  >
                    <CheckIcon />
                  </IconButton>
                ) : (
                  <>
                    {chapters.length > 0 ? (
                      <IconButton
                        active={jumpOpen}
                        aria-expanded={jumpOpen}
                        label={t("novel.jump.open")}
                        onClick={() => (jumpOpen ? closeChapterJump() : setJumpOpen(true))}
                        size="lg"
                      >
                        <ChapterListIcon />
                      </IconButton>
                    ) : null}
                    {chapters.length > 0 ? (
                      <IconButton
                        active={chapterFiltersOpen || chapterFiltersActive}
                        aria-expanded={chapterFiltersOpen}
                        label={t("novel.filter.open")}
                        onClick={() => setChapterFiltersOpen((open) => !open)}
                        size="lg"
                      >
                        <FilterIcon />
                      </IconButton>
                    ) : null}
                    <ChapterSortPicker
                      onChange={setDefaultChapterSort}
                      value={defaultChapterSort}
                    />
                    {chapters.length > 0 && !chapterSelectionMode ? (
                      <IconButton
                        label={t("novel.select")}
                        onClick={() => setChapterSelectionMode(true)}
                        size="lg"
                      >
                        <SelectIcon />
                      </IconButton>
                    ) : null}
                    {jumpOpen && chapters.length > 0 ? (
                      <form
                        className="norea-novel-chapter-jump"
                        onSubmit={(event) => {
                          event.preventDefault();
                          jumpToChapter();
                        }}
                        role="search"
                      >
                        <TextInput
                          aria-label={t("novel.jump.open")}
                          autoFocus
                          className="norea-novel-chapter-jump-input"
                          enterKeyHint="go"
                          error={jumpMissed ? t("novel.jump.noMatch", { query: jumpQuery.trim() }) : undefined}
                          onChange={(event) => {
                            setJumpQuery(event.currentTarget.value);
                            setJumpMissed(false);
                          }}
                          onKeyDown={(event) => {
                            if (event.key === "Escape") closeChapterJump();
                          }}
                          placeholder={t("novel.jump.placeholder")}
                          value={jumpQuery}
                        />
                        <IconButton label={t("novel.jump.close")} onClick={closeChapterJump} size="lg">
                          <CloseIcon />
                        </IconButton>
                      </form>
                    ) : null}
                    {chapterFiltersOpen && chapters.length > 0 ? (
                      <div aria-label={t("novel.filter.label")} className="norea-novel-chapter-filters" role="group">
                        {(["unread", "downloaded", "queued"] as const).map((filter) => (
                          <ChipButton
                            className="norea-novel-chapter-filter"
                            key={filter}
                            onClick={() => changeChapterFilters({ ...chapterFilters, [filter]: !chapterFilters[filter] })}
                            selected={chapterFilters[filter]}
                          >
                            {t(`novel.filter.${filter}`)}
                          </ChipButton>
                        ))}
                        {chapterFiltersActive ? (
                          <ChipButton
                            className="norea-novel-chapter-filter"
                            onClick={() => changeChapterFilters(NO_CHAPTER_LIST_FILTERS)}
                          >
                            {t("common.clear")}
                          </ChipButton>
                        ) : null}
                      </div>
                    ) : null}
                  </>
                )}
              </div>

              {localChapterError ? (
                <Text c="danger" className="norea-novel-local-error" size="sm">
                  {localChapterError}
                </Text>
              ) : null}

              {metadataRefreshError ? (
                <Text c="danger" className="norea-novel-local-error" size="sm">
                  {metadataRefreshError instanceof Error
                    ? metadataRefreshError.message
                    : String(metadataRefreshError)}
                </Text>
              ) : null}

              <NovelCheckPausedNotice
                active={active && novel.inLibrary && hasSourcePlugin && !serverSourceQuery.data && !serverSync.checking}
                checkNow={refreshMetadata}
                novelId={novel.id}
              />

              {sourcePlugin ? (
                <SourceAccessNotice
                  active={active}
                  sourceId={sourcePlugin.id}
                  sourceName={sourceName}
                />
              ) : null}

              {sourceRefreshFailure ? (
                <StateView
                  action={{ label: t("common.retry"), onClick: serverSync.retry }}
                  color="warn"
                  title={t("novel.syncFailed")}
                  message={
                    <span title={describeError(sourceRefreshFailure)}>
                      {t("contentSync.sourceRefreshFailed")}
                    </span>
                  }
                />
              ) : null}

              {chaptersQuery.isLoading ? (
                <div role="status">
                  <VisuallyHidden>{t("novel.loadingChapters")}</VisuallyHidden>
                  <ChapterRowsSkeleton />
                </div>
              ) : chapters.length === 0 ? (
                <StateView
                  title={t("novel.noChapters")}
                  message={t(novel.isLocal ? "novel.noLocalChaptersMessage" : "novel.noChaptersMessage")}
                  action={
                    novel.isLocal
                      ? {
                          label: t("novel.local.addChapters"),
                          onClick: openLocalChapterInput,
                        }
                      : {
                          label: t("common.refresh"),
                          onClick: () => fullRefreshMetadata.mutate(),
                        }
                  }
                />
              ) : visibleChapters.length === 0 ? (
                <StateView
                  action={{ label: t("novel.filter.clear"), onClick: () => changeChapterFilters(NO_CHAPTER_LIST_FILTERS) }}
                  title={t("novel.filter.noMatch")}
                  message={t("novel.filter.noMatchMessage")}
                />
              ) : (
                <VirtualChapterList
                  chapters={{
                    items: visibleChapters,
                    duplicateSourceCounts: sourceDuplicateChapterCounts,
                  }}
                  navigation={{
                    continueChapterId,
                    jumpRequest,
                    scrollElement,
                    onOpen: (chapter) => {
                      openChapter(
                        chapter,
                        continueReadingTarget?.fromStart &&
                          chapter.id === continueReadingTarget.chapter.id
                          ? { fromStart: true }
                          : undefined,
                      );
                    },
                  }}
                  selection={{
                    active: chapterSelectionMode,
                    rangeStartId: chapterSelectionMode ? rangeStartChapterId : null,
                    selectedIds: selectedChapterIds,
                    onExtend: extendChapterSelection,
                    onToggle: toggleChapterSelected,
                  }}
                  reorder={{
                    active: novel.isLocal && reorderMode,
                    pending: reorderLocalChapters.isPending,
                    onReorder: reorderLocalChapter,
                  }}
                  downloads={{
                    canDelete: !novel.isLocal,
                    deleteBusyChapterId: clearDownload.variables,
                    deletePending: clearDownload.isPending,
                    repairBusyChapterId: repairMedia.variables?.id,
                    repairPending: repairMedia.isPending,
                    statuses,
                    onDelete: (chapterId) => {
                      if (novel.isLocal) return;
                      deleteChapterDownload(chapterId);
                    },
                    onDownload: downloadChapter,
                    onRepairMedia: (chapter) => repairMedia.mutate(chapter),
                  }}
                />
              )}
            </section>
          </div>
        </PageFrame>
      </div>

      {differenceManagerOpen && managedServerWork ? <ChapterDifferenceManager
        key={`${id}:${managedServerWork.serverUrl}:${managedServerWork.workId}`}
        novelId={id}
        source={managedServerWork}
        differences={differenceQuery.data?.differences ?? []}
        scan={{
          refreshing: differenceQuery.isFetching,
          progress: differenceQuery.progress,
          errors: differenceQuery.data?.errors.length ?? 0,
          error: differenceQuery.error,
          onRefresh: () => { void differenceQuery.refetch(); },
          onCancel: differenceQuery.cancel,
        }}
        onClose={() => { differenceQuery.cancel(); setDifferenceManagerOpen(false); }}
      /> : null}

      <ChapterRangeSheet
        chapters={visibleChapters}
        initialFrom={rangeStartChapter ? chapterNumberValue(rangeStartChapter) : null}
        onClose={() => setRangeSheetOpen(false)}
        onSelect={selectChapterRange}
        opened={rangeSheetOpen}
      />

      {novel.isLocal ? null : (
        <NovelMetadataOverrideEditor
          active={active}
          novel={novel}
          onClose={() => setCompletionSheetOpen(false)}
          opened={completionSheetOpen}
        />
      )}

      {serverManagerSource ? (
        <ServerChapterManager
          name={novel.name}
          onClose={() => setServerManagerSource(null)}
          source={serverManagerSource}
        />
      ) : null}

      <ResponsiveSheet
        desktopVariant="side"
        fullScreenOnPhone
        opened={readerSettingsOpen}
        onClose={closeReaderSettings}
        title={t("readerSettings.novel.title", { name: novel.name })}
      >
        <ReaderSettingsPanel
          target={{
            kind: "novel",
            novelId: novel.id,
            sourceId: novel.pluginId,
            sourceLabel: sourceName,
            label: novel.name,
          }}
        />
      </ResponsiveSheet>

      {localNovelEditor}
    </>
  );
}
