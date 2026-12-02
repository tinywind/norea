import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  Badge,
  Box,
  Collapse,
  Group,
  Loader,
  Skeleton,
  Text,
  VisuallyHidden,
} from "@mantine/core";
import { PageFrame, PageHeader, StateView } from "../components/AppFrame";
import { ChapterCleanupPanel } from "../components/ChapterCleanupPanel";
import { ConsoleCover } from "../components/ConsolePrimitives";
import { IconButton } from "../components/IconButton";
import { ListRow } from "../components/ui/ListRow";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  CleanupIcon,
  TrashIcon,
  DownloadedIcon,
  FilterIcon,
  PlayIcon,
  RefreshIcon,
  RepairIcon,
  SelectIcon,
  WarningIcon,
} from "../components/ui/icons";
import { OverflowMenu, type OverflowMenuItem } from "../components/ui/OverflowMenu";
import { SelectionAction, SelectionBar } from "../components/ui/SelectionBar";
import {
  listDownloadCacheChapters,
  listDownloadCacheNovels,
  type DownloadCacheChapter,
  type DownloadCacheNovel,
} from "../db/queries/download-cache";
import { scheduleDownloadCacheMediaBytesBackfill } from "../lib/download-cache-media";
import { enqueueChapterMediaRepair } from "../lib/tasks/chapter-download";
import { confirmContentDeletion } from "../store/content-deletion";
import { showErrorToast } from "../lib/runtime/error-toast";
import { pluginManager } from "../lib/plugins/manager";
import { useOverlayBackNavigation } from "../lib/android-back-navigation";
import { useLongPress } from "../lib/use-long-press";
import { useNovelCoverSource } from "../lib/use-novel-cover-source";
import { useFinishedChapterCleanupStore } from "../lib/finished-chapter-cleanup";
import { useDownloadGoalSettingsStore } from "../store/download-goals";
import { useReaderStore } from "../store/reader";
import {
  formatRelativeTimeForLocale,
  useTranslation,
  type AppLocale,
} from "../i18n";
import "../styles/downloads.css";

const DOWNLOAD_CACHE_QUERY_KEY = ["download-cache"] as const;

function invalidateDownloadCache(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: DOWNLOAD_CACHE_QUERY_KEY });
  void queryClient.invalidateQueries({ queryKey: ["chapter"] });
  void queryClient.invalidateQueries({ queryKey: ["novel"] });
}

function showDownloadCacheDeleteError(error: Error, title: string): void {
  showErrorToast(title, error, `downloads:delete:${title}`);
}

function formatBytes(bytes: number, locale: AppLocale): string {
  const units = ["B", "KB", "MB", "GB"];
  let value = Math.max(0, bytes);
  let unitIndex = 0;

  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }

  const maximumFractionDigits = unitIndex === 0 || value >= 10 ? 0 : 1;
  return `${new Intl.NumberFormat(locale, {
    maximumFractionDigits,
  }).format(value)} ${units[unitIndex]}`;
}

function getCacheTotals(novels: readonly DownloadCacheNovel[]) {
  return novels.reduce(
    (totals, novel) => ({
      chapters: totals.chapters + novel.chaptersDownloaded,
      novels: totals.novels + 1,
      repairNeeded: totals.repairNeeded + novel.mediaRepairNeededChapters,
      bytes: totals.bytes + novel.totalBytes,
    }),
    { bytes: 0, chapters: 0, novels: 0, repairNeeded: 0 },
  );
}

/**
 * The downloaded chapter Read opens: where the reader left off when that chapter is
 * stored, else the first unread one, else the first stored chapter.
 */
export function downloadedChapterToRead(
  chapters: readonly DownloadCacheChapter[],
  rememberedChapterId: number | undefined,
): DownloadCacheChapter | undefined {
  const ordered = [...chapters].sort((left, right) => left.position - right.position);
  return ordered.find((chapter) => chapter.id === rememberedChapterId)
    ?? ordered.find((chapter) => chapter.progress < 100)
    ?? ordered[0];
}

function DownloadCacheLoadingState() {
  return (
    <div className="norea-downloads-list norea-downloads-loading">
      {[0, 1, 2].map((item) => (
        <div className="norea-downloads-novel" key={item}>
          <div className="norea-downloads-novel-row">
            <Skeleton height={84} radius={3} width={56} />
            <Box className="norea-downloads-novel-main">
              <Skeleton height={14} radius={3} width="42%" />
              <Skeleton height={10} mt={10} radius={3} width="70%" />
              <Skeleton height={10} mt={8} radius={3} width="48%" />
            </Box>
          </div>
        </div>
      ))}
    </div>
  );
}

function DownloadCacheErrorState({
  error,
  onRetry,
}: {
  error: unknown;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  return (
    <StateView
      color="danger"
      title={t("downloads.loadFailed")}
      message={error instanceof Error ? error.message : String(error)}
      action={{ label: t("common.retry"), onClick: onRetry }}
    />
  );
}

function DownloadCacheChapterRow({
  chapter,
  deleting,
  onDelete,
  onRead,
  onRepair,
  repairing,
}: {
  chapter: DownloadCacheChapter;
  deleting: boolean;
  onDelete: () => void;
  onRead: () => void;
  onRepair: () => void;
  repairing: boolean;
}) {
  const { locale, t } = useTranslation();
  const size = formatBytes(chapter.totalBytes, locale);
  const readState = chapter.progress < 100
    ? t("downloads.unreadState")
    : t("downloads.readState");
  const chapterStatusText = [
    t("downloads.chapterMeta", {
      position: chapter.position,
      size,
    }),
    readState,
    t("downloads.progress", { progress: chapter.progress }),
  ].join(" / ");

  return (
    <div className="norea-downloads-chapter-row">
      <Box className="norea-downloads-chapter-main">
        <Text className="norea-downloads-chapter-title" title={chapter.name}>
          {chapter.name}
        </Text>
        <Text
          className="norea-downloads-chapter-status"
          component="div"
          title={chapterStatusText}
        >
          {chapterStatusText}
        </Text>
      </Box>
      <Group className="norea-downloads-row-actions" gap={6} wrap="nowrap">
        {chapter.mediaRepairNeeded ? (
          <Badge color="warn" variant="light">
            {t("downloads.mediaFallback")}
          </Badge>
        ) : null}
        <IconButton
          className="norea-downloads-icon-button"
          disabled={deleting}
          label={t("downloads.readChapter", { name: chapter.name })}
          onClick={onRead}
          size="lg"
          title={t("downloads.readChapter", { name: chapter.name })}
        >
          <PlayIcon />
        </IconButton>
        {chapter.mediaRepairNeeded ? (
          <IconButton
            className="norea-downloads-icon-button"
            disabled={repairing || deleting}
            label={t("downloads.repairChapterMedia", { name: chapter.name })}
            onClick={onRepair}
            size="lg"
            title={t("downloads.repairChapterMedia", { name: chapter.name })}
          >
            {repairing ? <Loader size={14} /> : <RepairIcon />}
          </IconButton>
        ) : null}
        <IconButton
          className="norea-downloads-icon-button"
          disabled={deleting}
          label={t("downloads.deleteChapter", { name: chapter.name })}
          onClick={onDelete}
          size="lg"
          title={t("downloads.deleteChapter", { name: chapter.name })}
          tone="danger"
        >
          {deleting ? <Loader size={14} /> : <TrashIcon />}
        </IconButton>
      </Group>
    </div>
  );
}

function DownloadCacheChapters({
  novel,
  novelDeleting,
  onReadChapter,
}: {
  novel: DownloadCacheNovel;
  novelDeleting: boolean;
  onReadChapter: (chapterId: number) => void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const chapters = useQuery({
    meta: { errorPresentation: "inline" },
    queryKey: [...DOWNLOAD_CACHE_QUERY_KEY, "chapters", novel.novelId] as const,
    queryFn: () => listDownloadCacheChapters(novel.novelId),
  });
  const deleteChapter = useMutation({
    mutationFn: (chapter: DownloadCacheChapter) =>
      confirmContentDeletion({
        kind: "downloads", scope: "chapter",
        ids: [chapter.id],
        title: t("tasks.task.deleteDownloadCacheChapter", {
          name: chapter.name,
        }),
      }),
    onSettled: () => invalidateDownloadCache(queryClient),
    onError: (error) =>
      showDownloadCacheDeleteError(error, t("tasks.task.deleteDownloadCache")),
  });
  const repairChapter = useMutation({
    mutationFn: async (chapter: DownloadCacheChapter) => {
      await enqueueChapterMediaRepair({
        id: chapter.id,
        novelId: novel.novelId,
        novelName: novel.novelName,
        pluginId: novel.pluginId,
        ...(novel.pluginName ? { pluginName: novel.pluginName } : {}),
        priority: "user",
        title: t("tasks.task.repairChapterMedia", { name: chapter.name }),
      }).promise;
    },
    onSuccess: () => invalidateDownloadCache(queryClient),
  });

  if (chapters.isLoading) {
    return (
      <div className="norea-downloads-chapter-list">
        <Text className="norea-downloads-note">{t("downloads.chaptersLoading")}</Text>
      </div>
    );
  }

  if (chapters.error) {
    return (
      <div className="norea-downloads-chapter-list">
        <Text c="danger" size="sm">
          {chapters.error instanceof Error
            ? chapters.error.message
            : String(chapters.error)}
        </Text>
      </div>
    );
  }

  const rows = chapters.data ?? [];
  if (rows.length === 0) {
    return (
      <div className="norea-downloads-chapter-list">
        <Text className="norea-downloads-note">{t("downloads.chaptersEmpty")}</Text>
      </div>
    );
  }

  return (
    <div className="norea-downloads-chapter-list">
      {rows.map((chapter) => (
        <DownloadCacheChapterRow
          key={chapter.id}
          chapter={chapter}
          deleting={
            novelDeleting ||
            (deleteChapter.isPending && deleteChapter.variables?.id === chapter.id)
          }
          repairing={
            repairChapter.isPending &&
            repairChapter.variables?.id === chapter.id
          }
          onDelete={() => {
            deleteChapter.mutate(chapter);
          }}
          onRead={() => onReadChapter(chapter.id)}
          onRepair={() => repairChapter.mutate(chapter)}
        />
      ))}
    </div>
  );
}

export function DownloadCacheNovelCard({
  allDeleting,
  novel,
  onOpenNovel,
  onReadChapter,
  onToggleSelected,
  selected,
  selectionMode,
}: {
  allDeleting: boolean;
  novel: DownloadCacheNovel;
  onOpenNovel: () => void;
  onReadChapter: (chapterId: number) => void;
  onToggleSelected: () => void;
  selected: boolean;
  selectionMode: boolean;
}) {
  const { locale, t } = useTranslation();
  const queryClient = useQueryClient();
  const [expanded, setExpanded] = useState(false);
  const [readError, setReadError] = useState<string | null>(null);
  const plugin = novel.inLibrary
    ? null
    : pluginManager.getPlugin(novel.pluginId);
  const coverSource = useNovelCoverSource(
    {
      cover: novel.novelCover,
      id: novel.novelId,
      isLocal: false,
      name: novel.novelName,
      path: novel.novelPath,
      pluginId: novel.pluginId,
      sourceNovelId: novel.sourceNovelId,
    },
    {
      allowSourceFallback: Boolean(plugin),
      plugin,
    },
  );
  const deleteNovel = useMutation({
    mutationFn: (novelId: number) =>
      confirmContentDeletion({
        kind: "downloads", scope: "novel",
        ids: [novelId],
        title: t("tasks.task.deleteDownloadCacheNovel", {
          name: novel.novelName,
        }),
      }),
    onSettled: () => invalidateDownloadCache(queryClient),
    onError: (error) =>
      showDownloadCacheDeleteError(error, t("tasks.task.deleteDownloadCache")),
  });
  const readNovel = useMutation({
    mutationFn: async () => {
      const chapters = await queryClient.fetchQuery({
        queryKey: [...DOWNLOAD_CACHE_QUERY_KEY, "chapters", novel.novelId] as const,
        queryFn: () => listDownloadCacheChapters(novel.novelId),
      });
      const remembered = useReaderStore.getState().lastReadChapterByNovel[novel.novelId];
      return downloadedChapterToRead(chapters, remembered);
    },
    onMutate: () => setReadError(null),
    onSuccess: (chapter) => {
      if (chapter) onReadChapter(chapter.id);
      else setReadError(t("downloads.chaptersEmpty"));
    },
    onError: (error) => setReadError(error instanceof Error ? error.message : String(error)),
  });
  const size = formatBytes(novel.totalBytes, locale);
  const updatedLabel = t("downloads.lastUpdated", {
    time: formatRelativeTimeForLocale(
      locale,
      novel.lastDownloadedAt,
      "compact",
    ),
  });
  const sourceName = novel.pluginName ?? novel.pluginId;
  const cached = novel.chaptersDownloaded.toLocaleString(locale);
  const total = novel.totalChapters.toLocaleString(locale);
  const chapterCount = t("downloads.chapterCount", { cached, total });
  const countText = [chapterCount, size].join(" · ");
  const readCount = t("downloads.unreadRead", {
    read: novel.readDownloaded.toLocaleString(locale),
    unread: novel.unreadDownloaded.toLocaleString(locale),
  });
  const sourceAndTime = [updatedLabel, sourceName].join(" / ");
  const detailText = [readCount, sourceAndTime].join(" / ");
  const novelDeleting = allDeleting || deleteNovel.isPending;
  const longPress = useLongPress(novelDeleting ? undefined : onToggleSelected, 500);
  const toggleLabel = expanded ? t("downloads.collapse") : t("downloads.expand");
  const menuItems: OverflowMenuItem[] = [
    {
      icon: TrashIcon,
      label: t("downloads.deleteNovel", { name: novel.novelName }),
      danger: true,
      disabled: novelDeleting,
      onClick: () => deleteNovel.mutate(novel.novelId),
    },
  ];

  const rowContent = (
    <>
      <ConsoleCover
        alt={novel.novelName}
        height={84}
        src={coverSource}
        width={56}
      />
      <span className="norea-downloads-novel-main">
        {selectionMode ? (
          <Text
            className="norea-downloads-novel-title"
            component="span"
            title={novel.novelName}
          >
            {novel.novelName}
          </Text>
        ) : (
          <Text
            className="norea-downloads-novel-title"
            component="h2"
            title={novel.novelName}
          >
            <button
              {...longPress.handlers}
              aria-label={t("downloads.openNovelNamed", { name: novel.novelName })}
              className="norea-downloads-novel-open norea-state-layer"
              data-pressing={longPress.pressing ? "true" : undefined}
              disabled={novelDeleting}
              onClick={(event) => {
                if (longPress.consumeFired()) {
                  event.preventDefault();
                  return;
                }
                onOpenNovel();
              }}
              onContextMenu={(event) => {
                event.preventDefault();
              }}
              title={t("downloads.openNovel")}
              type="button"
            >
              {novel.novelName}
            </button>
          </Text>
        )}
        <Text className="norea-downloads-novel-count" component="span" title={countText}>
          {countText}
        </Text>
        <Text
          className="norea-downloads-novel-status"
          component="span"
          title={detailText}
        >
          <span className="norea-downloads-inline-read-count">{readCount} / </span>
          {sourceAndTime}
        </Text>
        {/* Being in the library is the norm, so only the exceptions get a badge. */}
        {!novel.inLibrary || novel.mediaRepairNeededChapters > 0 ? (
          <span className="norea-downloads-novel-badge-line">
            {novel.inLibrary ? null : (
              <Badge
                className="norea-downloads-library-badge"
                component="span"
                title={t("downloads.outsideLibrary")}
                variant="default"
              >
                {t("downloads.outsideLibrary")}
              </Badge>
            )}
            {novel.mediaRepairNeededChapters > 0 ? (
              <Badge
                className="norea-downloads-library-badge"
                color="warn"
                component="span"
                title={t("downloads.mediaFallbackCount", { count: novel.mediaRepairNeededChapters })}
                variant="light"
              >
                {t("downloads.mediaFallbackCount", { count: novel.mediaRepairNeededChapters })}
              </Badge>
            ) : null}
          </span>
        ) : null}
        {readError ? <Text c="danger" component="span" size="sm">{readError}</Text> : null}
      </span>
      <span className="norea-downloads-count-column">
        <VisuallyHidden>{chapterCount}</VisuallyHidden>
        <span aria-hidden="true" title={chapterCount}>{cached} / {total}</span>
        <small>{readCount}</small>
      </span>
      <span className="norea-downloads-size-column">{size}</span>
    </>
  );

  return (
    <article
      className="norea-downloads-novel"
      data-selected={selected ? "true" : undefined}
    >
      {selectionMode ? (
        <button
          aria-label={t("downloads.selectNovel", { name: novel.novelName })}
          aria-pressed={selected}
          className="norea-downloads-novel-row norea-state-layer"
          data-selecting="true"
          onClick={onToggleSelected}
          type="button"
        >
          <span
            aria-hidden="true"
            className="norea-downloads-select"
            data-checked={selected ? "true" : undefined}
          >
            {selected ? <CheckIcon size="1rem" /> : null}
          </span>
          {rowContent}
        </button>
      ) : (
        <div className="norea-downloads-novel-row">
          {rowContent}
          <Group
            className="norea-downloads-row-actions"
            gap={6}
            wrap="nowrap"
          >
            <IconButton
              className="norea-downloads-icon-button"
              disabled={novelDeleting || readNovel.isPending}
              label={t("downloads.readNovel", { name: novel.novelName })}
              onClick={() => readNovel.mutate()}
              size="lg"
              title={t("downloads.readNovel", { name: novel.novelName })}
            >
              {readNovel.isPending ? <Loader size={14} /> : <PlayIcon />}
            </IconButton>
            <IconButton
              aria-expanded={expanded}
              className="norea-downloads-icon-button norea-downloads-disclosure"
              disabled={novelDeleting}
              label={toggleLabel}
              onClick={() => setExpanded((current) => !current)}
              size="lg"
              title={toggleLabel}
            >
              <ChevronDownIcon />
            </IconButton>
            {novelDeleting ? <Loader size={14} /> : (
              <OverflowMenu items={menuItems} label={t("vpnDownload.workOptions", { title: novel.novelName })} />
            )}
          </Group>
        </div>
      )}
      <Collapse expanded={expanded && !selectionMode} keepMounted={false}>
        <DownloadCacheChapters
          novel={novel}
          novelDeleting={novelDeleting}
          onReadChapter={onReadChapter}
        />
      </Collapse>
    </article>
  );
}

/** Where automatic removal of finished chapters stands, and the way to its setting. */
function FinishedChapterCleanupRow({ onOpenSetting }: { onOpenSetting: () => void }) {
  const { locale, t } = useTranslation();
  const queryClient = useQueryClient();
  const keep = useDownloadGoalSettingsStore((state) => state.finishedChapterKeep);
  const lastRemoval = useFinishedChapterCleanupStore((state) => state.lastRemoval);
  const removedAt = lastRemoval?.at;

  useEffect(() => {
    if (removedAt !== undefined) invalidateDownloadCache(queryClient);
  }, [queryClient, removedAt]);

  return (
    <ListRow
      className="norea-downloads-auto-cleanup"
      onClick={onOpenSetting}
      subtitle={lastRemoval ? t("finishedCleanup.lastRemoval", {
        count: lastRemoval.deleted,
        size: formatBytes(lastRemoval.bytesFreed, locale),
        time: formatRelativeTimeForLocale(locale, lastRemoval.at),
      }) : undefined}
      title={t("finishedCleanup.storageRow", {
        state: keep === "off"
          ? t("settings.downloads.finishedCleanup.off")
          : keep === 0
            ? t("settings.downloads.finishedCleanup.keepZero")
            : t("settings.downloads.finishedCleanup.keep", { count: keep }),
      })}
      trailing={<ChevronRightIcon size="1.125rem" />}
    />
  );
}

interface DownloadsStorageViewProps {
  active?: boolean;
  /** Leaves Downloads; the page header's back button. */
  onBack?: () => void;
  /** The shared Queue and Storage navigation in the page header. */
  viewTabs?: ReactNode;
}

export function DownloadsStorageView({
  active = true,
  onBack,
  viewTabs,
}: DownloadsStorageViewProps = {}) {
  const { locale, t } = useTranslation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const scheduledBackfillRef = useRef(false);
  const query = useQuery({
    meta: { errorPresentation: "inline" },
    queryKey: DOWNLOAD_CACHE_QUERY_KEY,
    queryFn: listDownloadCacheNovels,
  });

  useEffect(() => {
    if (!active || !query.data?.length || scheduledBackfillRef.current) return;
    scheduledBackfillRef.current = true;
    scheduleDownloadCacheMediaBytesBackfill(undefined, {
      onComplete: (result) => {
        if (result.processedChapters === 0) return;
        void queryClient.invalidateQueries({
          queryKey: DOWNLOAD_CACHE_QUERY_KEY,
        });
      },
      onSettled: () => {
        scheduledBackfillRef.current = false;
      },
    });
  }, [active, query.data, queryClient]);
  const [mediaFallbackOnly, setMediaFallbackOnly] = useState(false);
  const [cleanupOpened, setCleanupOpened] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<number>>(() => new Set());
  const selectionMode = selecting || selectedIds.size > 0;
  const deleteAll = useMutation({
    mutationFn: () =>
      confirmContentDeletion({
        kind: "downloads", scope: "all",
        title: t("tasks.task.deleteDownloadCache"),
      }),
    onSettled: () => invalidateDownloadCache(queryClient),
    onError: (error) =>
      showDownloadCacheDeleteError(error, t("tasks.task.deleteDownloadCache")),
  });
  const rows = query.data ?? [];
  const visibleRows = mediaFallbackOnly
    ? rows.filter((novel) => novel.mediaRepairNeededChapters > 0)
    : rows;
  const totals = useMemo(() => getCacheTotals(rows), [rows]);
  const totalSize = formatBytes(totals.bytes, locale);
  const selectedRows = visibleRows.filter((novel) => selectedIds.has(novel.novelId));
  const exitSelection = () => {
    setSelecting(false);
    setSelectedIds(new Set());
  };
  useOverlayBackNavigation(active && selectionMode, exitSelection);
  const deleteSelected = useMutation({
    mutationFn: (novels: readonly DownloadCacheNovel[]) => {
      const selectedTotals = getCacheTotals(novels);
      return confirmContentDeletion({
        kind: "downloads", scope: "novel",
        ids: novels.map((novel) => novel.novelId),
        title: t("downloads.deleteSelectedTitle", {
          chapters: selectedTotals.chapters,
          count: selectedTotals.novels,
          size: formatBytes(selectedTotals.bytes, locale),
        }),
      });
    },
    onSuccess: (changed) => { if (changed) exitSelection(); },
    onSettled: () => invalidateDownloadCache(queryClient),
    onError: (error) =>
      showDownloadCacheDeleteError(error, t("tasks.task.deleteDownloadCache")),
  });

  useEffect(() => {
    if (!active && selectionMode) exitSelection();
  }, [active, selectionMode]);

  const toggleSelected = (novelId: number) => {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(novelId)) next.delete(novelId);
      else next.add(novelId);
      return next;
    });
  };
  const readChapter = (chapterId: number) => {
    void navigate({ to: "/reader", search: { chapterId } });
  };
  const headerItems: OverflowMenuItem[] = [
    { icon: TrashIcon, label: t("downloads.deleteAll"), danger: true,
      disabled: rows.length === 0 || deleteAll.isPending, onClick: () => deleteAll.mutate() },
  ];

  // Both header states keep this row, so selecting never moves the list.
  const subrow = rows.length > 0 || mediaFallbackOnly ? (
    <div className="norea-downloads-subrow">
      <span className="norea-app-bar-meta norea-downloads-summary">
        {[
          t("downloads.summary.novels", { count: totals.novels.toLocaleString(locale) }),
          t("downloads.summary.chapters", { count: totals.chapters.toLocaleString(locale) }),
          t("downloads.summary.size", { size: totalSize }),
        ].join(" · ")}
      </span>
      {totals.repairNeeded > 0 || mediaFallbackOnly ? (
        <button
          aria-pressed={mediaFallbackOnly}
          className="norea-downloads-warning norea-state-layer"
          onClick={() => setMediaFallbackOnly((current) => !current)}
          type="button"
        >
          <WarningIcon />
          {t("downloads.mediaFallback")}
          {mediaFallbackOnly ? <CloseIcon /> : null}
        </button>
      ) : null}
    </div>
  ) : undefined;

  return (
    <PageFrame
      className="norea-downloads-page norea-downloads-hub"
      header={active && selectionMode ? (
        <SelectionBar
          actions={
            <SelectionAction
              disabled={selectedRows.length === 0 || deleteSelected.isPending}
              icon={TrashIcon}
              label={t("downloads.deleteSelected")}
              onClick={() => deleteSelected.mutate(selectedRows)}
            />
          }
          allSelected={visibleRows.length > 0 && selectedRows.length === visibleRows.length}
          below={subrow}
          label={t("library.selectedCount", { count: selectedRows.length })}
          onDeselectAll={() => setSelectedIds(new Set())}
          onExit={exitSelection}
          onSelectAll={() => setSelectedIds(new Set(visibleRows.map((novel) => novel.novelId)))}
          selectAllDisabled={visibleRows.length === 0}
          selectAllPending={false}
        />
      ) : (
        <PageHeader
          actions={
            <>
              <IconButton
                disabled={visibleRows.length === 0}
                label={t("library.selection.start")}
                onClick={() => setSelecting(true)}
                size="lg"
              >
                <SelectIcon />
              </IconButton>
              <IconButton
                disabled={query.isFetching}
                label={t("downloads.refresh")}
                loading={query.isFetching}
                onClick={() => { void query.refetch(); }}
                size="lg"
              >
                <RefreshIcon />
              </IconButton>
              <IconButton
                disabled={rows.length === 0}
                label={t("chapterCleanup.title")}
                onClick={() => setCleanupOpened(true)}
                size="lg"
              >
                <CleanupIcon />
              </IconButton>
              <OverflowMenu items={headerItems} label={t("common.more")} />
            </>
          }
          below={subrow}
          onBack={onBack}
          title={t("downloads.title")}
        >
          {viewTabs}
        </PageHeader>
      )}
      size="wide"
    >
      {active && selectionMode ? null : (
        <Text className="norea-downloads-description">{t("downloads.description")}</Text>
      )}
      <ChapterCleanupPanel opened={active && cleanupOpened} onClose={() => setCleanupOpened(false)} />
      {rows.length > 0 ? (
        <FinishedChapterCleanupRow
          onOpenSetting={() => { void navigate({ to: "/settings", search: { section: "downloads" } }); }}
        />
      ) : null}

      <div className="norea-downloads-body">
        {query.isLoading ? (
          <DownloadCacheLoadingState />
        ) : query.error ? (
          <DownloadCacheErrorState
            error={query.error}
            onRetry={() => {
              void query.refetch();
            }}
          />
        ) : rows.length === 0 ? (
          <StateView
            icon={DownloadedIcon}
            title={t("downloads.empty.title")}
            message={t("downloads.empty.message")}
          />
        ) : visibleRows.length === 0 ? (
          <StateView
            icon={FilterIcon}
            title={t("downloads.emptyFiltered.title")}
            message={t("downloads.emptyFiltered.message")}
          />
        ) : (
          <div className="norea-downloads-list" data-selecting={selectionMode ? "true" : undefined}>
            <div className="norea-downloads-column-headings">
              <span>{t("librarySettings.sortField.name")}</span>
              <span>{t("novel.downloaded")}</span>
              <span>{t("downloads.storageSize")}</span>
            </div>
            {visibleRows.map((novel) => (
              <DownloadCacheNovelCard
                key={novel.novelId}
                allDeleting={deleteAll.isPending}
                novel={novel}
                onOpenNovel={() => {
                  void navigate({
                    to: "/novel",
                    search: { id: novel.novelId },
                  });
                }}
                onReadChapter={readChapter}
                onToggleSelected={() => toggleSelected(novel.novelId)}
                selected={selectedIds.has(novel.novelId)}
                selectionMode={selectionMode}
              />
            ))}
          </div>
        )}
      </div>
    </PageFrame>
  );
}
