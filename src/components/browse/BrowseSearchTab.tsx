import { formatUserCategoryName } from "../UserCategoryName";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Button,
  Checkbox,
  Collapse,
  Group,
  Loader,
  Stack,
  Text,
} from "@mantine/core";
import { useQueries, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { BlockingLoadingOverlay, StateView } from "../AppFrame";
import { ChipButton } from "../ChipButton";
import { IconButton } from "../IconButton";
import { SearchBar } from "../SearchBar";
import {
  SourceAccessNotice,
  SourceAccessVerifyButton,
  useSourceAccessBlocks,
} from "../SourceAccessVerifyButton";
import { SourceNovelCover } from "../SourceNovelCover";
import { SelectableWorkCard } from "./SelectableWorkCard";
import { useCatalogSelection } from "./use-catalog-selection";
import { useQuickAddToLibrary, type QuickAddTarget } from "./use-quick-add";
import {
  AddToLibraryIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  DeselectIcon,
  PinIcon,
  RetryIcon,
  SelectAllIcon,
  SourceIcon,
  SortIcon,
  UnpinIcon,
  VerifyIcon,
  WarningIcon,
} from "../ui/icons";
import { OverflowMenu, type OverflowMenuItem } from "../ui/OverflowMenu";
import { ResponsiveSheet } from "../ui/ResponsiveSheet";
import { SelectionAction, SelectionBar } from "../ui/SelectionBar";
import { PluginIcon } from "./PluginIcon";
import { useTranslation } from "../../i18n";
import { registerPageBackNavigationHandler } from "../../lib/android-back-navigation";
import {
  globalSearch,
  globalSearchTaskDedupeKey,
  type GlobalSearchResult,
} from "../../lib/plugins/global-search";
import { enqueueOpenNovelFromSourceTask } from "../../lib/plugins/open-novel-task";
import { pluginManager } from "../../lib/plugins/manager";
import type { NovelItem, Plugin } from "../../lib/plugins/types";
import {
  taskScheduler,
  type TaskHandle,
  type TaskScheduler,
} from "../../lib/tasks/scheduler";
import { openPluginSite } from "../../lib/plugins/open-plugin-site";
import { isAbortError } from "../../lib/abort";
import { describeError } from "../../lib/errors";
import { useLibraryNovelMembership } from "../../lib/use-library-novel-membership";
import { useUserWorkCategories } from "../../lib/use-user-work-categories";
import { useBrowseStore, type GlobalSearchSort } from "../../store/browse";
import "../../styles/browse.css";

const PREVIEW_RESULT_COUNT = 20;
export const GLOBAL_SEARCH_QUERY_PREFIX = ["browse", "global-search"] as const;

export function globalSearchQueryKey(query: string, pluginId: string) {
  return [...GLOBAL_SEARCH_QUERY_PREFIX, query, pluginId] as const;
}

/**
 * Cancels in-flight global search queries and their queued/running scheduler
 * tasks when the query or source scope changes. Unmounting does not call this,
 * so switching Browse tabs preserves in-flight searches in the query cache.
 */
export function cancelStaleGlobalSearchQueries(
  queryClient: QueryClient,
  scheduler: Pick<TaskScheduler, "cancel" | "getTaskByDedupeKey">,
  activeQuery: string,
  activePluginIds: readonly string[],
): void {
  const activePlugins = new Set(activePluginIds);
  const cachedQueries = queryClient.getQueryCache().findAll({
    queryKey: GLOBAL_SEARCH_QUERY_PREFIX,
  });

  for (const query of cachedQueries) {
    if (query.state.fetchStatus !== "fetching") continue;
    const [, , staleQuery, stalePluginId] = query.queryKey;
    if (typeof staleQuery !== "string" || typeof stalePluginId !== "string") {
      continue;
    }
    if (
      activeQuery !== "" &&
      staleQuery === activeQuery &&
      activePlugins.has(stalePluginId)
    ) {
      continue;
    }
    void queryClient.cancelQueries({ queryKey: query.queryKey, exact: true });
    const task = scheduler.getTaskByDedupeKey(
      globalSearchTaskDedupeKey(stalePluginId, staleQuery),
    );
    if (task && (task.status === "queued" || task.status === "running")) {
      scheduler.cancel(task.id);
    }
  }
}

async function searchSinglePlugin(
  plugin: Plugin,
  query: string,
  taskTitle: string,
): Promise<GlobalSearchResult> {
  const results = await globalSearch(pluginManager, query, {
    plugins: [plugin],
    taskTitle: () => taskTitle,
  });
  return (
    results[0] ?? {
      pluginId: plugin.id,
      pluginName: plugin.name,
      novels: [],
    }
  );
}

interface SourceResult {
  plugin: Plugin;
  result: GlobalSearchResult;
}

function resultKey(pluginId: string, novelPath: string): string {
  return `${pluginId}::${novelPath}`;
}

/**
 * Whether a source error reads as a site access check. A bare HTTP 403 or
 * "Forbidden" is an ordinary failure: Retry, not Verify.
 */
export function isCloudflareError(message: string): boolean {
  return /\bcloudflare\b|\bcaptcha\b|\bchallenge\b|\bcf-chl|just a moment|attention required|verification (?:is )?required/i.test(
    message,
  );
}

/** Whether a source's search ended on an access check, so verifying it should search it again. */
export function isAccessFailure(result: GlobalSearchResult): boolean {
  return Boolean(result.error) && (result.accessRequired === true || isCloudflareError(result.error!));
}

/**
 * Retries the failed search of each listed source when the source-access
 * coordinator confirms access to that source, whichever surface verified it.
 */
export function retryOnSourceAccessConfirmed(
  scheduler: Pick<TaskScheduler, "subscribeSourceAccessConfirmed">,
  pluginIds: readonly string[],
  retry: (pluginId: string) => void,
): () => void {
  const failed = new Set(pluginIds);
  return scheduler.subscribeSourceAccessConfirmed(({ rangeId, sourceId }) => {
    if (rangeId === undefined && failed.has(sourceId)) retry(sourceId);
  });
}

function sortPluginsByName(plugins: readonly Plugin[]): Plugin[] {
  return [...plugins].sort(
    (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
  );
}

/** Pinned sources first, then by result count; or by source name. */
export function sortSourceResults(
  rows: readonly SourceResult[],
  sort: GlobalSearchSort,
  pinnedPluginIds: readonly string[],
): SourceResult[] {
  return [...rows].sort((a, b) => {
    if (sort === "name") {
      return (
        a.plugin.name.localeCompare(b.plugin.name) ||
        a.plugin.id.localeCompare(b.plugin.id)
      );
    }
    const pinned =
      Number(pinnedPluginIds.includes(b.plugin.id)) - Number(pinnedPluginIds.includes(a.plugin.id));
    return (
      pinned ||
      b.result.novels.length - a.result.novels.length ||
      a.plugin.name.localeCompare(b.plugin.name) ||
      a.plugin.id.localeCompare(b.plugin.id)
    );
  });
}

type ScopeMode = "all" | "pinned" | "selected";

interface SearchScopeChipsProps {
  installedPlugins: readonly Plugin[];
  pinnedCount: number;
  scopeMode: ScopeMode;
  selectedPluginIds: readonly string[];
  onScopeModeChange: (mode: ScopeMode) => void;
  onSelectedPluginIdsChange: (pluginIds: string[]) => void;
}

function SearchScopeChips({
  installedPlugins,
  pinnedCount,
  scopeMode,
  selectedPluginIds,
  onScopeModeChange,
  onSelectedPluginIdsChange,
}: SearchScopeChipsProps) {
  const { t } = useTranslation();
  const [sheetOpen, setSheetOpen] = useState(false);
  const chip = (mode: ScopeMode, label: string, onClick: () => void) => (
    <ChipButton
      aria-haspopup={mode === "selected" ? "dialog" : undefined}
      onClick={onClick}
      selected={scopeMode === mode}
      trailingIcon={mode === "selected" ? <ChevronRightIcon /> : undefined}
    >
      {label}
    </ChipButton>
  );

  return (
    <>
      <div aria-label={t("globalSearch.scope.label")} className="norea-browse-chips" role="group">
        {chip("all", t("globalSearch.scope.all", { count: installedPlugins.length }), () =>
          onScopeModeChange("all"),
        )}
        {chip("pinned", t("globalSearch.scope.pinned", { count: pinnedCount }), () =>
          onScopeModeChange("pinned"),
        )}
        {chip(
          "selected",
          scopeMode === "selected"
            ? t("globalSearch.scope.custom", { count: selectedPluginIds.length })
            : t("globalSearch.scope.customEdit"),
          () => {
            onScopeModeChange("selected");
            setSheetOpen(true);
          },
        )}
      </div>
      <ResponsiveSheet
        footer={
          <Button fullWidth onClick={() => setSheetOpen(false)}>
            {t("common.done")}
          </Button>
        }
        onClose={() => setSheetOpen(false)}
        opened={sheetOpen}
        title={t("globalSearch.scope.sheetTitle")}
      >
        <div className="norea-search-scope-sheet">
          <Group gap="xs">
            <IconButton
              label={t("globalSearch.scope.selectAll")}
              onClick={() => onSelectedPluginIdsChange(installedPlugins.map((plugin) => plugin.id))}
              size="lg"
            >
              <SelectAllIcon />
            </IconButton>
            <IconButton
              disabled={selectedPluginIds.length === 0}
              label={t("globalSearch.scope.clear")}
              onClick={() => onSelectedPluginIdsChange([])}
              size="lg"
            >
              <DeselectIcon />
            </IconButton>
          </Group>
          <Checkbox.Group
            label={t("globalSearch.scope.sources")}
            onChange={onSelectedPluginIdsChange}
            value={[...selectedPluginIds]}
          >
            <Stack className="norea-search-scope-options" gap={0}>
              {installedPlugins.map((plugin) => (
                <Checkbox key={plugin.id} label={plugin.name} value={plugin.id} />
              ))}
            </Stack>
          </Checkbox.Group>
        </div>
      </ResponsiveSheet>
    </>
  );
}

export interface SearchResultSource {
  plugin: Plugin;
  pinned: boolean;
  onOpenSite: (plugin: Plugin) => void;
  onOpenSource: (plugin: Plugin) => void;
  onTogglePinned: (pluginId: string) => void;
}

export interface SearchResultLibraryLookup {
  isInLibrary: (pluginId: string, path: string) => boolean;
  categoriesOf?: (pluginId: string, novelPath: string) => readonly string[];
}

export interface SearchResultActions {
  isQuickAddPending: (target: QuickAddTarget) => boolean;
  openingKey: string | null;
  onMore: (row: GlobalSearchResult) => void;
  onOpen: (row: GlobalSearchResult, novel: NovelItem) => void;
  onToggleSelect?: (target: QuickAddTarget) => void;
  selectedKeys?: ReadonlySet<string>;
  selectionMode?: boolean;
}

interface SearchResultSectionProps {
  actions: SearchResultActions;
  library: SearchResultLibraryLookup;
  result: GlobalSearchResult;
  source: SearchResultSource;
}

const EMPTY_CATEGORIES: readonly string[] = [];

export function SearchResultSection({
  actions,
  library,
  result,
  source,
}: SearchResultSectionProps) {
  const { t } = useTranslation();
  const { pinned, plugin, onOpenSite, onOpenSource, onTogglePinned } = source;
  const { categoriesOf, isInLibrary } = library;
  const {
    isQuickAddPending,
    openingKey,
    onMore,
    onOpen,
    onToggleSelect,
    selectedKeys,
    selectionMode = false,
  } = actions;
  const headingId = `norea-search-result-${plugin.id}`;

  return (
    <section aria-labelledby={headingId} className="norea-search-result-row">
      <div className="norea-search-result-head">
        <PluginIcon plugin={plugin} />
        <h3 className="norea-search-result-title" id={headingId}>
          <button
            aria-label={t("globalSearch.openSourceFor", { name: plugin.name })}
            className="norea-search-result-source norea-state-layer"
            onClick={() => onOpenSource(plugin)}
            title={t("globalSearch.openSource")}
            type="button"
          >
            <span className="norea-search-result-name">{plugin.name}</span>
            <span className="norea-search-result-count">
              {t("globalSearch.status.results", { count: result.novels.length })}
            </span>
          </button>
        </h3>
        <div className="norea-browse-actions">
          <IconButton
            active={pinned}
            aria-pressed={pinned}
            label={t(pinned ? "browse.unpinNamed" : "browse.pinNamed", { name: plugin.name })}
            onClick={() => onTogglePinned(plugin.id)}
            size="lg"
          >
            {pinned ? <UnpinIcon /> : <PinIcon />}
          </IconButton>
          <IconButton label={t("common.openSiteFor", { name: plugin.name })} onClick={() => onOpenSite(plugin)} size="lg">
            <SourceIcon />
          </IconButton>
          <IconButton
            label={t("globalSearch.openSourceResultsFor", { name: plugin.name })}
            onClick={() => onMore(result)}
            size="lg"
          >
            <ChevronRightIcon />
          </IconButton>
        </div>
      </div>
      <div className="norea-search-preview-strip">
        {result.novels.slice(0, PREVIEW_RESULT_COUNT).map((novel, index) => {
          const key = resultKey(result.pluginId, novel.path);
          const inLibrary = isInLibrary(result.pluginId, novel.path);
          const target: QuickAddTarget = { kind: "source", item: novel, plugin };
          const selected = Boolean(selectedKeys?.has(key));
          const categories = (categoriesOf?.(result.pluginId, novel.path) ?? EMPTY_CATEGORIES).map(formatUserCategoryName).join(", ");
          return (
            <SelectableWorkCard
              key={`${key}::${index}`}
              className="norea-search-preview-card norea-state-layer"
              disabled={openingKey !== null && !selectionMode}
              name={novel.name}
              onOpen={() => onOpen(result, novel)}
              pending={isQuickAddPending(target)}
              selection={{
                onSelect: () => onToggleSelect?.(target),
                selected: selectionMode ? selected : openingKey === key,
                selectionMode,
                showHoverToggle: Boolean(onToggleSelect),
              }}
            >
              <span className="norea-search-preview-cover">
                <SourceNovelCover
                  height={108}
                  inLibrary={inLibrary}
                  item={novel}
                  plugin={plugin}
                  width={74}
                />
                {selectionMode ? (
                  <span aria-hidden="true" className="norea-source-select-check" data-checked={selected ? "true" : undefined}>
                    {selected ? <CheckIcon size="1rem" /> : null}
                  </span>
                ) : null}
              </span>
              <span className="norea-search-preview-title" title={novel.name}>
                {novel.name}
              </span>
              {categories ? (
                <span
                  aria-label={t("categories.listLabel", { categories })}
                  className="norea-source-card-categories norea-user-category-name"
                  title={categories}
                >
                  {categories}
                </span>
              ) : null}
            </SelectableWorkCard>
          );
        })}
      </div>
    </section>
  );
}

function EmptySources({ plugins }: { plugins: readonly Plugin[] }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  if (plugins.length === 0) return null;

  return (
    <div className="norea-search-empty-sources">
      <Button
        aria-controls="norea-search-empty-source-list"
        aria-expanded={open}
        justify="flex-start"
        onClick={() => setOpen((current) => !current)}
        rightSection={open ? <ChevronDownIcon size="1rem" /> : <ChevronRightIcon size="1rem" />}
        size="compact-sm"
        variant="subtle"
      >
        {t("globalSearch.emptySources", { count: plugins.length })}
      </Button>
      <Collapse expanded={open} id="norea-search-empty-source-list" keepMountedMode="display-none">
        <ul>
          {plugins.map((plugin) => (
            <li key={plugin.id}>{plugin.name}</li>
          ))}
        </ul>
      </Collapse>
    </div>
  );
}

export interface FailedSearchSource {
  error: string;
  plugin: Plugin;
}

interface SearchFailuresProps {
  active: boolean;
  failures: readonly FailedSearchSource[];
  onOpenSite: (plugin: Plugin) => void;
  onRetry: (pluginId: string) => void;
  onRetryAll: () => void;
}

/**
 * Recovery for failed sources. One failure shows Retry and, for an access
 * check, Verify in place; more collapse into a chip that opens a sheet.
 */
export function SearchFailures({
  active,
  failures,
  onOpenSite,
  onRetry,
  onRetryAll,
}: SearchFailuresProps) {
  const { t } = useTranslation();
  const [sheetOpen, setSheetOpen] = useState(false);
  const blockFor = useSourceAccessBlocks(active);
  if (failures.length === 0) return null;

  const verifyAction = ({ error, plugin }: FailedSearchSource) => {
    const block = blockFor(plugin.id);
    if (block) {
      return (
        <SourceAccessVerifyButton
          block={block}
          iconOnly
          label={t("globalSearch.verifySource", { name: plugin.name })}
          sourceName={plugin.name}
        />
      );
    }
    if (!isCloudflareError(error)) return null;
    return (
      <IconButton
        label={t("globalSearch.verifySource", { name: plugin.name })}
        onClick={() => onOpenSite(plugin)}
        size="lg"
      >
        <VerifyIcon />
      </IconButton>
    );
  };
  const retryButton = (plugin: Plugin) => (
    <IconButton
      label={t("globalSearch.retrySource", { name: plugin.name })}
      onClick={() => onRetry(plugin.id)}
      size="lg"
    >
      <RetryIcon />
    </IconButton>
  );
  const reason = ({ error, plugin }: FailedSearchSource) =>
    blockFor(plugin.id) || isCloudflareError(error)
      ? t("updates.failure.verification")
      : t("updates.failure.error");
  const single = failures.length === 1 ? failures[0]! : null;

  return (
    <>
      {single ? (
        <section className="norea-search-failure-notice" role="status">
          <WarningIcon className="norea-search-failure-icon" size="1.25rem" />
          <div className="norea-search-failure-copy">
            <Text fw="var(--norea-weight-bold)" size="sm">
              {t("globalSearch.failure.oneSource", { name: single.plugin.name })}
            </Text>
            <Text c="dimmed" size="sm">
              {reason(single)}
            </Text>
            <details className="norea-state-details">
              <summary>{t("common.details")}</summary>
              <Text c="dimmed" component="div" size="xs">
                {single.error}
              </Text>
            </details>
          </div>
          <div className="norea-search-failure-actions">
            {retryButton(single.plugin)}
            {verifyAction(single)}
          </div>
        </section>
      ) : (
        <div className="norea-search-failure-chip-bar">
          <ChipButton
            aria-haspopup="dialog"
            onClick={() => setSheetOpen(true)}
            tone="danger"
            trailingIcon={<ChevronRightIcon />}
          >
            {t("globalSearch.failure.chip", { count: failures.length })}
          </ChipButton>
        </div>
      )}

      <ResponsiveSheet
        footer={
          <Button
            fullWidth
            onClick={() => {
              setSheetOpen(false);
              onRetryAll();
            }}
          >
            {t("updates.failure.retryAll")}
          </Button>
        }
        onClose={() => setSheetOpen(false)}
        opened={sheetOpen && failures.length > 1}
        title={t("updates.failure.sheetTitle")}
      >
        <div className="norea-search-failure-sources">
          {failures.map((failure) => (
            <section
              aria-labelledby={`norea-search-failed-${failure.plugin.id}`}
              className="norea-search-failure-source"
              key={failure.plugin.id}
            >
              <div className="norea-search-failure-source-header">
                <Text component="h3" fw="var(--norea-weight-bold)" id={`norea-search-failed-${failure.plugin.id}`} size="sm">
                  {failure.plugin.name}
                </Text>
                <Group gap="xs">
                  {retryButton(failure.plugin)}
                  {verifyAction(failure)}
                </Group>
              </div>
              <Text c="dimmed" size="sm">
                {reason(failure)}
              </Text>
              <details className="norea-state-details">
                <summary>{t("common.details")}</summary>
                <Text c="dimmed" component="div" size="xs">
                  {failure.error}
                </Text>
              </details>
            </section>
          ))}
        </div>
      </ResponsiveSheet>
    </>
  );
}

interface BrowseSearchTabProps {
  installedPlugins?: readonly Plugin[];
  onSearch: (query: string) => void;
  onSelectionModeChange?: (selecting: boolean) => void;
  query: string;
  /** Where the selection header renders; the page swaps its own header for this slot while selecting. */
  selectionHeaderSlot?: HTMLElement | null;
}

export function BrowseSearchTab({
  installedPlugins: installedPluginSnapshot,
  onSearch,
  onSelectionModeChange,
  query,
  selectionHeaderSlot,
}: BrowseSearchTabProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const isInLibrary = useLibraryNovelMembership();
  const quickAdd = useQuickAddToLibrary();
  const openSite = (plugin: Plugin) =>
    openPluginSite(plugin, t("tasks.task.openSite", { source: plugin.name }));
  const setLastUsedPluginId = useBrowseStore((s) => s.setLastUsedPluginId);
  const pinnedPluginIds = useBrowseStore((s) => s.pinnedPluginIds);
  const togglePinnedPlugin = useBrowseStore((s) => s.togglePinnedPlugin);
  const lastGlobalSearchQuery = useBrowseStore((s) => s.lastGlobalSearchQuery);
  const setLastGlobalSearchQuery = useBrowseStore(
    (s) => s.setLastGlobalSearchQuery,
  );
  const [suppressedRouteQuery, setSuppressedRouteQuery] = useState<
    string | null
  >(null);
  const routeQuery = query.trim();
  const restoreSuppressed =
    suppressedRouteQuery !== null &&
    (routeQuery === "" || routeQuery === suppressedRouteQuery);
  const restoredQuery = restoreSuppressed
    ? ""
    : routeQuery === ""
      ? lastGlobalSearchQuery
      : query;
  const [search, setSearch] = useState(restoredQuery);
  const [openingKey, setOpeningKey] = useState<string | null>(null);
  const [openingSource, setOpeningSource] = useState<Pick<Plugin, "id" | "name"> | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  const openTaskRef = useRef<TaskHandle<number> | null>(null);
  const [scopeMode, setScopeMode] = useState<ScopeMode>("all");
  const [selectedPluginIds, setSelectedPluginIds] = useState<string[]>([]);
  const sort = useBrowseStore((s) => s.globalSearchSort);
  const setSort = useBrowseStore((s) => s.setGlobalSearchSort);
  const trimmedQuery = restoredQuery.trim();
  const installedPlugins = useMemo(
    () => sortPluginsByName(installedPluginSnapshot ?? pluginManager.list()),
    [installedPluginSnapshot],
  );
  const scopedPlugins = useMemo(() => {
    if (scopeMode === "pinned") {
      return installedPlugins.filter((plugin) =>
        pinnedPluginIds.includes(plugin.id),
      );
    }
    if (scopeMode === "selected") {
      return installedPlugins.filter((plugin) =>
        selectedPluginIds.includes(plugin.id),
      );
    }
    return installedPlugins;
  }, [installedPlugins, pinnedPluginIds, scopeMode, selectedPluginIds]);
  const scopedPluginIds = useMemo(
    () => scopedPlugins.map((plugin) => plugin.id),
    [scopedPlugins],
  );
  const hasSearchTerm = trimmedQuery !== "";
  const searchQueries = useQueries({
    queries: hasSearchTerm
      ? scopedPlugins.map((plugin) => ({
          meta: { errorPresentation: "inline" },
          queryKey: globalSearchQueryKey(trimmedQuery, plugin.id),
          queryFn: () =>
            searchSinglePlugin(
              plugin,
              trimmedQuery,
              t("tasks.task.globalSearch", {
                query: trimmedQuery,
                source: plugin.name,
              }),
            ),
          staleTime: Infinity,
          retry: false,
          refetchOnMount: false,
          refetchOnReconnect: false,
          refetchOnWindowFocus: false,
        }))
      : [],
  });
  const pendingPlugins = useMemo(() => {
    if (!hasSearchTerm) return [];
    const pending: Plugin[] = [];
    for (let index = 0; index < scopedPlugins.length; index += 1) {
      if (searchQueries[index]?.isFetching) {
        pending.push(scopedPlugins[index]!);
      }
    }
    return pending;
  }, [hasSearchTerm, scopedPlugins, searchQueries]);
  const pendingCount = pendingPlugins.length;
  const settledResults = useMemo<SourceResult[]>(() => {
    if (!hasSearchTerm) return [];
    const settled: SourceResult[] = [];
    for (let index = 0; index < scopedPlugins.length; index += 1) {
      const plugin = scopedPlugins[index]!;
      const queryResult = searchQueries[index];
      if (!queryResult || queryResult.isFetching) continue;
      if (queryResult.data) {
        settled.push({ plugin, result: queryResult.data });
      } else if (queryResult.error) {
        settled.push({
          plugin,
          result: {
            pluginId: plugin.id,
            pluginName: plugin.name,
            novels: [],
            error: describeError(queryResult.error),
          },
        });
      }
    }
    return settled;
  }, [hasSearchTerm, scopedPlugins, searchQueries]);
  const sourcesWithResults = useMemo(
    () =>
      sortSourceResults(
        settledResults.filter(({ result }) => !result.error && result.novels.length > 0),
        sort,
        pinnedPluginIds,
      ),
    [pinnedPluginIds, settledResults, sort],
  );
  const previewCategoryTargets = useMemo(
    () =>
      sourcesWithResults.flatMap(({ result }) =>
        result.novels.slice(0, PREVIEW_RESULT_COUNT).map((novel) => ({
          pluginId: result.pluginId,
          novelPath: novel.path,
        })),
      ),
    [sourcesWithResults],
  );
  const categoriesOf = useUserWorkCategories(previewCategoryTargets);
  const emptySources = settledResults
    .filter(({ result }) => !result.error && result.novels.length === 0)
    .map(({ plugin }) => plugin);
  const failures = useMemo<FailedSearchSource[]>(
    () =>
      settledResults.flatMap(({ plugin, result }) =>
        result.error ? [{ error: result.error, plugin }] : [],
      ),
    [settledResults],
  );
  const failedPluginIds = useMemo(
    () => failures.map(({ plugin }) => plugin.id),
    [failures],
  );
  const accessFailedPluginIds = useMemo(
    () => settledResults.flatMap(({ plugin, result }) => (isAccessFailure(result) ? [plugin.id] : [])),
    [settledResults],
  );
  const hasOnlyEmptyResults =
    hasSearchTerm &&
    scopedPlugins.length > 0 &&
    pendingCount === 0 &&
    settledResults.length === scopedPlugins.length &&
    sourcesWithResults.length === 0 &&
    failures.length === 0;

  useEffect(() => {
    setSearch(restoredQuery);
  }, [restoredQuery]);

  useEffect(() => {
    if (
      suppressedRouteQuery !== null &&
      routeQuery !== "" &&
      routeQuery !== suppressedRouteQuery
    ) {
      setSuppressedRouteQuery(null);
    }
  }, [routeQuery, suppressedRouteQuery]);

  useEffect(() => {
    const pluginIds = new Set(installedPlugins.map((plugin) => plugin.id));
    setSelectedPluginIds((current) =>
      current.filter((pluginId) => pluginIds.has(pluginId)),
    );
  }, [installedPlugins]);

  useEffect(() => {
    setOpenError(null);
    if (trimmedQuery !== "") {
      setLastGlobalSearchQuery(trimmedQuery);
    }
    if (trimmedQuery === "" || installedPlugins.length > 0) {
      cancelStaleGlobalSearchQueries(
        queryClient,
        taskScheduler,
        trimmedQuery,
        scopedPluginIds,
      );
    }
  }, [
    installedPlugins.length,
    queryClient,
    scopedPluginIds,
    setLastGlobalSearchQuery,
    trimmedQuery,
  ]);

  const cancelOpenNovel = useCallback((): boolean => {
    const task = openTaskRef.current;
    if (!task) return false;
    openTaskRef.current = null;
    taskScheduler.cancel(task.id);
    setOpeningKey(null);
    return true;
  }, []);

  useEffect(() => {
    if (openingKey === null) return;
    return registerPageBackNavigationHandler({ back: cancelOpenNovel });
  }, [cancelOpenNovel, openingKey]);

  useEffect(
    () => () => {
      const task = openTaskRef.current;
      openTaskRef.current = null;
      if (task) taskScheduler.cancel(task.id);
    },
    [],
  );

  const handleOpenNovel = useCallback(
    async (row: GlobalSearchResult, novel: NovelItem) => {
      if (openTaskRef.current) return;

      const plugin = pluginManager.getPlugin(row.pluginId);
      if (!plugin) {
        setOpenError(t("globalSearch.pluginMissing", { name: row.pluginName }));
        return;
      }

      const key = resultKey(row.pluginId, novel.path);
      setLastUsedPluginId(row.pluginId);
      setOpeningKey(key);
      setOpeningSource({ id: plugin.id, name: plugin.name });
      setOpenError(null);
      const task = enqueueOpenNovelFromSourceTask({
        plugin,
        item: novel,
        title: t("tasks.task.openNovel", { name: novel.name }),
      });
      openTaskRef.current = task;
      try {
        const id = await task.promise;
        if (openTaskRef.current?.id !== task.id) return;
        await queryClient.invalidateQueries({ queryKey: ["novel"] });
        if (openTaskRef.current?.id !== task.id) return;
        await navigate({ to: "/novel", search: { id } });
      } catch (error) {
        if (!isAbortError(error)) {
          setOpenError(
            t("globalSearch.openNovelFailed", {
              name: novel.name,
              error: describeError(error),
            }),
          );
        }
      } finally {
        if (openTaskRef.current?.id === task.id) {
          openTaskRef.current = null;
        }
        setOpeningKey((current) => (current === key ? null : current));
      }
    },
    [navigate, queryClient, setLastUsedPluginId, t],
  );

  const submitSearch = () => {
    const nextQuery = search.trim();
    if (nextQuery === "") {
      setSuppressedRouteQuery(routeQuery || lastGlobalSearchQuery || null);
      setLastGlobalSearchQuery("");
      cancelStaleGlobalSearchQueries(queryClient, taskScheduler, "", []);
      queryClient.removeQueries({ queryKey: GLOBAL_SEARCH_QUERY_PREFIX });
    } else {
      setSuppressedRouteQuery(null);
    }
    onSearch(nextQuery);
  };

  const openPluginResults = useCallback(
    (row: GlobalSearchResult) => {
      setLastUsedPluginId(row.pluginId);
      void navigate({
        to: "/source",
        search: {
          pluginId: row.pluginId,
          query: trimmedQuery,
        },
      });
    },
    [navigate, setLastUsedPluginId, trimmedQuery],
  );

  const retryFailed = useCallback(() => {
    if (!trimmedQuery) return;
    for (const pluginId of failedPluginIds) {
      void queryClient.refetchQueries(
        {
          queryKey: globalSearchQueryKey(trimmedQuery, pluginId),
          exact: true,
        },
        { cancelRefetch: false },
      );
    }
  }, [failedPluginIds, queryClient, trimmedQuery]);

  const retrySource = useCallback(
    (pluginId: string) => {
      if (!trimmedQuery) return;
      void queryClient.refetchQueries(
        {
          queryKey: globalSearchQueryKey(trimmedQuery, pluginId),
          exact: true,
        },
        { cancelRefetch: false },
      );
    },
    [queryClient, trimmedQuery],
  );

  useEffect(() => {
    if (accessFailedPluginIds.length === 0) return;
    return retryOnSourceAccessConfirmed(taskScheduler, accessFailedPluginIds, retrySource);
  }, [accessFailedPluginIds, retrySource]);

  const openSource = (plugin: Plugin) => {
    setLastUsedPluginId(plugin.id);
    void navigate({ to: "/source", search: { pluginId: plugin.id, query: "" } });
  };
  const sortItems: OverflowMenuItem[] = [
    {
      icon: sort === "pinned" ? CheckIcon : undefined,
      label: t("globalSearch.sort.pinned"),
      onClick: () => setSort("pinned"),
    },
    {
      icon: sort === "name" ? CheckIcon : undefined,
      label: t("globalSearch.sort.name"),
      onClick: () => setSort("name"),
    },
  ];

  const selectableTargets = useMemo<Array<Extract<QuickAddTarget, { kind: "source" }>>>(
    () =>
      sourcesWithResults.flatMap(({ plugin, result }) =>
        result.novels.slice(0, PREVIEW_RESULT_COUNT).map((item) => ({
          kind: "source" as const,
          item,
          plugin,
        })),
      ),
    [sourcesWithResults],
  );
  const targetKey = useCallback(
    (target: Extract<QuickAddTarget, { kind: "source" }>) =>
      resultKey(target.plugin.id, target.item.path),
    [],
  );
  const selection = useCatalogSelection({
    active: true,
    items: selectableTargets,
    keyOf: targetKey,
    scopeKey: trimmedQuery,
  });
  const selectedKeys = useMemo(
    () => new Set(selection.selected.keys()),
    [selection.selected],
  );
  const selecting = selection.selectionMode;
  useEffect(() => {
    onSelectionModeChange?.(selecting);
  }, [onSelectionModeChange, selecting]);
  useEffect(() => () => onSelectionModeChange?.(false), [onSelectionModeChange]);
  const selectedTargets = [...selection.selected.values()];
  const newSelectedTargets = selectedTargets.filter(
    (target) => !isInLibrary(target.plugin.id, target.item.path),
  );
  const addSelectedToLibrary = () => {
    if (newSelectedTargets.length === 0) return;
    quickAdd.addMany(newSelectedTargets);
    selection.exit();
  };
  const selectionBar = selection.selectionMode ? (
    <SelectionBar
      actions={
        <SelectionAction
          disabled={newSelectedTargets.length === 0}
          icon={AddToLibraryIcon}
          label={t("quickAdd.add")}
          onClick={addSelectedToLibrary}
        />
      }
      allSelected={selection.allSelected}
      label={t("library.selectedCount", { count: selection.selected.size })}
      onDeselectAll={selection.deselectAll}
      onExit={selection.exit}
      onSelectAll={selection.selectAll}
      selectAllDisabled={selectableTargets.length === 0}
      selectAllPending={false}
    />
  ) : null;

  return (
    <div className="norea-search-console">
      {selectionBar
        ? selectionHeaderSlot
          ? createPortal(selectionBar, selectionHeaderSlot)
          : selectionBar
        : null}
      {openingKey !== null ? (
        <BlockingLoadingOverlay
          cancelLabel={t("common.cancel")}
          label={t("globalSearch.openingNovel")}
          onCancel={cancelOpenNovel}
        >
          {openingSource ? (
            <SourceAccessNotice
              active
              sourceId={openingSource.id}
              sourceName={openingSource.name}
            />
          ) : null}
        </BlockingLoadingOverlay>
      ) : null}

      <SearchBar
        value={search}
        onChange={setSearch}
        onSubmit={submitSearch}
        placeholder={t("globalSearch.placeholder")}
      />

      {installedPlugins.length === 0 ? (
        <StateView
          action={{
            label: t("browse.sources.openExtensions"),
            onClick: () => {
              void navigate({ to: "/browse/extensions", search: {} });
            },
          }}
          message={t("globalSearch.noPlugins.message")}
          title={t("globalSearch.noPlugins.title")}
        />
      ) : (
        <div className="norea-search-toolbar">
          <SearchScopeChips
            installedPlugins={installedPlugins}
            onScopeModeChange={setScopeMode}
            onSelectedPluginIdsChange={setSelectedPluginIds}
            pinnedCount={installedPlugins.filter((plugin) => pinnedPluginIds.includes(plugin.id)).length}
            scopeMode={scopeMode}
            selectedPluginIds={selectedPluginIds}
          />
          {hasSearchTerm ? (
            <OverflowMenu
              items={sortItems}
              label={t("globalSearch.resultOptions")}
              trigger={<IconButton label={t("globalSearch.resultOptions")} size="lg"><SortIcon /></IconButton>}
            />
          ) : null}
        </div>
      )}

      {hasSearchTerm && installedPlugins.length > 0 && scopedPlugins.length === 0 ? (
        <StateView
          action={{ label: t("globalSearch.searchAllSources"), onClick: () => setScopeMode("all") }}
          color="warn"
          message={t("globalSearch.noSources.message")}
          title={t("globalSearch.noSources.title")}
        />
      ) : null}

      {pendingCount > 0 ? (
        <div className="norea-search-progress" role="status">
          <Loader size="xs" />
          {t("globalSearch.searchingCount", { count: pendingCount })}
        </div>
      ) : null}

      {pendingPlugins.map((plugin) => (
        <SourceAccessNotice
          active
          key={plugin.id}
          sourceId={plugin.id}
          sourceName={plugin.name}
        />
      ))}

      {hasSearchTerm ? (
        <SearchFailures
          active
          failures={failures}
          onOpenSite={openSite}
          onRetry={retrySource}
          onRetryAll={retryFailed}
        />
      ) : null}

      {openError ? (
        <StateView
          color="danger"
          details={{ content: openError, label: t("common.details") }}
          title={t("common.openFailed")}
        />
      ) : null}

      {hasOnlyEmptyResults ? (
        <StateView
          message={t("globalSearch.noMatches.message", { query: trimmedQuery })}
          title={t("common.noMatches")}
        />
      ) : null}

      {sourcesWithResults.map(({ plugin, result }) => (
        <SearchResultSection
          actions={{
            isQuickAddPending: quickAdd.isPending,
            onMore: openPluginResults,
            onOpen: (resultRow, novel) => {
              void handleOpenNovel(resultRow, novel);
            },
            onToggleSelect: (target) => {
              if (target.kind === "source") selection.toggle(target);
            },
            openingKey,
            selectedKeys,
            selectionMode: selection.selectionMode,
          }}
          key={plugin.id}
          library={{
            categoriesOf,
            isInLibrary,
          }}
          result={result}
          source={{
            onOpenSite: openSite,
            onOpenSource: openSource,
            onTogglePinned: togglePinnedPlugin,
            pinned: pinnedPluginIds.includes(plugin.id),
            plugin,
          }}
        />
      ))}

      {hasSearchTerm && !hasOnlyEmptyResults ? <EmptySources plugins={emptySources} /> : null}
      {quickAdd.categorySheet}
    </div>
  );
}
