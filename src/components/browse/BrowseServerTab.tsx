import { formatUserCategoryName } from "../UserCategoryName";
import { useEffect, useMemo, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { Button, Indicator, Loader } from "@mantine/core";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useTranslation } from "../../i18n";
import { listServerCatalogFilters, listServerWorks, openServerNovel, type ServerWorkSummary } from "../../lib/content-sync/browse";
import { registerContentDevice } from "../../lib/content-sync/device";
import { describeError } from "../../lib/errors";
import { useServerWorkCategories } from "../../lib/content-sync/use-server-work-categories";
import { useLibraryNovelMembership } from "../../lib/use-library-novel-membership";
import { useBrowseStore } from "../../store/browse";
import { confirmContentDeletion } from "../../store/content-deletion";
import { useContentSyncStore } from "../../store/content-sync";
import { EMPTY_CONTENT_SERVER_BROWSE_FILTERS, useContentServerBrowseStore } from "../../store/content-server-browse";
import type { LibraryDisplayMode } from "../../store/library";
import { StateView } from "../AppFrame";
import { ContentServerCover } from "./ContentServerCover";
import { IconButton } from "../IconButton";
import { SearchBar } from "../SearchBar";
import { AddToLibraryIcon, CheckIcon, DownloadIcon, InLibraryIcon, RefreshIcon, SelectIcon, TrashIcon, ViewOptionsIcon } from "../ui/icons";
import { OverflowMenu } from "../ui/OverflowMenu";
import { SelectionAction, SelectionBar } from "../ui/SelectionBar";
import { CoverGridSkeleton } from "./CoverGridSkeleton";
import { SelectableWorkCard } from "./SelectableWorkCard";
import {
  countActiveServerBrowseFilters,
  ServerBrowseFilters,
  type ServerBrowseSortOrder,
  type ServerViewOptionsTab,
} from "./ServerBrowseFilters";
import { useInstalledPlugins } from "./use-plugin-catalog";
import { downloadServerWorksOnce } from "./server-download-all";
import { useServerLibraryAdd } from "./use-server-library-add";
import { useServerWorkSelection } from "./use-server-work-selection";

interface BrowseServerTabProps {
  active: boolean;
  /** Where the selection header renders; the page swaps its own header for this slot while selecting. */
  selectionHeaderSlot?: HTMLElement | null;
  onSelectionModeChange?: (selecting: boolean) => void;
}

interface ServerWorkCardProps {
  categories: string;
  disabled: boolean;
  displayMode: LibraryDisplayMode;
  inLibrary: boolean;
  onOpen: () => void;
  selection: {
    onSelect: () => void;
    selected: boolean;
    selectionMode: boolean;
  };
  source: {
    server: string;
    token: string;
    work: ServerWorkSummary;
  };
}

function ServerWorkCard({
  categories,
  disabled,
  displayMode,
  inLibrary,
  onOpen,
  selection,
  source,
}: ServerWorkCardProps) {
  const { t } = useTranslation();
  const { server, token, work } = source;
  const { onSelect, selected, selectionMode } = selection;
  const chapterCountLabel = t("contentSync.catalogCount", { count: work.chapterCount });
  const cardSelection = {
    onSelect,
    selected,
    selectionMode,
    showHoverToggle: displayMode !== "list",
  };

  if (displayMode === "list") {
    return (
      <SelectableWorkCard
        className="norea-list-item norea-source-list-row norea-state-layer"
        disabled={disabled}
        name={work.novel.name}
        onOpen={onOpen}
        selection={cardSelection}
      >
        <span aria-hidden="true" className="norea-list-item-leading">
          <span className="norea-source-row-cover">
            <ContentServerCover height={60} server={server} token={token} width={40} work={work} />
            {selectionMode ? (
              <span aria-hidden="true" className="norea-source-select-check" data-checked={selected ? "true" : undefined}>
                {selected ? <CheckIcon size="1rem" /> : null}
              </span>
            ) : null}
          </span>
        </span>
        <span className="norea-list-item-text">
          <span className="norea-list-item-title" title={work.novel.name}>
            {work.novel.name}
          </span>
          <span className="norea-list-item-subtitle norea-source-row-meta">{chapterCountLabel}</span>
          {categories ? (
            <span
              aria-label={t("categories.listLabel", { categories })}
              className="norea-list-item-subtitle norea-source-row-categories norea-user-category-name"
              title={categories}
            >
              {categories}
            </span>
          ) : null}
        </span>
        {inLibrary ? (
          <span className="norea-list-item-trailing">
            <span
              aria-label={t("novel.inLibrary")}
              className="norea-source-row-library-mark"
              role="img"
              title={t("novel.inLibrary")}
            >
              <InLibraryIcon size="1.125rem" />
            </span>
          </span>
        ) : null}
      </SelectableWorkCard>
    );
  }

  return (
    <SelectableWorkCard
      className="norea-source-catalog-card norea-state-layer"
      disabled={disabled}
      name={work.novel.name}
      onOpen={onOpen}
      selection={cardSelection}
    >
      <span className="norea-source-catalog-card-cover">
        <span className="norea-source-cover-frame">
          <ContentServerCover height="auto" server={server} token={token} width="100%" work={work} />
          {inLibrary ? (
            <span className="norea-source-library-mark" role="img" aria-label={t("novel.inLibrary")}>
              <InLibraryIcon size="1rem" />
            </span>
          ) : null}
          {selectionMode ? (
            <span aria-hidden="true" className="norea-source-select-check" data-checked={selected ? "true" : undefined}>
              {selected ? <CheckIcon size="1rem" /> : null}
            </span>
          ) : null}
        </span>
        {displayMode === "compact" ? (
          <span className="norea-source-catalog-card-overlay">
            <span className="norea-source-catalog-card-title" title={work.novel.name}>
              {work.novel.name}
            </span>
            <span className="norea-source-catalog-card-meta">{chapterCountLabel}</span>
            {categories ? (
              <span
                aria-label={t("categories.listLabel", { categories })}
                className="norea-source-catalog-card-categories norea-user-category-name"
                title={categories}
              >
                {categories}
              </span>
            ) : null}
          </span>
        ) : null}
      </span>
      {displayMode === "comfortable" ? (
        <span className="norea-source-catalog-card-text">
          <span className="norea-source-catalog-card-title" title={work.novel.name}>
            {work.novel.name}
          </span>
          <span className="norea-source-catalog-card-meta">{chapterCountLabel}</span>
          {categories ? (
            <span
              aria-label={t("categories.listLabel", { categories })}
              className="norea-source-catalog-card-categories norea-user-category-name"
              title={categories}
            >
              {categories}
            </span>
          ) : null}
        </span>
      ) : null}
    </SelectableWorkCard>
  );
}

export function BrowseServerTab({ active, onSelectionModeChange, selectionHeaderSlot }: BrowseServerTabProps) {
  const { locale, t } = useTranslation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const server = useContentSyncStore(state => state.serverUrl);
  const deviceName = useContentSyncStore(state => state.deviceName);
  const displayMode = useBrowseStore(state => state.serverDisplayMode);
  const novelsPerRow = useBrowseStore(state => state.serverNovelsPerRow);
  const isInLibrary = useLibraryNovelMembership();
  const installed = useInstalledPlugins(active && !!server);
  const { categories, draft, query, source, statuses, tagMatch, tags, uncategorized } = useContentServerBrowseStore(
    state => state.filtersByServer[server] ?? EMPTY_CONTENT_SERVER_BROWSE_FILTERS,
  );
  const filter = useMemo(
    () => ({ categories, query, source, statuses, tagMatch, tags, uncategorized }),
    [categories, query, source, statuses, tagMatch, tags, uncategorized],
  );
  const setFilters = useContentServerBrowseStore(state => state.setFilters);
  const device = useQuery({
    meta: { errorPresentation: "inline" },
    queryKey: ["content-server", server, "device", deviceName],
    queryFn: () => registerContentDevice(server, deviceName),
    enabled: active && !!server, staleTime: 60_000, retry: false,
  });
  const enabled = active && !!server && !!device.data;
  const catalogFilters = useQuery({
    meta: { errorPresentation: "inline" },
    queryKey: ["content-server", server, "filters", query, source, statuses, categories, uncategorized, tags, tagMatch],
    queryFn: ({ signal }) => listServerCatalogFilters(server, device.data!, filter, signal),
    enabled,
    placeholderData: previous => previous,
    staleTime: 30_000,
  });
  const works = useInfiniteQuery({
    meta: { errorPresentation: "inline" },
    queryKey: ["content-server", server, "browse", query, source, statuses, categories, uncategorized, tags, tagMatch],
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) => listServerWorks(server, device.data!, filter, { offset: pageParam, signal }),
    getNextPageParam: (last, _pages, offset) => last.hasMore ? offset + last.items.length : undefined,
    enabled, staleTime: 30_000,
  });
  const selection = useServerWorkSelection({ active, filter, server, token: device.data });
  const bulkAdd = useServerLibraryAdd(server);
  const [deletingFromServer, setDeletingFromServer] = useState(false);
  const [viewOptionsOpen, setViewOptionsOpen] = useState(false);
  const [viewOptionsTab, setViewOptionsTab] = useState<ServerViewOptionsTab>("filter");
  const [sortOrder, setSortOrder] = useState<ServerBrowseSortOrder>("server");
  const open = useMutation({
    meta: { errorPresentation: "inline" },
    mutationFn: (work: ServerWorkSummary) => openServerNovel(server, work),
    onSuccess: async (id) => {
      await queryClient.invalidateQueries({ queryKey: ["novel", "detail", id] });
      await queryClient.invalidateQueries({ queryKey: ["content-server", "novel-source", id] });
      await navigate({ to: "/novel", search: { id } });
    },
  });
  const pluginNames = useMemo(
    () => new Map((installed.data ?? []).map(plugin => [plugin.id, plugin.name])),
    [installed.data],
  );
  const error = device.error ?? catalogFilters.error ?? works.error ?? open.error;
  const items = useMemo(() => {
    const loaded = works.data?.pages.flatMap(page => page.items) ?? [];
    if (sortOrder === "server") return loaded;
    const collator = new Intl.Collator(locale, { numeric: true });
    return [...loaded].sort(
      (a, b) => collator.compare(a.novel.name, b.novel.name) * (sortOrder === "asc" ? 1 : -1),
    );
  }, [locale, sortOrder, works.data]);
  const matchingTotal = works.data?.pages[0]?.total ?? 0;
  const categoriesOf = useServerWorkCategories(server, items.map(work => work.identity), active);
  const activeFilterCount = countActiveServerBrowseFilters(filter);
  const refresh = () => { void queryClient.invalidateQueries({ queryKey: ["content-server", server] }); };

  const selecting = Boolean(server) && selection.selectionMode;
  useEffect(() => {
    onSelectionModeChange?.(selecting);
  }, [onSelectionModeChange, selecting]);
  useEffect(() => () => onSelectionModeChange?.(false), [onSelectionModeChange]);

  if (!server) {
    return (
      <StateView
        action={{ label: t("contentSync.openSettings"), onClick: () => { void navigate({ to: "/settings", search: { section: "backup" } }); } }}
        message={t("contentSync.configureHint")}
        title={t("contentSync.notConfigured")}
      />
    );
  }

  const selectionHint = selection.gathering
    ? t("serverLibraryAdd.gathering", { loaded: selection.gathering.loaded, total: selection.gathering.total })
    : t("serverLibraryAdd.selectionHint");

  const allMatchingLoaded = works.hasNextPage === false && items.length >= matchingTotal;
  const newLoadedWorks = allMatchingLoaded
    ? items.filter(work => !isInLibrary(work.identity.pluginId, work.identity.novelPath, work.identity.novelId))
    : null;
  const addAllCount = newLoadedWorks ? newLoadedWorks.length : matchingTotal;
  const addAllMatching = {
    label: t("serverLibraryAdd.addAll", { count: addAllCount }),
    disabled: !enabled || addAllCount === 0,
    onClick: () => bulkAdd.request({ count: addAllCount, works: newLoadedWorks ?? filter }),
  };
  const selectedWorks = [...selection.selected.values()];
  const newWorks = selectedWorks.filter(work => !isInLibrary(work.identity.pluginId, work.identity.novelPath, work.identity.novelId));
  const downloadAll = () => {
    if (newWorks.length > 0) {
      bulkAdd.request({ count: newWorks.length, downloadChaptersOf: selectedWorks, onStarted: selection.exit, works: newWorks });
      return;
    }
    selection.exit();
    void downloadServerWorksOnce(selectedWorks, null, t, queryClient, server);
  };
  const deleteSelectedFromServer = () => {
    if (deletingFromServer || selectedWorks.length === 0) return;
    setDeletingFromServer(true);
    void confirmContentDeletion({
      kind: "server-works",
      title: t("serverLibraryAdd.deleteSelectedConfirm", { count: selectedWorks.length }),
      works: selectedWorks.map(work => ({
        identity: work.identity,
        name: work.novel.name,
        source: { serverUrl: server, workId: work.id },
      })),
    })
      .then(changed => {
        if (changed) selection.exit();
      })
      .finally(() => setDeletingFromServer(false));
  };

  const selectionBar = selection.selectionMode ? (
        <SelectionBar
          actions={
            <>
              <SelectionAction
                disabled={newWorks.length === 0 || !!selection.gathering || deletingFromServer}
                icon={AddToLibraryIcon}
                label={t("quickAdd.add")}
                onClick={() => bulkAdd.request({ count: newWorks.length, onStarted: selection.exit, works: newWorks })}
              />
              <SelectionAction
                disabled={selectedWorks.length === 0 || !!selection.gathering || deletingFromServer}
                icon={DownloadIcon}
                label={t("serverLibraryAdd.downloadAll")}
                onClick={downloadAll}
              />
              <SelectionAction
                color="danger"
                disabled={selectedWorks.length === 0 || !!selection.gathering || deletingFromServer}
                icon={TrashIcon}
                label={t("serverLibraryAdd.deleteFromServer")}
                onClick={deleteSelectedFromServer}
              />
            </>
          }
          allSelected={selection.allSelected}
          hint={selectionHint}
          label={t("library.selectedCount", { count: selection.selected.size })}
          onDeselectAll={selection.deselectAll}
          onExit={selection.exit}
          onSelectAll={selection.selectAll}
          selectAllDisabled={!enabled || matchingTotal === 0 || !!selection.gathering}
          selectAllPending={!!selection.gathering}
        />
  ) : null;

  return (
    <div className="norea-server-browse">
      {selectionBar ? (
        selectionHeaderSlot ? createPortal(selectionBar, selectionHeaderSlot) : selectionBar
      ) : (
        <div className="norea-server-browse-toolbar">
          <SearchBar value={draft} onChange={value => setFilters(server, { draft: value })} onSubmit={() => setFilters(server, { query: draft.trim() })} placeholder={t("contentSync.search")} />
          <div className="norea-browse-actions">
            <IconButton label={t("common.refresh")} loading={works.isRefetching} onClick={refresh} size="lg">
              <RefreshIcon />
            </IconButton>
            <Indicator disabled={activeFilterCount === 0} label={activeFilterCount} offset={6} size={16}>
              <IconButton
                aria-expanded={viewOptionsOpen}
                aria-haspopup="dialog"
                label={
                  activeFilterCount > 0
                    ? t("library.viewOptions.active", { count: activeFilterCount })
                    : t("library.viewOptions.title")
                }
                onClick={() => {
                  setViewOptionsTab("filter");
                  setViewOptionsOpen(true);
                }}
                size="lg"
              >
                <ViewOptionsIcon />
              </IconButton>
            </Indicator>
            <IconButton disabled={!enabled || items.length === 0} label={t("library.selection.start")} onClick={() => selection.enter()} size="lg">
              <SelectIcon />
            </IconButton>
            <Button className="norea-server-add-wide" disabled={addAllMatching.disabled} onClick={addAllMatching.onClick} variant="default">
              {addAllMatching.label}
            </Button>
            <div className="norea-server-add-compact">
              <OverflowMenu items={[addAllMatching]} label={t("common.more")} />
            </div>
          </div>
        </div>
      )}
      <ServerBrowseFilters
        catalogFilters={catalogFilters.data}
        filter={filter}
        filtersLoading={catalogFilters.isLoading}
        onChange={next => setFilters(server, next)}
        sourceName={id => pluginNames.get(id) ?? id}
        viewOptions={{
          onClose: () => setViewOptionsOpen(false),
          onSortOrderChange: setSortOrder,
          onTabChange: setViewOptionsTab,
          opened: viewOptionsOpen,
          sortOrder,
          tab: viewOptionsTab,
        }}
      />
      {error ? (
        <StateView action={{ label: t("common.retry"), onClick: refresh }} color="danger"
          details={{ content: describeError(error), label: t("common.details") }} title={t("source.error")} />
      ) : null}
      {device.isLoading || works.isLoading ? (
        <CoverGridSkeleton
          displayMode={displayMode}
          label={t("common.loading")}
          novelsPerRow={novelsPerRow}
        />
      ) : null}
      {!error && enabled && !works.isLoading && items.length === 0 ? <StateView title={t("source.noResults")} /> : null}
      <div
        className={
          displayMode === "list"
            ? "norea-source-catalog-list"
            : "norea-source-catalog-grid"
        }
        data-mode={displayMode}
        style={
          displayMode === "list"
            ? undefined
            : ({
                "--norea-source-grid-columns": novelsPerRow,
              } as CSSProperties)
        }
      >
        {items.map(work => {
          const inLibrary = isInLibrary(work.identity.pluginId, work.identity.novelPath, work.identity.novelId);
          const selected = selection.selected.has(work.id);
          const categories = categoriesOf(work.identity.pluginId, work.identity.novelPath).map(formatUserCategoryName).join(", ");
          return (
            <ServerWorkCard
              categories={categories}
              disabled={open.isPending}
              displayMode={displayMode}
              inLibrary={inLibrary}
              key={`${server}:${work.id}`}
              onOpen={() => open.mutate(work)}
              selection={{
                onSelect: () => selection.toggle(work),
                selected,
                selectionMode: selection.selectionMode,
              }}
              source={{ server, token: device.data!, work }}
            />
          );
        })}
      </div>
      {open.isPending ? <div className="norea-search-progress" role="status"><Loader size="xs" />{t("common.loading")}</div> : null}
      {works.hasNextPage ? (
        <Button className="norea-source-load-more" loading={works.isFetchingNextPage} onClick={() => { void works.fetchNextPage(); }} variant="default">
          {t("common.loadMore")}
        </Button>
      ) : null}
    </div>
  );
}
