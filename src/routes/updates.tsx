import { useCallback, useEffect, useMemo, useState } from "react";
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type InfiniteData,
} from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Button, Loader, Progress, Stack } from "@mantine/core";
import { PageFrame, PageHeader, StateView } from "../components/AppFrame";
import { IconButton } from "../components/IconButton";
import { CloseIcon, RefreshIcon, UpdatesIcon } from "../components/ui/icons";
import {
  groupFailuresBySource,
  UpdateFailures,
} from "../components/updates/UpdateFailures";
import {
  daysBefore,
  groupUpdatesByDate,
  type UpdateListItem,
} from "../components/updates/update-groups";
import {
  UpdateRow,
  UpdateRowsSkeleton,
  UpdateRunRow,
} from "../components/updates/UpdateRows";
import {
  listLibraryUpdatesPage,
  type LibraryUpdateEntry,
  type LibraryUpdatesCursor,
  type LibraryUpdatesPage,
  type LibraryUpdatesScope,
} from "../db/queries/chapter";
import {
  enqueueChapterDownload,
  listChapterDownloadStatuses,
  subscribeChapterDownloads,
  type ChapterDownloadStatus,
} from "../lib/tasks/chapter-download";
import {
  cancelLibraryUpdateCheck,
  checkForNewChapters,
} from "../lib/updates/check-library-updates";
import { subscribeUpdatesIndexChanges } from "../lib/updates/update-index-events";
import { isAbortError } from "../lib/abort";
import { describeError } from "../lib/errors";
import { formatRelativeTimeForLocale, useTranslation, type AppLocale } from "../i18n";
import { getLatestLibraryCheckAt } from "../db/queries/novel-freshness";
import { useOverlayBackNavigation } from "../lib/android-back-navigation";
import { useUpdatesStore } from "../store/updates";
import { useUpdatesSeenStore } from "../store/updates-seen";
import "../styles/updates.css";

const UPDATES_PAGE_SIZE = 100;
const UPDATES_INDEX_REFRESH_DEBOUNCE_MS = 500;
const LOAD_MORE_THRESHOLD_PX = 480;
const APP_SCROLL_SELECTOR = ".norea-app-scroll";
export const UPDATES_LIST_KEY = ["updates", "list"] as const;
const LAST_CHECKED_KEY = ["updates", "last-checked"] as const;

export function updatesListQueryKey(view: LibraryUpdatesScope) {
  return [...UPDATES_LIST_KEY, view] as const;
}

export type UpdatesInfiniteData = InfiniteData<
  LibraryUpdatesPage,
  LibraryUpdatesCursor | null
>;

function uniqueByChapter(
  pages: readonly LibraryUpdatesPage[] | undefined,
): LibraryUpdateEntry[] {
  if (!pages || pages.length === 0) return [];
  const seen = new Set<number>();
  const rows: LibraryUpdateEntry[] = [];
  for (const page of pages) {
    for (const entry of page.updates) {
      if (seen.has(entry.chapterId)) continue;
      seen.add(entry.chapterId);
      rows.push(entry);
    }
  }
  return rows;
}

export function markUpdatesPagesDownloaded(
  data: UpdatesInfiniteData | undefined,
  chapterIds: ReadonlySet<number>,
): UpdatesInfiniteData | undefined {
  if (!data || chapterIds.size === 0) return data;
  let changed = false;
  const pages = data.pages.map((page) => {
    let updated: LibraryUpdateEntry[] | null = null;
    for (let index = 0; index < page.updates.length; index += 1) {
      const row = page.updates[index]!;
      if (!chapterIds.has(row.chapterId) || row.isDownloaded) continue;
      updated ??= [...page.updates];
      updated[index] = { ...row, isDownloaded: true };
    }
    if (!updated) return page;
    changed = true;
    return { ...page, updates: updated };
  });
  return changed ? { ...data, pages } : data;
}

function getUpdatesScrollElement(): HTMLElement | null {
  return document.querySelector<HTMLElement>(APP_SCROLL_SELECTOR);
}

function getUpdatesScrollMetrics(): {
  clientHeight: number;
  scrollHeight: number;
  scrollTop: number;
} {
  const scrollContainer = getUpdatesScrollElement();
  if (scrollContainer) {
    return {
      clientHeight: scrollContainer.clientHeight,
      scrollHeight: scrollContainer.scrollHeight,
      scrollTop: scrollContainer.scrollTop,
    };
  }

  const scrollElement = document.scrollingElement ?? document.documentElement;
  return {
    clientHeight: window.innerHeight,
    scrollHeight: scrollElement.scrollHeight,
    scrollTop: scrollElement.scrollTop,
  };
}

function formatUpdateDay(
  dayStart: number,
  locale: AppLocale,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  const now = new Date();
  const delta = daysBefore(dayStart, now);
  if (delta === 0) return t("time.today");
  if (delta === 1) return t("time.yesterday");
  const date = new Date(dayStart);
  return new Intl.DateTimeFormat(locale, {
    day: "numeric",
    month: "short",
    weekday: "short",
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  }).format(date);
}

interface UpdatesPageProps {
  active?: boolean;
}

export function UpdatesPage({ active = true }: UpdatesPageProps) {
  const { locale, t } = useTranslation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const lastCheckResult = useUpdatesStore((state) => state.lastCheckResult);
  const applyCheckResult = useUpdatesStore((state) => state.applyCheckResult);
  const view = useUpdatesStore((state) => state.view);
  const setView = useUpdatesStore((state) => state.setView);
  const markUpdatesSeen = useUpdatesSeenStore((state) => state.markUpdatesSeen);
  const [checkProgress, setCheckProgress] = useState<{
    current: number;
    total: number;
  } | null>(null);
  const [downloadStatuses, setDownloadStatuses] = useState<
    ReadonlyMap<number, ChapterDownloadStatus>
  >(() => new Map());

  const lastCheckedAt = useQuery({
    queryKey: LAST_CHECKED_KEY,
    queryFn: () => getLatestLibraryCheckAt("committed"),
    enabled: active,
  });

  const updatesQuery = useInfiniteQuery({
    meta: { errorPresentation: "inline" },
    queryKey: updatesListQueryKey(view),
    queryFn: ({ pageParam }) =>
      listLibraryUpdatesPage(UPDATES_PAGE_SIZE, pageParam, view, "committed"),
    initialPageParam: null as LibraryUpdatesCursor | null,
    getNextPageParam: (lastPage) =>
      lastPage.hasMore ? (lastPage.nextCursor ?? undefined) : undefined,
    enabled: active,
  });
  const updates = useMemo(
    () => uniqueByChapter(updatesQuery.data?.pages),
    [updatesQuery.data],
  );
  const hasLoaded = updatesQuery.data !== undefined;
  const hasMoreUpdates = updatesQuery.hasNextPage;
  const isInitialLoading = active && updatesQuery.isPending && !hasLoaded;
  const isLoadingMore = updatesQuery.isFetchingNextPage;

  const markChaptersDownloaded = useCallback(
    (chapterIds: Iterable<number>) => {
      const ids = new Set(chapterIds);
      if (ids.size === 0) return;
      queryClient.setQueriesData<UpdatesInfiniteData>(
        { queryKey: UPDATES_LIST_KEY },
        (current) => markUpdatesPagesDownloaded(current, ids),
      );
    },
    [queryClient],
  );

  const check = useMutation({
    meta: { errorPresentation: "inline" },
    /** Without novels, checks the whole library; with them, retries only those novels. */
    mutationFn: (novelIds?: readonly number[]) => {
      const cachedNewPages = queryClient.getQueryData<UpdatesInfiniteData>(
        updatesListQueryKey("new"),
      );
      const loadedWindowSize = uniqueByChapter(cachedNewPages?.pages).length;
      return checkForNewChapters({
        aggregateTaskTitle: t("tasks.task.checkLibraryUpdates"),
        limit: Math.max(UPDATES_PAGE_SIZE, loadedWindowSize),
        novelIds,
        onProgress: ({ current, total }) => setCheckProgress({ current, total }),
        taskTitle: (novel) =>
          t("tasks.task.checkUpdates", { name: novel.name }),
      });
    },
    onMutate: () => setCheckProgress(null),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: LAST_CHECKED_KEY });
    },
    onSuccess: (result, novelIds) => {
      applyCheckResult(result, novelIds);
      queryClient.setQueryData<UpdatesInfiniteData>(updatesListQueryKey("new"), {
        pageParams: [null],
        pages: [
          {
            hasMore: result.hasMoreUpdates,
            nextCursor: result.nextUpdateCursor,
            updates: result.updates,
          },
        ],
      });
      // A check returns the new-chapter list; the backlog reloads through invalidation instead.
      void queryClient.invalidateQueries({
        queryKey: updatesListQueryKey("backlog"),
      });
      void queryClient.invalidateQueries({
        queryKey: ["novel"],
        refetchType: "active",
      });
    },
  });

  const loadMoreIfNeeded = useCallback(() => {
    if (
      !hasLoaded ||
      !active ||
      updatesQuery.isFetching ||
      check.isPending ||
      !hasMoreUpdates
    ) {
      return;
    }

    const scrollMetrics = getUpdatesScrollMetrics();
    const distanceToBottom =
      scrollMetrics.scrollHeight -
      scrollMetrics.clientHeight -
      scrollMetrics.scrollTop;

    if (distanceToBottom <= LOAD_MORE_THRESHOLD_PX) {
      void updatesQuery.fetchNextPage();
    }
  }, [
    active,
    check.isPending,
    hasLoaded,
    hasMoreUpdates,
    updatesQuery.fetchNextPage,
    updatesQuery.isFetching,
  ]);

  // Chapters on screen while Updates is open count as seen, so they do not raise the badge.
  useEffect(() => {
    if (!active || view !== "new") return;
    markUpdatesSeen();
    return subscribeUpdatesIndexChanges(() => markUpdatesSeen());
  }, [active, markUpdatesSeen, view]);
  useOverlayBackNavigation(active && view === "backlog", () => setView("new"));

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const clearTimer = () => {
      if (!timer) return;
      clearTimeout(timer);
      timer = null;
    };

    const unsubscribe = subscribeUpdatesIndexChanges(() => {
      void queryClient.invalidateQueries({ queryKey: LAST_CHECKED_KEY });
      if (!active) {
        clearTimer();
        void queryClient.invalidateQueries({
          queryKey: UPDATES_LIST_KEY,
          refetchType: "none",
        });
        return;
      }
      // Debounce rapid index mutations during library checks before refetching the active list.
      clearTimer();
      timer = setTimeout(() => {
        timer = null;
        void queryClient.invalidateQueries({ queryKey: UPDATES_LIST_KEY });
      }, UPDATES_INDEX_REFRESH_DEBOUNCE_MS);
    });

    return () => {
      if (timer !== null) {
        clearTimer();
        void queryClient.invalidateQueries({
          queryKey: UPDATES_LIST_KEY,
          refetchType: "none",
        });
      }
      unsubscribe();
    };
  }, [active, queryClient]);

  useEffect(() => {
    let animationFrame: number | null = null;
    let pendingStatuses = new Map<number, ChapterDownloadStatus | null>();
    let pendingDownloadedChapterIds = new Set<number>();

    const flushUpdates = () => {
      animationFrame = null;
      const statuses = pendingStatuses;
      const downloadedChapterIds = pendingDownloadedChapterIds;
      pendingStatuses = new Map();
      pendingDownloadedChapterIds = new Set();
      if (statuses.size > 0) {
        setDownloadStatuses((current) => {
          let next: Map<number, ChapterDownloadStatus> | null = null;
          for (const [chapterId, status] of statuses) {
            if (status === null) {
              if (!(next ?? current).has(chapterId)) continue;
              next ??= new Map(current);
              next.delete(chapterId);
              continue;
            }
            const previous = (next ?? current).get(chapterId);
            if (
              previous?.kind === status.kind &&
              (previous.kind !== "failed" ||
                (status.kind === "failed" && previous.error === status.error))
            ) {
              continue;
            }
            next ??= new Map(current);
            next.set(chapterId, status);
          }
          return next ?? current;
        });
      }
      if (downloadedChapterIds.size > 0) {
        markChaptersDownloaded(downloadedChapterIds);
      }
    };

    const unsubscribe = subscribeChapterDownloads((event) => {
      if (active) {
        pendingStatuses.set(
          event.job.id,
          event.status.kind === "cancelled" ? null : event.status,
        );
      }
      if (event.status.kind === "done") {
        pendingDownloadedChapterIds.add(event.job.id);
      }
      if (pendingStatuses.size > 0 || pendingDownloadedChapterIds.size > 0) {
        animationFrame ??= requestAnimationFrame(flushUpdates);
      }
    });

    return () => {
      unsubscribe();
      if (animationFrame !== null) cancelAnimationFrame(animationFrame);
      if (pendingDownloadedChapterIds.size > 0) {
        markChaptersDownloaded(pendingDownloadedChapterIds);
      }
    };
  }, [active, markChaptersDownloaded]);

  useEffect(() => {
    if (!active) return;
    const currentStatuses = listChapterDownloadStatuses();

    const downloadedChapterIds: number[] = [];
    for (const entry of updates) {
      const status = currentStatuses.get(entry.chapterId);
      if (status?.kind === "done" && !entry.isDownloaded) {
        downloadedChapterIds.push(entry.chapterId);
      }
    }
    markChaptersDownloaded(downloadedChapterIds);

    setDownloadStatuses((current) => {
      let changed = false;
      const next = new Map(current);
      for (const entry of updates) {
        const status = currentStatuses.get(entry.chapterId);
        if (status?.kind === "cancelled") {
          if (next.delete(entry.chapterId)) changed = true;
          continue;
        }
        if (status && next.get(entry.chapterId) !== status) {
          next.set(entry.chapterId, status);
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [active, markChaptersDownloaded, updates]);

  useEffect(() => {
    if (!active) return;
    const scrollTarget = getUpdatesScrollElement() ?? window;
    scrollTarget.addEventListener("scroll", loadMoreIfNeeded, {
      passive: true,
    });
    window.addEventListener("resize", loadMoreIfNeeded);
    return () => {
      scrollTarget.removeEventListener("scroll", loadMoreIfNeeded);
      window.removeEventListener("resize", loadMoreIfNeeded);
    };
  }, [active, loadMoreIfNeeded]);

  const openChapter = (chapterId: number) => {
    void navigate({ to: "/reader", search: { chapterId } });
  };
  const openNovel = (novelId: number) => {
    void navigate({ to: "/novel", search: { id: novelId } });
  };
  const downloadChapter = (entry: LibraryUpdateEntry) => {
    void enqueueChapterDownload({
      id: entry.chapterId,
      pluginId: entry.pluginId,
      chapterPath: entry.chapterPath,
      chapterName: entry.chapterName,
      chapterNumber: String(entry.position),
      contentType: entry.contentType,
      novelId: entry.novelId,
      novelName: entry.novelName,
      novelPath: entry.novelPath,
      priority: "user",
      title: t("tasks.task.downloadChapter", { name: entry.chapterName }),
    }).promise.catch(() => undefined);
  };

  const [expandedRuns, setExpandedRuns] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const sections = useMemo(() => groupUpdatesByDate(updates), [updates]);
  const toggleRun = (key: string) => {
    setExpandedRuns((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  };
  const renderChapterRow = (entry: LibraryUpdateEntry, nested = false) => (
    <UpdateRow
      key={entry.chapterId}
      downloadStatus={downloadStatuses.get(entry.chapterId)}
      entry={entry}
      nested={nested}
      onDownload={() => downloadChapter(entry)}
      onOpen={() => openChapter(entry.chapterId)}
      onOpenNovel={() => openNovel(entry.novelId)}
    />
  );
  const renderItem = (item: UpdateListItem) => {
    if (item.kind === "chapter") return renderChapterRow(item.entry);
    const expanded = expandedRuns.has(item.key);
    return (
      <div className="norea-updates-run" key={item.key}>
        <UpdateRunRow
          count={item.entries.length}
          earliest={item.earliest}
          expanded={expanded}
          onOpenNovel={() => openNovel(item.earliest.novelId)}
          onToggle={() => toggleRun(item.key)}
        />
        {expanded ? (
          <div
            aria-label={item.earliest.novelName}
            className="norea-updates-run-chapters"
            role="group"
          >
            {item.entries.map((entry) => renderChapterRow(entry, true))}
          </div>
        ) : null}
      </div>
    );
  };

  const failedSources = useMemo(
    () => groupFailuresBySource(lastCheckResult?.failures ?? []),
    [lastCheckResult],
  );
  const checkError =
    check.error && !isAbortError(check.error) ? check.error : null;
  const earlierUnreadLink = (
    <div className="norea-updates-load-more">
      <Button onClick={() => setView("backlog")} size="compact-sm" variant="subtle">
        {t("updates.backlog.open")}
      </Button>
    </div>
  );
  const progressValue =
    checkProgress && checkProgress.total > 0
      ? (checkProgress.current / checkProgress.total) * 100
      : 100;

  return (
    <div className="norea-updates-page">
      <PageHeader
        actions={
          <IconButton
            disabled={check.isPending}
            label={t("updates.checkLibrary")}
            onClick={() => check.mutate(undefined)}
            size="lg"
          >
            {check.isPending ? <Loader size="sm" /> : <RefreshIcon />}
          </IconButton>
        }
        below={
          <>
            {check.isPending ? (
              <div className="norea-updates-progress" role="status">
                <Progress
                  animated={!checkProgress?.total}
                  aria-hidden="true"
                  className="norea-updates-progress-bar"
                  size="xs"
                  striped={!checkProgress?.total}
                  value={progressValue}
                />
                <span className="norea-updates-progress-text">
                  {checkProgress && checkProgress.total > 0
                    ? t("updates.checkingProgress", {
                        current: checkProgress.current,
                        total: checkProgress.total,
                      })
                    : t("updates.checkingLibrarySources")}
                </span>
                <IconButton
                  label={t("updates.cancelCheck")}
                  onClick={() => cancelLibraryUpdateCheck()}
                >
                  <CloseIcon />
                </IconButton>
              </div>
            ) : null}
            {!check.isPending && lastCheckResult && lastCheckResult.deferredNovels > 0 ? (
              <p className="norea-updates-note" role="status">
                {t("updates.deferredBySourceLimit", { count: lastCheckResult.deferredNovels })}
              </p>
            ) : null}
          </>
        }
        onBack={view === "backlog" ? () => setView("new") : undefined}
        title={view === "backlog" ? t("updates.backlog.title") : t("updates.title")}
      >
        {view === "new" ? (
          <span className="norea-updates-status">
            {!check.isPending && lastCheckedAt.data
              ? t("updates.lastChecked", { time: formatRelativeTimeForLocale(locale, lastCheckedAt.data) })
              : null}
          </span>
        ) : null}
      </PageHeader>

      {check.isPending ? null : (
        <UpdateFailures
          active={active}
          onOpenNovel={openNovel}
          onRetry={(novelIds) => check.mutate(novelIds)}
          sources={failedSources}
        />
      )}

      <PageFrame className="norea-updates-frame" size="wide">
        {isInitialLoading ? (
          <UpdateRowsSkeleton label={t("updates.loadingRecent")} />
        ) : updatesQuery.error && !hasLoaded ? (
          <StateView
            action={{
              label: t("common.retry"),
              onClick: () => {
                void updatesQuery.refetch();
              },
            }}
            color="danger"
            details={{
              content: describeError(updatesQuery.error),
              label: t("common.details"),
            }}
            title={t("updates.loadFailed")}
          />
        ) : (
          <Stack gap="md">
            {checkError && !check.isPending ? (
              <StateView
                action={{
                  label: t("common.retry"),
                  onClick: () => check.mutate(undefined),
                }}
                color="danger"
                details={{
                  content: describeError(checkError),
                  label: t("common.details"),
                }}
                title={t("updates.checkFailed")}
              />
            ) : null}

            {updates.length > 0 ? (
              <div className="norea-updates-list">
                {sections.map((section) => (
                  <section
                    aria-labelledby={`norea-updates-day-${section.dayStart}`}
                    className="norea-updates-day"
                    key={section.dayStart}
                  >
                    <h2
                      className="norea-updates-day-title"
                      id={`norea-updates-day-${section.dayStart}`}
                    >
                      {formatUpdateDay(section.dayStart, locale, t)}
                    </h2>
                    {section.items.map(renderItem)}
                  </section>
                ))}
                {view === "new" && !hasMoreUpdates ? earlierUnreadLink : null}
                {hasMoreUpdates ? (
                  <div className="norea-updates-load-more">
                    <Button
                      disabled={isLoadingMore}
                      loading={isLoadingMore}
                      onClick={() => {
                        void updatesQuery.fetchNextPage();
                      }}
                      variant="default"
                    >
                      {t("common.loadMore")}
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : (
              <Stack gap="xs">
                <StateView
                  action={{
                    label: t("updates.check"),
                    onClick: () => check.mutate(undefined),
                  }}
                  icon={UpdatesIcon}
                  message={t(view === "new" ? "updates.newChapters.emptyMessage" : "updates.caughtUpCurrentMessage")}
                  title={t(view === "new" ? "updates.newChapters.empty" : "updates.caughtUp")}
                />
                {view === "new" ? earlierUnreadLink : null}
              </Stack>
            )}
          </Stack>
        )}
      </PageFrame>
    </div>
  );
}
