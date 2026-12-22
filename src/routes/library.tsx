import { Button } from "@mantine/core";
import { useDebouncedValue, useMediaQuery } from "@mantine/hooks";
import { notifications } from "@mantine/notifications";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PageFrame, StateView } from "../components/AppFrame";
import {
  applyCategoryOrder,
  CategoryList,
  CategoryManager,
  CategoryTabs,
  getLibraryCategoryEntries,
} from "../components/library/LibraryCategories";
import {
  LibraryCategorySheet,
  LibraryDownloadSheet,
} from "../components/library/LibrarySelectionSheets";
import { LibraryAppBar } from "../components/library/LibraryAppBar";
import {
  LibraryCategoryDialogs,
  type LibraryCategoryDialogsHandle,
} from "../components/library/LibraryCategoryDialogs";
import {
  getLibrarySourceLabel,
  LibraryViewOptions,
  type LibraryViewOptionsTab,
} from "../components/library/LibraryViewOptions";
import { LibraryQuickFilters } from "../components/library/LibraryQuickFilters";
import {
  LibraryLocalImport,
  type LibraryLocalImportHandle,
} from "../components/library/LibraryLocalImport";
import {
  ContinueReadingShelf,
  isContinueReadingShelfVisible,
} from "../components/library/ContinueReadingShelf";
import { LibrarySearchSources } from "../components/library/LibrarySearchSources";
import { useLibraryQuery } from "../components/library/use-library-query";
import { useLibraryEntry } from "../components/library/use-library-entry";
import { StorageRecoveryBanner } from "../components/runtime/StorageRecovery";
import { useLibrarySelection } from "../components/library/use-library-selection";
import { LibraryGrid, LibraryGridSkeleton } from "../components/library/LibraryGrid";
import { useDownloadGoalOfflineStates } from "../components/library/use-download-goal-offline-states";
import {
  reorderCategories,
  UNCATEGORIZED_CATEGORY_ID,
  type LibraryCategory,
} from "../db/queries/category";
import { countLibraryStoredChapters, type LibraryNovelRefreshFilter } from "../db/queries/novel";
import {
  CategoryIcon,
  TrashIcon,
  MarkReadIcon,
  MarkUnreadIcon,
  DownloadIcon,
  ImportIcon,
  RefreshAllIcon,
  RemoveFromLibraryIcon,
  SettingsIcon,
} from "../components/ui/icons";
import type { OverflowMenuItem } from "../components/ui/OverflowMenu";
import { SelectionAction, SelectionBar } from "../components/ui/SelectionBar";
import { useTranslation } from "../i18n";
import { describeError } from "../lib/errors";
import { showErrorToast } from "../lib/runtime/error-toast";
import { checkForNewChapters } from "../lib/updates/check-library-updates";
import { useLibraryStore } from "../store/library";
import "../styles/library.css";

const SEARCH_DEBOUNCE_MS = 200;
interface LibraryPageProps {
  active?: boolean;
}

export function LibraryPage({ active = true }: LibraryPageProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const localImportRef = useRef<LibraryLocalImportHandle>(null);
  const categoryDialogsRef = useRef<LibraryCategoryDialogsHandle>(null);
  const openLocalImportInput = useCallback(
    () => localImportRef.current?.openFilePicker(),
    [],
  );
  const openCreateCategory = useCallback(
    () => categoryDialogsRef.current?.createCategory(),
    [],
  );
  const openRenameCategory = useCallback(
    (category: LibraryCategory) =>
      categoryDialogsRef.current?.renameCategory(category),
    [],
  );
  const setCategoryDeleteTarget = useCallback(
    (category: LibraryCategory) =>
      categoryDialogsRef.current?.deleteCategory(category),
    [],
  );

  const search = useLibraryStore((s) => s.search);
  const setSearch = useLibraryStore((s) => s.setSearch);
  const selectedCategoryId = useLibraryStore((s) => s.selectedCategoryId);
  const setSelectedCategoryId = useLibraryStore((s) => s.setSelectedCategoryId);
  const defaultCategoryId = useLibraryStore((s) => s.defaultCategoryId);
  const setDefaultCategoryId = useLibraryStore((s) => s.setDefaultCategoryId);
  const sortOrder = useLibraryStore((s) => s.sortOrder);
  const displayMode = useLibraryStore((s) => s.displayMode);
  const novelsPerRow = useLibraryStore((s) => s.novelsPerRow);
  const showDownloadBadges = useLibraryStore((s) => s.showDownloadBadges);
  const showUnreadBadges = useLibraryStore((s) => s.showUnreadBadges);
  const showNumberBadges = useLibraryStore((s) => s.showNumberBadges);
  const showContinueReading = useLibraryStore((s) => s.showContinueReading);
  const downloadedOnlyMode = useLibraryStore((s) => s.downloadedOnlyMode);
  const unreadOnlyMode = useLibraryStore((s) => s.unreadOnlyMode);
  const localOnlyMode = useLibraryStore((s) => s.localOnlyMode);
  const completedOnlyMode = useLibraryStore((s) => s.completedOnlyMode);
  const repairNeededOnlyMode = useLibraryStore((s) => s.repairNeededOnlyMode);
  const selectedStatuses = useLibraryStore((s) => s.selectedStatuses);
  const selectedTags = useLibraryStore((s) => s.selectedTags);
  const tagMatchMode = useLibraryStore((s) => s.tagMatchMode);
  const clearFilters = useLibraryStore((s) => s.clearFilters);
  const wide = useMediaQuery("(min-width: 768px)", undefined, {
    getInitialValueInEffect: false,
  });
  const desktop = useMediaQuery("(min-width: 992px)", undefined, {
    getInitialValueInEffect: false,
  });
  const [debouncedSearch] = useDebouncedValue(search, SEARCH_DEBOUNCE_MS);
  const selectedSourceId = useLibraryStore((s) => s.selectedSourceId);
  const setSelectedSourceId = useLibraryStore((s) => s.setSelectedSourceId);
  const libraryFilter = useMemo<LibraryNovelRefreshFilter>(
    () => ({
      search: debouncedSearch,
      categoryId: selectedCategoryId,
      downloadedOnly: downloadedOnlyMode,
      sourceId: selectedSourceId,
      unreadOnly: unreadOnlyMode,
      localOnly: localOnlyMode,
      completedOnly: completedOnlyMode,
      repairNeededOnly: repairNeededOnlyMode,
      statuses: selectedStatuses,
      tags: selectedTags,
      tagMatchMode,
    }),
    [
      debouncedSearch,
      downloadedOnlyMode,
      selectedCategoryId,
      selectedSourceId,
      unreadOnlyMode,
      localOnlyMode,
      completedOnlyMode,
      repairNeededOnlyMode,
      selectedStatuses,
      selectedTags,
      tagMatchMode,
    ],
  );
  const {
    novels,
    summary,
    tagSummary,
    sourceFilters,
    statusFilters,
    tagFilters,
    categories,
    categoryCounts,
    rows,
    libraryBodyRef,
  } = useLibraryQuery(active, libraryFilter, sortOrder);
  const {
    selectedIds,
    selectionMode,
    toggleSelected,
    clearSelection,
    enterSelection,
    exitSelection,
    selectAllMutation,
    assignCategoryMutation,
    downloadOnceMutation,
    deleteSelectedDownloadsMutation,
    removeSelectedFromLibraryMutation,
    setNovelsReadStateMutation,
    refreshAllMetadataMutation,
  } = useLibrarySelection(libraryFilter, sortOrder, active);
  const [categoryManagerOpen, setCategoryManagerOpen] = useState(false);
  const offlineStates = useDownloadGoalOfflineStates(active && showDownloadBadges);
  const [categorySheetOpen, setCategorySheetOpen] = useState(false);
  const [downloadSheetOpen, setDownloadSheetOpen] = useState(false);
  const [viewOptionsOpen, setViewOptionsOpen] = useState(false);
  const [viewOptionsTab, setViewOptionsTab] =
    useState<LibraryViewOptionsTab>("filter");
  const openViewOptions = useCallback((tab: LibraryViewOptionsTab) => {
    setViewOptionsTab(tab);
    setViewOptionsOpen(true);
  }, []);

  useLibraryEntry(active);

  useEffect(() => {
    if (!active || !categories.isSuccess) return;
    const exists = (id: number | null) =>
      id === null ||
      id === UNCATEGORIZED_CATEGORY_ID ||
      categories.data.some((category) => category.id === id);
    if (!exists(defaultCategoryId)) setDefaultCategoryId(null);
    if (!exists(selectedCategoryId)) setSelectedCategoryId(null);
  }, [
    active,
    categories.data,
    categories.isSuccess,
    defaultCategoryId,
    selectedCategoryId,
    setDefaultCategoryId,
    setSelectedCategoryId,
  ]);

  useEffect(() => {
    if (
      selectedSourceId === null ||
      sourceFilters.isLoading ||
      !sourceFilters.data
    ) {
      return;
    }
    if (
      !sourceFilters.data.some((source) => source.pluginId === selectedSourceId)
    ) {
      setSelectedSourceId(null);
    }
  }, [selectedSourceId, setSelectedSourceId, sourceFilters.data, sourceFilters.isLoading]);

  const metadataRefreshMutation = useMutation({
    mutationFn: () =>
      checkForNewChapters({
        aggregateTaskTitle: t("tasks.task.checkLibraryUpdates"),
        filter: libraryFilter,
        limit: 1,
        taskTitle: (novel) => t("tasks.task.checkUpdates", { name: novel.name }),
      }),
    onSuccess: (result) => {
      void queryClient.invalidateQueries({ queryKey: ["category"] });
      void queryClient.invalidateQueries({ queryKey: ["novel"] });
      notifications.show({
        color: result.failures.length > 0 ? "warn" : "ok",
        message: t(result.failures.length > 0 ? "library.checkResult.failed" : "library.checkResult", {
          checked: result.checkedNovels,
          failed: result.failures.length,
          found: result.newChapters,
        }),
      });
    },
    onError: (error) => {
      showErrorToast(t("library.checkFailed"), error);
    },
  });

  const handleActivate = useCallback(
    (id: number) => {
      if (selectionMode) {
        toggleSelected(id);
        return;
      }
      void navigate({ to: "/novel", search: { id } });
    },
    [selectionMode, toggleSelected, navigate],
  );

  const handleLongPress = useCallback(
    (id: number) => {
      toggleSelected(id);
    },
    [toggleSelected],
  );

  const trimmedSearch = debouncedSearch.trim();
  const filterActive =
    trimmedSearch !== "" ||
    selectedSourceId !== null ||
    downloadedOnlyMode ||
    unreadOnlyMode ||
    localOnlyMode ||
    completedOnlyMode ||
    repairNeededOnlyMode ||
    selectedStatuses.length > 0 ||
    selectedTags.length > 0;

  const showContinueShelf = isContinueReadingShelfVisible({
    enabled: showContinueReading,
    filterActive,
    search,
    selectedCategoryId,
    selectionMode,
  });
  const openChapter = useCallback(
    (chapterId: number, options?: { fromStart?: boolean }) => {
      void navigate({
        to: "/reader",
        search: options?.fromStart
          ? { chapterId, fromStart: true }
          : { chapterId },
      });
    },
    [navigate],
  );

  const libraryError = novels.error;
  const isInitialLibraryLoading = novels.isLoading;
  const selectedNovelIds = Array.from(selectedIds);
  const selectedDownloads = useQuery({
    enabled: active && selectedIds.size > 0,
    queryKey: [
      "novel", "library", "summary", "selected-stored-chapters",
      [...selectedNovelIds].sort((left, right) => left - right),
    ] as const,
    queryFn: () => countLibraryStoredChapters(selectedNovelIds, "committed"),
  });
  const selectedDownloadedChapterCount = selectedIds.size === 0 ? 0 : selectedDownloads.data;
  const manualCategories = categories.data ?? [];
  const sourceRows = sourceFilters.data ?? [];
  const activeFilterCount =
    Number(unreadOnlyMode) +
    Number(downloadedOnlyMode) +
    Number(localOnlyMode) +
    Number(completedOnlyMode) +
    Number(repairNeededOnlyMode) +
    (selectedSourceId !== null ? 1 : 0) +
    selectedStatuses.length +
    selectedTags.length;
  const activeSourceLabel = useMemo(() => {
    if (selectedSourceId === null) return null;
    const match = sourceRows.find((source) => source.pluginId === selectedSourceId);
    return getLibrarySourceLabel(
      match ?? { pluginId: selectedSourceId, pluginName: null },
      t,
    );
  }, [selectedSourceId, sourceRows, t]);
  const categoryEntries = getLibraryCategoryEntries(
    manualCategories,
    {
      all: categoryCounts.data?.total ?? 0,
      uncategorized: categoryCounts.data?.uncategorized ?? 0,
    },
    t,
  );
  const reorderCategoriesMutation = useMutation({
    meta: { errorPresentation: "toast" },
    mutationFn: (orderedIds: number[]) => reorderCategories(orderedIds),
    onMutate: (orderedIds) => {
      void queryClient.cancelQueries({ queryKey: ["category", "list"] });
      const previous = queryClient.getQueryData<LibraryCategory[]>([
        "category",
        "list",
      ]);
      if (previous) {
        queryClient.setQueryData<LibraryCategory[]>(
          ["category", "list"],
          applyCategoryOrder(previous, orderedIds),
        );
      }
      return { previous };
    },
    onError: (_error, _orderedIds, context) => {
      if (context?.previous) {
        queryClient.setQueryData(["category", "list"], context.previous);
      }
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ["category"] });
      void queryClient.invalidateQueries({ queryKey: ["novel", "library"] });
    },
  });
  const handleReorderCategories = useCallback(
    (orderedIds: number[]) => {
      reorderCategoriesMutation.mutate(orderedIds);
    },
    [reorderCategoriesMutation],
  );
  const categoryListState = useMemo(
    () => ({
      activeId: selectedCategoryId,
      entries: categoryEntries,
      error: categories.error,
      loading: categories.isLoading,
    }),
    [categories.error, categories.isLoading, categoryEntries, selectedCategoryId],
  );
  const categoryActions = useMemo(
    () => ({
      onCreate: openCreateCategory,
      onDelete: setCategoryDeleteTarget,
      onRename: openRenameCategory,
      onReorder: handleReorderCategories,
      reordering: reorderCategoriesMutation.isPending,
    }),
    [
      handleReorderCategories,
      openCreateCategory,
      openRenameCategory,
      reorderCategoriesMutation.isPending,
      setCategoryDeleteTarget,
    ],
  );
  const libraryGridDisplay = useMemo(
    () => ({
      displayMode,
      novelsPerRow,
      showDownloadBadges,
      showNumberBadges,
      showUnreadBadges,
    }),
    [displayMode, novelsPerRow, showDownloadBadges, showNumberBadges, showUnreadBadges],
  );
  const libraryGridSelection = useMemo(
    () => ({
      selectedIds,
      selectionMode,
    }),
    [selectedIds, selectionMode],
  );
  const libraryGridActions = useMemo(
    () => ({
      onActivate: handleActivate,
      onLongPress: handleLongPress,
    }),
    [handleActivate, handleLongPress],
  );
  const assignableCategories = manualCategories.filter(
    (category) => category.id !== UNCATEGORIZED_CATEGORY_ID,
  );
  const clearAllFilters = () => {
    clearFilters();
    setSearch("");
  };
  const overflowItems: OverflowMenuItem[] = [
    {
      icon: ImportIcon,
      label: t("library.localImport.open"),
      onClick: openLocalImportInput,
    },
    {
      icon: SettingsIcon,
      label: t("library.settings.title"),
      onClick: () => {
        void navigate({ to: "/settings", search: { section: "library" } });
      },
    },
  ];

  const categoryTabs = desktop ? null : (
    <CategoryTabs
      activeId={selectedCategoryId}
      entries={categoryEntries}
      onSelect={setSelectedCategoryId}
    />
  );

  return (
    <>
      <PageFrame className="norea-library-page" size="full">
        <div className="norea-library-shell">
          {active && selectionMode ? (
            <SelectionBar
              allSelected={selectedIds.size > 0 && selectedIds.size >= summary.totalNovels}
              label={t("library.selectedWorkChapters", { count: selectedIds.size })}
              onDeselectAll={clearSelection}
              onExit={exitSelection}
              onSelectAll={() => selectAllMutation.mutate()}
              selectAllDisabled={
                isInitialLibraryLoading ||
                Boolean(libraryError) ||
                summary.totalNovels === 0 ||
                selectAllMutation.isPending
              }
              selectAllPending={selectAllMutation.isPending}
            />
          ) : (
          <LibraryAppBar
            actions={{
              activeFilterCount,
              onManageCategories: () => setCategoryManagerOpen(true),
              onOpenViewOptions: () => openViewOptions("filter"),
              viewOptionsOpen,
            }}
            categoryTabs={categoryTabs}
            overflowItems={overflowItems}
            refresh={{
              disabled: summary.totalNovels === 0,
              onRefresh: () => metadataRefreshMutation.mutate(),
              refreshing: metadataRefreshMutation.isPending,
            }}
            search={{
              onChange: setSearch,
              value: search,
            }}
            wide={wide}
          />
          )}
          <div className="norea-library-columns">
          {desktop ? (
            <aside
              aria-label={t("categories.title")}
              className="norea-library-categories"
            >
              <CategoryList
                actions={categoryActions}
                categories={categoryListState}
                onSelect={setSelectedCategoryId}
              />
            </aside>
          ) : null}
          <section
            className="norea-library-main"
            aria-label={t("library.mainLabel")}
          >
            <LibraryQuickFilters
              counts={tagSummary}
              onClear={clearFilters}
              selection={{
                active: selectionMode,
                disabled: !selectionMode && (isInitialLibraryLoading || Boolean(libraryError) || summary.totalNovels === 0),
                onToggle: selectionMode ? exitSelection : enterSelection,
              }}
              source={{
                active: selectedSourceId !== null,
                label: activeSourceLabel,
                onClear: () => setSelectedSourceId(null),
              }}
            />
            <StorageRecoveryBanner />

            <div className="norea-library-body" ref={libraryBodyRef}>
              {showContinueShelf && !isInitialLibraryLoading && !libraryError ? (
                <ContinueReadingShelf active={active} onOpen={openChapter} />
              ) : null}
              {isInitialLibraryLoading ? (
                <LibraryGridSkeleton
                  displayMode={displayMode}
                  label={t("library.loading")}
                  novelsPerRow={novelsPerRow}
                />
              ) : libraryError ? (
                <div className="norea-library-state">
                  <StateView
                    action={{
                      label: t("common.retry"),
                      onClick: () => {
                        void novels.refetch();
                      },
                    }}
                    color="danger"
                    details={{
                      content: describeError(libraryError),
                      label: t("common.details"),
                    }}
                    message={t("library.loadError.message")}
                    title={t("library.loadError.title")}
                  />
                </div>
              ) : rows.length > 0 ? (
                <>
                  <LibraryGrid
                    actions={libraryGridActions}
                    display={libraryGridDisplay}
                    novels={rows}
                    offlineStates={offlineStates}
                    selectedCategoryId={selectedCategoryId}
                    selection={libraryGridSelection}
                  />
                  {novels.hasNextPage ? (
                    <div className="norea-library-load-more">
                      <Button
                        loading={novels.isFetchingNextPage}
                        onClick={() => {
                          void novels.fetchNextPage();
                        }}
                        variant="default"
                      >
                        {t("common.loadMore")}
                      </Button>
                    </div>
                  ) : null}
                  {trimmedSearch !== "" ? (
                    <LibrarySearchSources
                      empty={false}
                      onClearFilters={clearAllFilters}
                      query={trimmedSearch}
                    />
                  ) : null}
                </>
              ) : trimmedSearch !== "" ? (
                <LibrarySearchSources
                  empty
                  onClearFilters={clearAllFilters}
                  query={trimmedSearch}
                />
              ) : filterActive ? (
                <div className="norea-library-state">
                  <StateView
                    action={{
                      label: t("library.noMatches.clear"),
                      onClick: clearAllFilters,
                    }}
                    message={t("library.noMatches.message")}
                    title={t("common.noMatches")}
                  />
                </div>
              ) : selectedCategoryId !== null ? (
                <div className="norea-library-state">
                  <StateView title={t("library.emptyCategory")} />
                </div>
              ) : (
                <div className="norea-library-state">
                  <StateView
                    action={{
                      label: t("library.localImport.open"),
                      onClick: openLocalImportInput,
                    }}
                    message={t("library.empty.message")}
                    secondaryAction={{
                      label: t("library.empty.browse"),
                      onClick: () => {
                        void navigate({ to: "/browse", search: { q: "", tab: "search" } });
                      },
                    }}
                    title={t("library.empty.title")}
                  />
                </div>
              )}
            </div>

          </section>
          </div>
          {active && selectionMode ? (
            <div aria-label={t("library.selectedWorkChapters", { count: selectedIds.size })} className="norea-library-selection-actions" role="group">
              <SelectionAction
                disabled={selectedIds.size === 0 || downloadOnceMutation.isPending}
                icon={DownloadIcon}
                label={t("library.selection.download")}
                onClick={() => { downloadOnceMutation.reset(); setDownloadSheetOpen(true); }}
              />
              <SelectionAction
                disabled={selectedIds.size === 0}
                icon={CategoryIcon}
                label={t("library.selection.categories")}
                onClick={() => setCategorySheetOpen(true)}
              />
              <SelectionAction
                aria-label={t("library.selection.markRead")}
                disabled={selectedIds.size === 0 || setNovelsReadStateMutation.isPending}
                icon={MarkReadIcon}
                label={t("selection.markRead")}
                onClick={() => setNovelsReadStateMutation.mutate({ novelIds: selectedNovelIds, unread: false })}
              />
              <SelectionAction
                aria-label={t("library.selection.markUnread")}
                disabled={selectedIds.size === 0 || setNovelsReadStateMutation.isPending}
                icon={MarkUnreadIcon}
                label={t("selection.markUnread")}
                onClick={() => setNovelsReadStateMutation.mutate({ novelIds: selectedNovelIds, unread: true })}
              />
              <SelectionAction
                disabled={selectedIds.size === 0 || refreshAllMetadataMutation.isPending}
                icon={RefreshAllIcon}
                label={t("novel.refreshAllDetails")}
                onClick={() => refreshAllMetadataMutation.mutate({ novelIds: selectedNovelIds })}
              />
              <SelectionAction
                aria-label={t("library.deleteSelectedDownloads")}
                color="danger"
                disabled={!selectedDownloadedChapterCount || deleteSelectedDownloadsMutation.isPending}
                icon={TrashIcon}
                label={t("downloads.deleteSelected")}
                onClick={() => deleteSelectedDownloadsMutation.mutate({
                  downloadedChapters: selectedDownloadedChapterCount ?? 0, novelIds: selectedNovelIds,
                })}
              />
              <SelectionAction
                aria-label={t("library.removeSelectedFromLibrary")}
                color="danger"
                disabled={selectedIds.size === 0 || removeSelectedFromLibraryMutation.isPending}
                icon={RemoveFromLibraryIcon}
                label={t("novel.removeFromLibrary")}
                onClick={() => removeSelectedFromLibraryMutation.mutate({
                  downloadedCount: selectedDownloadedChapterCount, novelIds: selectedNovelIds,
                })}
              />
            </div>
          ) : null}
        </div>
      </PageFrame>

      <CategoryManager
        actions={categoryActions}
        categories={categoryListState}
        onClose={() => setCategoryManagerOpen(false)}
        onSelect={setSelectedCategoryId}
        opened={active && categoryManagerOpen}
      />

      <LibraryViewOptions
        filters={{
          activeSourceId: selectedSourceId,
          counts: tagSummary,
          onSourceChange: setSelectedSourceId,
          sources: sourceRows,
          sourcesLoading: sourceFilters.isLoading,
          statuses: statusFilters.data ?? [],
          statusesLoading: statusFilters.isLoading,
          tags: tagFilters.data ?? [],
          tagsLoading: tagFilters.isLoading,
        }}
        onClose={() => setViewOptionsOpen(false)}
        onTabChange={setViewOptionsTab}
        opened={active && viewOptionsOpen}
        tab={viewOptionsTab}
      />
      <LibraryDownloadSheet
        applying={downloadOnceMutation.isPending}
        error={downloadOnceMutation.error}
        novelCount={selectedNovelIds.length}
        onChoose={selection => downloadOnceMutation.mutate(
          { novelIds: selectedNovelIds, selection }, { onSuccess: () => setDownloadSheetOpen(false) },
        )}
        onClose={() => setDownloadSheetOpen(false)}
        opened={active && selectionMode && downloadSheetOpen}
      />
      <LibraryCategorySheet
        applying={assignCategoryMutation.isPending}
        categories={assignableCategories}
        novelIds={selectedNovelIds}
        onApply={(change) =>
          assignCategoryMutation.mutate(
            { ...change, novelIds: selectedNovelIds },
            { onSuccess: () => setCategorySheetOpen(false) },
          )
        }
        onClose={() => setCategorySheetOpen(false)}
        onCreateCategory={openCreateCategory}
        opened={active && selectionMode && categorySheetOpen}
      />
      <LibraryLocalImport active={active} ref={localImportRef} />
      <LibraryCategoryDialogs active={active} ref={categoryDialogsRef} />
    </>
  );
}
