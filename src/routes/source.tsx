import { formatUserCategoryName } from "../components/UserCategoryName";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import {
  ActionIcon,
  Button,
  Group,
  Indicator,
  Radio,
  Stack,
  Tabs,
  TextInput,
} from "@mantine/core";
import {
  BlockingLoadingOverlay,
  PageFrame,
  PageHeader,
  StateView,
} from "../components/AppFrame";
import { ChipButton } from "../components/ChipButton";
import { CoverGridSkeleton } from "../components/browse/CoverGridSkeleton";
import { PluginSettingsDialog } from "../components/browse/PluginSettingsDialog";
import { SelectableWorkCard } from "../components/browse/SelectableWorkCard";
import { SourceDisplayOptions } from "../components/browse/SourceDisplayOptions";
import { useCatalogSelection } from "../components/browse/use-catalog-selection";
import { useQuickAddToLibrary } from "../components/browse/use-quick-add";
import { useInstalledPlugins } from "../components/browse/use-plugin-catalog";
import { IconButton } from "../components/IconButton";
import { NearEndSentinel } from "../components/NearEndSentinel";
import { PluginFilters } from "../components/browse/PluginFilters";
import { ReaderSettingsPanel } from "../components/ReaderSettingsPanel";
import { SourceAccessNotice } from "../components/SourceAccessVerifyButton";
import { SourceNovelCover } from "../components/SourceNovelCover";
import {
  AddToLibraryIcon,
  CheckIcon,
  CloseIcon,
  InLibraryIcon,
  SearchIcon,
  SelectIcon,
  ViewOptionsIcon,
} from "../components/ui/icons";
import { OverflowMenu, type OverflowMenuItem } from "../components/ui/OverflowMenu";
import { ResponsiveSheet } from "../components/ui/ResponsiveSheet";
import { SelectionAction, SelectionBar } from "../components/ui/SelectionBar";
import { usePageBackNavigation } from "../lib/android-back-navigation";
import { describeError } from "../lib/errors";
import { hasPluginInputs } from "../lib/plugins/catalog";
import { enqueueOpenNovelFromSourceTask } from "../lib/plugins/open-novel-task";
import { openPluginSite } from "../lib/plugins/open-plugin-site";
import { FilterTypes, type Filters } from "../lib/plugins/filterTypes";
import { pluginManager } from "../lib/plugins/manager";
import { fetchSourceListing } from "../lib/plugins/source-listing";
import {
  emptySourceFilterValues,
  readSourceFilters,
  writeSourceFilters,
  type SourceFilterValues,
} from "../lib/plugins/source-filter-storage";
import type { NovelItem, Plugin } from "../lib/plugins/types";
import {
  findPreviousAppHistoryEntry,
  trimAppNavigationHistoryTo,
} from "../lib/navigation-history";
import { useLibraryNovelMembership } from "../lib/use-library-novel-membership";
import { useUserWorkCategories } from "../lib/use-user-work-categories";
import {
  taskScheduler,
  type TaskHandle,
} from "../lib/tasks/scheduler";
import { isAbortError } from "../lib/abort";
import { useNetworkStore } from "../lib/network";
import {
  getPluginVpnStatus,
  isPluginVpnRecoveryStopped,
  PLUGIN_VPN_QUERY_KEY,
  type PluginVpnStatus,
} from "../lib/plugin-vpn";
import {
  getPluginVpnRecoverySnapshot,
  requestPluginVpnRecovery,
  subscribePluginVpnRecovery,
  type PluginVpnRecoverySnapshot,
} from "../lib/plugin-vpn/lifecycle";
import { isPluginVpnUnavailableError } from "../lib/plugin-vpn/traffic";
import { useBrowseStore } from "../store/browse";
import type { LibraryDisplayMode } from "../store/library";
import { usePluginVpnStore } from "../store/plugin-vpn";
import { useTranslation, type TranslationKey } from "../i18n";
import "../styles/browse.css";

/** More text fields than this open the filter form full screen on phones. */
const MAX_SHEET_TEXT_FILTERS = 2;

interface ListingPage {
  items: NovelItem[];
  page: number;
  scopeKey: string;
}

interface AccumulatedNovel {
  item: NovelItem;
  key: string;
}

const VPN_STATUS_POLL_MS = 2_000;

export interface SourcePluginVpnNotice {
  color: "danger" | "warn";
  details: string | null;
  message: string;
  retryable: boolean;
  title: string;
}

type SourceTranslate = (
  key: TranslationKey,
  params?: Record<string, number | string>,
) => string;

export function resolveSourcePluginVpnNotice(
  input: {
    online: boolean;
    recovery: PluginVpnRecoverySnapshot;
    recoveryStopped: boolean;
    status: PluginVpnStatus | undefined;
    statusError: unknown;
    vpnEnabled: boolean;
  },
  t: SourceTranslate,
): SourcePluginVpnNotice | null {
  const { online, recovery, recoveryStopped, status, statusError, vpnEnabled } = input;
  if (!vpnEnabled) return null;
  if (status === undefined && !statusError) return null;
  if (status?.supported && status.phase === "connected") return null;

  const details = statusError
    ? describeError(statusError)
    : status?.error ?? recovery.lastError;
  const server = status?.profile?.remoteHost ?? null;

  if (!online || status?.phase === "waitingForNetwork") {
    return {
      color: "warn",
      details,
      message: t("source.vpnWaitingForNetworkMessage"),
      retryable: false,
      title: t("source.vpnWaitingForNetworkTitle"),
    };
  }

  const isConnecting =
    status?.supported === true &&
    status.profile !== null &&
    !recoveryStopped &&
    !statusError &&
    (status.phase === "connecting" || status.phase === "reconnecting");

  if (isConnecting) {
    if (details) {
      return {
        color: "danger",
        details,
        message: server
          ? t("source.vpnRetryingServerMessage", { server })
          : t("source.vpnFailedMessage"),
        retryable: true,
        title: t("source.vpnUnavailableTitle"),
      };
    }
    return {
      color: "warn",
      details: null,
      message: server
        ? t("source.vpnConnectingServerMessage", { server })
        : t("source.vpnConnectingMessage"),
      retryable: true,
      title: t("source.vpnConnectingTitle"),
    };
  }

  const missingOrExhaustedProfile =
    recoveryStopped || (status !== undefined && status.supported && !status.profile);

  return {
    color: "danger",
    details,
    message: missingOrExhaustedProfile
      ? t("settings.data.pluginVpn.toast.recoveryStoppedBody")
      : server
        ? t("source.vpnFailedWithServerMessage", { server })
        : t("source.vpnFailedMessage"),
    retryable:
      !recoveryStopped &&
      status?.supported !== false &&
      status?.profile !== null,
    title: t("source.vpnUnavailableTitle"),
  };
}

export function canLoadSourceListing(
  plugin: Plugin | undefined,
  filterOwner: Plugin | undefined,
  pluginId: string,
  shouldLoadListing: boolean,
): boolean {
  return Boolean(
    plugin &&
      plugin === filterOwner &&
      pluginId.length > 0 &&
      shouldLoadListing,
  );
}

function countActiveFilters(filters: SourceFilterValues): number {
  return Object.values(filters).filter((entry) => {
    const value = entry.value;
    if (Array.isArray(value)) return value.length > 0;
    if (value && typeof value === "object") {
      const choices = value as { exclude?: unknown[]; include?: unknown[] };
      return (
        (choices.include?.length ?? 0) > 0 ||
        (choices.exclude?.length ?? 0) > 0
      );
    }
    return value !== null && value !== undefined && value !== "" && value !== false;
  }).length;
}

function getOptionLabel(
  options: readonly { label: string; value: string }[],
  value: string,
): string {
  return options.find((option) => option.value === value)?.label ?? value;
}

function formatActiveFilter(
  filter: Filters[string],
  value: unknown,
): string | null {
  switch (filter.type) {
    case FilterTypes.TextInput: {
      const text = typeof value === "string" ? value.trim() : "";
      return text ? `${filter.label}: ${text}` : null;
    }
    case FilterTypes.Switch:
      return value === true ? filter.label : null;
    case FilterTypes.Picker: {
      const selected = typeof value === "string" ? value : "";
      return selected
        ? `${filter.label}: ${getOptionLabel(filter.options, selected)}`
        : null;
    }
    case FilterTypes.CheckboxGroup: {
      const selected = Array.isArray(value) ? value : [];
      if (selected.length === 0) return null;
      const labels = selected.map((item) => getOptionLabel(filter.options, item));
      return `${filter.label}: ${labels.join(", ")}`;
    }
    case FilterTypes.ExcludableCheckboxGroup: {
      const selected =
        value && typeof value === "object" && !Array.isArray(value)
          ? (value as { exclude?: string[]; include?: string[] })
          : {};
      const include = selected.include ?? [];
      const exclude = selected.exclude ?? [];
      const labels = [
        ...include.map((item) => `+${getOptionLabel(filter.options, item)}`),
        ...exclude.map((item) => `-${getOptionLabel(filter.options, item)}`),
      ];
      return labels.length > 0 ? `${filter.label}: ${labels.join(", ")}` : null;
    }
    default:
      return null;
  }
}

export function getActiveFilterLabels(
  schema: Filters,
  filters: SourceFilterValues,
): Array<{ key: string; label: string }> {
  return Object.entries(schema).flatMap(([key, filter]) => {
    const label = formatActiveFilter(filter, filters[key]?.value);
    return label ? [{ key, label }] : [];
  });
}

function countTextFilters(schema: Filters): number {
  return Object.values(schema).filter((filter) => filter.type === FilterTypes.TextInput).length;
}

interface SourceNovelButtonProps {
  categories: readonly string[];
  displayMode: LibraryDisplayMode;
  item: NovelItem;
  onOpen: (item: NovelItem) => void;
  plugin: Plugin;
  selection: {
    onSelect: () => void;
    selected: boolean;
    selectionMode: boolean;
  };
  status: {
    disabled: boolean;
    inLibrary: boolean;
    pending: boolean;
  };
}

function SourceNovelButton({
  categories,
  displayMode,
  item,
  onOpen,
  plugin,
  selection,
  status,
}: SourceNovelButtonProps) {
  const { t } = useTranslation();
  const { onSelect, selected, selectionMode } = selection;
  const { disabled, inLibrary, pending } = status;
  const categoryText = categories.map(formatUserCategoryName).join(", ");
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
        name={item.name}
        onOpen={() => onOpen(item)}
        pending={pending}
        selection={cardSelection}
      >
        <span aria-hidden="true" className="norea-list-item-leading">
          <span className="norea-source-row-cover">
            <SourceNovelCover
              height={60}
              inLibrary={false}
              item={item}
              plugin={plugin}
              width={40}
            />
            {selectionMode ? (
              <span aria-hidden="true" className="norea-source-select-check" data-checked={selected ? "true" : undefined}>
                {selected ? <CheckIcon size="1rem" /> : null}
              </span>
            ) : null}
          </span>
        </span>
        <span className="norea-list-item-text">
          <span className="norea-list-item-title" title={item.name}>
            {item.name}
          </span>
          {categoryText ? (
            <span
              aria-label={t("categories.listLabel", { categories: categoryText })}
              className="norea-list-item-subtitle norea-source-row-categories norea-user-category-name"
              title={categoryText}
            >
              {categoryText}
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
      name={item.name}
      onOpen={() => onOpen(item)}
      pending={pending}
      selection={cardSelection}
    >
      <span className="norea-source-catalog-card-cover">
        <SourceNovelCover
          height="auto"
          inLibrary={inLibrary}
          item={item}
          plugin={plugin}
          width="100%"
        />
        {selectionMode ? (
          <span aria-hidden="true" className="norea-source-select-check" data-checked={selected ? "true" : undefined}>
            {selected ? <CheckIcon size="1rem" /> : null}
          </span>
        ) : null}
        {displayMode === "compact" ? (
          <span className="norea-source-catalog-card-overlay">
            <span className="norea-source-catalog-card-title" title={item.name}>
              {item.name}
            </span>
            {categoryText ? (
              <span
                aria-label={t("categories.listLabel", { categories: categoryText })}
                className="norea-source-catalog-card-categories norea-user-category-name"
                title={categoryText}
              >
                {categoryText}
              </span>
            ) : null}
          </span>
        ) : null}
      </span>
      {displayMode === "comfortable" ? (
        <span className="norea-source-catalog-card-text">
          <span className="norea-source-catalog-card-title" title={item.name}>
            {item.name}
          </span>
          {categoryText ? (
            <span
              aria-label={t("categories.listLabel", { categories: categoryText })}
              className="norea-source-catalog-card-categories norea-user-category-name"
              title={categoryText}
            >
              {categoryText}
            </span>
          ) : null}
        </span>
      ) : null}
    </SelectableWorkCard>
  );
}

interface SourcePageProps {
  pluginId: string;
  query: string;
}

export function SourcePage({ pluginId, query }: SourcePageProps) {
  const { locale, t } = useTranslation();
  const currentHref = useRouterState({
    select: (state) => state.location.href,
  });
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const isInLibrary = useLibraryNovelMembership();
  const quickAdd = useQuickAddToLibrary();
  const displayMode = useBrowseStore((state) => state.sourceDisplayMode);
  const novelsPerRow = useBrowseStore((state) => state.sourceNovelsPerRow);

  const installed = useInstalledPlugins(true);
  const plugin = useMemo(
    () =>
      installed.data?.find((entry) => entry.id === pluginId) ??
      pluginManager.getPlugin(pluginId),
    [installed.data, pluginId],
  );
  const vpnEnabled = usePluginVpnStore((state) => state.enabled);
  const online = useNetworkStore((state) => state.connectivity === "online");
  const vpnRecovery = useSyncExternalStore(
    subscribePluginVpnRecovery,
    getPluginVpnRecoverySnapshot,
    getPluginVpnRecoverySnapshot,
  );
  const vpnStatusQuery = useQuery({
    meta: { errorPresentation: "inline" },
    enabled: vpnEnabled,
    queryKey: PLUGIN_VPN_QUERY_KEY,
    queryFn: getPluginVpnStatus,
    refetchInterval: (query) => {
      if (!vpnEnabled) return false;
      const data = query.state.data as PluginVpnStatus | undefined;
      return data?.supported && data.phase === "connected"
        ? false
        : VPN_STATUS_POLL_MS;
    },
  });
  const vpnStatus = vpnEnabled ? vpnStatusQuery.data : undefined;
  const vpnBlockingListing =
    vpnEnabled && !(vpnStatus?.supported && vpnStatus.phase === "connected");
  const vpnNotice = resolveSourcePluginVpnNotice(
    {
      online,
      recovery: vpnRecovery,
      recoveryStopped: isPluginVpnRecoveryStopped(),
      status: vpnStatus,
      statusError: vpnEnabled ? vpnStatusQuery.error : null,
      vpnEnabled,
    },
    t,
  );

  const [page, setPage] = useState(1);
  const [loadedPages, setLoadedPages] = useState<ListingPage[]>([]);
  const [searchOpen, setSearchOpen] = useState(() => query.trim().length > 0);
  const [search, setSearch] = useState(query);
  const [submittedSearch, setSubmittedSearch] = useState(query);

  const [filterSheetOpen, setFilterSheetOpen] = useState(false);
  const [optionsTab, setOptionsTab] = useState("filter");
  const [sortOrder, setSortOrder] = useState("source");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [readerSettingsOpen, setReaderSettingsOpen] = useState(false);
  const openTaskRef = useRef<TaskHandle<number> | null>(null);
  const initialFilters = useMemo<SourceFilterValues>(
    () => (plugin?.filters ? readSourceFilters(plugin, plugin.filters) : {}),
    [plugin],
  );
  const [pendingFilters, setPendingFilters] =
    useState<SourceFilterValues>(initialFilters);
  const [activeFilters, setActiveFilters] =
    useState<SourceFilterValues>(initialFilters);
  const [filterOwner, setFilterOwner] = useState<Plugin | undefined>(plugin);

  useEffect(() => {
    setPendingFilters(initialFilters);
    setActiveFilters(initialFilters);
    setFilterOwner(plugin);
  }, [initialFilters, plugin]);

  useEffect(() => {
    setSearch(query);
    setSubmittedSearch(query);
    setSearchOpen(query.trim().length > 0);
  }, [query]);

  const trimmedSearch = submittedSearch.trim();
  const isKeywordMode = trimmedSearch.length > 0;
  const popularModeLabel = t("source.popular");
  const activeFilterScope = JSON.stringify(activeFilters);
  const listingScopeKey = [
    isKeywordMode ? "keyword" : "filters",
    isKeywordMode ? trimmedSearch : "",
    isKeywordMode ? "" : activeFilterScope,
    pluginId,
  ].join("|");

  const lastKey = useRef(listingScopeKey);
  useEffect(() => {
    if (listingScopeKey !== lastKey.current) {
      lastKey.current = listingScopeKey;
      setPage(1);
      setLoadedPages([]);
    }
  }, [listingScopeKey]);

  const listing = useQuery({
    meta: { errorPresentation: "inline" },
    enabled: canLoadSourceListing(plugin, filterOwner, pluginId, !vpnBlockingListing),
    // Source failures (blocked sites, parser errors) are not transient, and
    // the default three retries only delay the visible error by ~7 seconds.
    retry: false,
    queryKey: [
      "plugin",
      "source",
      pluginId,
      listingScopeKey,
      page,
    ] as const,
    queryFn: async ({ signal }) => {
      if (!plugin) {
        return {
          items: [],
          page,
          scopeKey: listingScopeKey,
        } satisfies ListingPage;
      }
      const title = isKeywordMode
        ? t("tasks.task.sourceSearch", {
            query: trimmedSearch,
            source: plugin.name,
          })
        : t("tasks.task.sourceList", {
            mode: popularModeLabel,
            source: plugin.name,
          });
      const items = await fetchSourceListing(
        isKeywordMode
          ? {
              mode: "search",
              plugin,
              query: trimmedSearch,
              page,
              title,
            }
          : {
              mode: "popular",
              plugin,
              page,
              filterScope: activeFilterScope,
              filters: activeFilters,
              title,
            },
        signal,
      );
      return { items, page, scopeKey: listingScopeKey };
    },
  });

  const openSite = useCallback((): void => {
    if (!plugin) return;
    openPluginSite(plugin, t("tasks.task.openSite", { source: plugin.name }));
  }, [plugin, t]);

  const openNetworkSettings = useCallback((): void => {
    void navigate({ to: "/settings", search: { section: "network" } });
  }, [navigate]);

  const retryPluginVpn = useCallback((): void => {
    requestPluginVpnRecovery();
    void vpnStatusQuery.refetch();
  }, [vpnStatusQuery]);

  useEffect(() => {
    const data = listing.data;
    if (!data || data.page !== page || data.scopeKey !== listingScopeKey) {
      return;
    }
    setLoadedPages((prev) => {
      const next =
        data.page === 1
          ? [data]
          : [...prev.filter((entry) => entry.page !== data.page), data];
      return next.sort((a, b) => a.page - b.page);
    });
  }, [listing.data, listingScopeKey, page]);

  const visiblePages = useMemo<ListingPage[]>(() => {
    if (loadedPages.length > 0 && loadedPages[0]?.scopeKey === listingScopeKey) {
      return loadedPages;
    }
    if (
      listing.data &&
      listing.data.page === 1 &&
      listing.data.scopeKey === listingScopeKey
    ) {
      return [listing.data];
    }
    return [];
  }, [listing.data, listingScopeKey, loadedPages]);

  const accumulatedNovels = useMemo<AccumulatedNovel[]>(
    () => {
      const novels = visiblePages.flatMap(entry => entry.items.map((item, index) => ({
        item,
        key: `${entry.scopeKey}:${entry.page}:${index}:${item.path}`,
      })));
      if (sortOrder === "source") return novels;
      const collator = new Intl.Collator(locale, { numeric: true });
      return novels.sort((a, b) => collator.compare(a.item.name, b.item.name) * (sortOrder === "asc" ? 1 : -1));
    },
    [locale, sortOrder, visiblePages],
  );
  const workCategoryTargets = useMemo(
    () =>
      plugin
        ? accumulatedNovels.map(({ item }) => ({
            pluginId: plugin.id,
            novelPath: item.path,
          }))
        : [],
    [accumulatedNovels, plugin],
  );
  const categoriesOf = useUserWorkCategories(workCategoryTargets, Boolean(plugin));

  const open = useMutation({
    meta: { errorPresentation: "inline" },
    mutationFn: async (item: NovelItem) => {
      if (!plugin) throw new Error(t("source.pluginNotLoaded"));
      const task = enqueueOpenNovelFromSourceTask({
        plugin,
        item,
        title: t("tasks.task.openNovel", { name: item.name }),
      });
      openTaskRef.current = task;
      const novelId = await task.promise;
      if (openTaskRef.current?.id !== task.id) {
        throw new DOMException("Task was cancelled.", "AbortError");
      }
      return novelId;
    },
    onError: () => {
      openTaskRef.current = null;
    },
    onSuccess: async (novelId) => {
      const task = openTaskRef.current;
      if (!task) return;
      await queryClient.invalidateQueries({ queryKey: ["novel"] });
      if (openTaskRef.current?.id !== task.id) return;
      await navigate({ to: "/novel", search: { id: novelId } });
      if (openTaskRef.current?.id === task.id) {
        openTaskRef.current = null;
      }
    },
  });

  const cancelOpenNovel = useCallback((): boolean => {
    const task = openTaskRef.current;
    if (!task) return false;
    openTaskRef.current = null;
    taskScheduler.cancel(task.id);
    return true;
  }, []);

  const goBack = useCallback((): boolean => {
    if (cancelOpenNovel()) return true;

    void queryClient.cancelQueries({
      queryKey: ["plugin", "source", pluginId],
    });
    const target = findPreviousAppHistoryEntry(currentHref, ["/source"]);
    if (target) {
      trimAppNavigationHistoryTo(target);
      window.history.go(-target.steps);
      return true;
    }

    void navigate({
      to: "/browse",
      search: { q: "", tab: "search" },
      replace: true,
    });
    return true;
  }, [cancelOpenNovel, currentHref, navigate, pluginId, queryClient]);

  usePageBackNavigation(goBack);

  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    setSearch("");
    setSubmittedSearch("");
  }, []);

  const selectableNovels = useMemo(
    () => accumulatedNovels.map((entry) => entry.item),
    [accumulatedNovels],
  );
  const novelKey = useCallback((item: NovelItem) => item.path, []);
  const selection = useCatalogSelection({
    active: Boolean(plugin),
    items: selectableNovels,
    keyOf: novelKey,
    scopeKey: listingScopeKey,
  });

  useEffect(
    () => () => {
      cancelOpenNovel();
    },
    [cancelOpenNovel],
  );

  if (!plugin && installed.isLoading) {
    return (
      <>
        <PageHeader onBack={goBack} />
        <PageFrame size="wide">
          <CoverGridSkeleton
            displayMode={displayMode}
            label={t("common.loading")}
            novelsPerRow={novelsPerRow}
          />
        </PageFrame>
      </>
    );
  }

  if (!plugin) {
    return (
      <>
        <PageHeader onBack={goBack} />
        <PageFrame>
          <StateView
            action={{ label: t("common.back"), onClick: () => void goBack() }}
            color={installed.error ? "danger" : "warn"}
            details={
              installed.error
                ? { content: describeError(installed.error), label: t("common.details") }
                : undefined
            }
            title={t("source.pluginNotLoaded")}
            message={t("source.pluginNotLoadedMessage", { id: pluginId })}
          />
        </PageFrame>
      </>
    );
  }

  const sourceFilters = plugin.filters;
  const hasFilters = !!sourceFilters && Object.keys(sourceFilters).length > 0;
  const activeFilterCount = countActiveFilters(activeFilters);
  const hasNextPage =
    !listing.isFetching &&
    !!listing.data &&
    listing.data.page === page &&
    listing.data.scopeKey === listingScopeKey &&
    listing.data.items.length > 0;
  const showLoadMoreButton = hasNextPage || (listing.isFetching && page > 1);
  const loadNextPage = () => setPage((current) => current + 1);
  const activeFilterLabels =
    !isKeywordMode && sourceFilters
      ? getActiveFilterLabels(sourceFilters, activeFilters)
      : [];
  const currentPage =
    listing.data?.scopeKey === listingScopeKey ? listing.data : undefined;
  const noResults =
    !listing.isFetching &&
    accumulatedNovels.length === 0 &&
    currentPage?.page === 1 &&
    currentPage.items.length === 0;
  const firstPageLoading =
    accumulatedNovels.length === 0 && !vpnNotice && !listing.error && !noResults;
  const listingErrorIsVpn = isPluginVpnUnavailableError(listing.error);
  const renderVpnStateView = (notice: SourcePluginVpnNotice) => (
    <StateView
      action={{
        label: t("settings.data.pluginVpn.toast.openNetworkSettings"),
        onClick: openNetworkSettings,
      }}
      color={notice.color}
      details={
        notice.details
          ? { content: notice.details, label: t("common.details") }
          : undefined
      }
      message={notice.message}
      secondaryAction={
        notice.retryable
          ? { label: t("common.retry"), onClick: retryPluginVpn }
          : undefined
      }
      title={notice.title}
    />
  );

  const applyFilters = (filters: SourceFilterValues) => {
    closeSearch();
    setActiveFilters(filters);
    writeSourceFilters(plugin, filters);
  };
  const removeFilter = (key: string) => {
    if (!sourceFilters) return;
    const empty = emptySourceFilterValues(sourceFilters)[key];
    if (!empty) return;
    applyFilters({ ...activeFilters, [key]: empty });
  };
  const overflowItems: OverflowMenuItem[] = [
    { label: t("common.openSite"), onClick: openSite },
    ...(hasPluginInputs(plugin)
      ? [{ label: t("source.sourceSettings"), onClick: () => setSettingsOpen(true) }]
      : []),
    {
      label: t("source.readerSettings"),
      onClick: () => setReaderSettingsOpen(true),
    },
  ];

  const selectedItems = [...selection.selected.values()];
  const newSelectedItems = selectedItems.filter(
    (item) => !isInLibrary(plugin.id, item.path),
  );
  const addSelectedToLibrary = () => {
    if (newSelectedItems.length === 0) return;
    quickAdd.addMany(
      newSelectedItems.map((item) => ({ kind: "source", item, plugin })),
    );
    selection.exit();
  };

  return (
    <div className="norea-source-page">
      {open.isPending ? (
        <BlockingLoadingOverlay
          cancelLabel={t("common.cancel")}
          label={t("globalSearch.openingNovel")}
          onCancel={cancelOpenNovel}
        >
          <SourceAccessNotice active sourceId={plugin.id} sourceName={plugin.name} />
        </BlockingLoadingOverlay>
      ) : null}
      {selection.selectionMode ? (
        <SelectionBar
          actions={
            <SelectionAction
              disabled={newSelectedItems.length === 0}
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
          selectAllDisabled={selectableNovels.length === 0}
          selectAllPending={false}
        />
      ) : (
      <PageHeader
        actions={
          <>
            {searchOpen ? null : (
              <IconButton
                label={t("source.searchPlaceholder", { name: plugin.name })}
                onClick={() => setSearchOpen(true)}
                size="lg"
              >
                <SearchIcon />
              </IconButton>
            )}
            <Indicator disabled={!activeFilterCount || isKeywordMode} label={activeFilterCount} offset={6} size={16}>
              <IconButton
                aria-expanded={filterSheetOpen}
                aria-haspopup="dialog"
                label={activeFilterCount && !isKeywordMode
                  ? t("library.viewOptions.active", { count: activeFilterCount })
                  : t("library.viewOptions.title")}
                onClick={() => {
                  setPendingFilters(activeFilters);
                  setOptionsTab(hasFilters && !isKeywordMode ? "filter" : "sort");
                  setFilterSheetOpen(true);
                }}
                size="lg"
              >
                <ViewOptionsIcon />
              </IconButton>
            </Indicator>
            <IconButton
              disabled={accumulatedNovels.length === 0}
              label={t("library.selection.start")}
              onClick={() => selection.enter()}
              size="lg"
            >
              <SelectIcon />
            </IconButton>
            <OverflowMenu items={overflowItems} label={t("common.more")} />
          </>
        }
        onBack={goBack}
        title={plugin.name}
      >
        {searchOpen ? (
          <form
            className="norea-source-search"
            onSubmit={(event) => {
              event.preventDefault();
              setSubmittedSearch(search.trim());
            }}
            role="search"
          >
            <TextInput
              aria-label={t("source.searchPlaceholder", { name: plugin.name })}
              autoFocus
              leftSection={<SearchIcon size="1.125rem" />}
              onChange={(event) => setSearch(event.currentTarget.value)}
              placeholder={t("source.searchPlaceholder", { name: plugin.name })}
              rightSection={
                <ActionIcon
                  aria-label={t("source.closeSearch")}
                  onClick={closeSearch}
                  variant="subtle"
                >
                  <CloseIcon size="1.125rem" />
                </ActionIcon>
              }
              type="search"
              value={search}
            />
          </form>
        ) : null}
      </PageHeader>
      )}

      {activeFilterLabels.length > 0 ? (
        <div
          aria-label={t("source.appliedFilters")}
          className="norea-source-applied-filters"
          role="group"
        >
          {activeFilterLabels.map((filter) => (
            <ChipButton
              aria-label={t("source.removeFilter", { filter: filter.label })}
              className="norea-source-applied-filter"
              key={filter.key}
              onClick={() => removeFilter(filter.key)}
              tone="accent"
              trailingIcon={<CloseIcon />}
            >
              {filter.label}
            </ChipButton>
          ))}
          {sourceFilters ? (
            <ChipButton
              className="norea-source-applied-filter"
              onClick={() => applyFilters(emptySourceFilterValues(sourceFilters))}
            >
              {t("common.clear")}
            </ChipButton>
          ) : null}
        </div>
      ) : null}

      <PageFrame className="norea-source-frame" size="wide">
        <SourceAccessNotice active sourceId={plugin.id} sourceName={plugin.name} />
        {vpnNotice && accumulatedNovels.length > 0 ? renderVpnStateView(vpnNotice) : null}
        {vpnNotice && accumulatedNovels.length === 0 ? (
          renderVpnStateView(vpnNotice)
        ) : firstPageLoading ? (
          <CoverGridSkeleton
            displayMode={displayMode}
            label={
              isKeywordMode
                ? t("source.searching", { name: plugin.name, query: trimmedSearch })
                : t("source.loadingMode", { mode: popularModeLabel })
            }
            novelsPerRow={novelsPerRow}
          />
        ) : listing.error && accumulatedNovels.length === 0 ? (
          listingErrorIsVpn ? (
            <StateView
              action={{
                label: t("settings.data.pluginVpn.toast.openNetworkSettings"),
                onClick: openNetworkSettings,
              }}
              color="danger"
              details={{ content: describeError(listing.error), label: t("common.details") }}
              message={t("source.vpnFailedMessage")}
              secondaryAction={{ label: t("common.retry"), onClick: () => void listing.refetch() }}
              title={t("source.vpnUnavailableTitle")}
            />
          ) : (
            <StateView
              action={{ label: t("common.retry"), onClick: () => void listing.refetch() }}
              color="danger"
              details={{ content: describeError(listing.error), label: t("common.details") }}
              secondaryAction={{ label: t("common.openSite"), onClick: openSite }}
              title={t("source.error")}
            />
          )
        ) : noResults ? (
          <StateView title={t("source.noResults")} />
        ) : (
          <>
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
              {accumulatedNovels.map(({ item, key }) => (
                <SourceNovelButton
                  categories={categoriesOf(plugin.id, item.path)}
                  displayMode={displayMode}
                  item={item}
                  key={key}
                  onOpen={(novel) => {
                    if (!open.isPending) open.mutate(novel);
                  }}
                  plugin={plugin}
                  selection={{
                    onSelect: () => selection.toggle(item),
                    selected: selection.selected.has(item.path),
                    selectionMode: selection.selectionMode,
                  }}
                  status={{
                    disabled: open.isPending,
                    inLibrary: isInLibrary(plugin.id, item.path),
                    pending: quickAdd.isPending({ kind: "source", item, plugin }),
                  }}
                />
              ))}
            </div>
            <NearEndSentinel
              className="norea-source-near-end"
              enabled={hasNextPage && !listing.error && !vpnBlockingListing}
              onNearEnd={loadNextPage}
            />
            {listing.error && !(vpnNotice && listingErrorIsVpn) ? (
              listingErrorIsVpn ? (
                <StateView
                  action={{
                    label: t("settings.data.pluginVpn.toast.openNetworkSettings"),
                    onClick: openNetworkSettings,
                  }}
                  color="danger"
                  details={{ content: describeError(listing.error), label: t("common.details") }}
                  message={t("source.vpnFailedMessage")}
                  secondaryAction={{ label: t("common.retry"), onClick: () => void listing.refetch() }}
                  title={t("source.vpnUnavailableTitle")}
                />
              ) : (
                <StateView
                  action={{ label: t("common.retry"), onClick: () => void listing.refetch() }}
                  color="danger"
                  details={{ content: describeError(listing.error), label: t("common.details") }}
                  secondaryAction={{ label: t("common.openSite"), onClick: openSite }}
                  title={t("source.error")}
                />
              )
            ) : showLoadMoreButton ? (
              <Button
                className="norea-source-load-more"
                disabled={!hasNextPage || vpnBlockingListing}
                loading={listing.isFetching && page > 1}
                onClick={loadNextPage}
                variant="default"
              >
                {t("common.loadMore")}
              </Button>
            ) : null}
          </>
        )}

        {open.error && !isAbortError(open.error) ? (
          <StateView
            color="danger"
            details={{ content: describeError(open.error), label: t("common.details") }}
            title={t("common.openFailed")}
          />
        ) : null}
      </PageFrame>

      <ResponsiveSheet
        className="norea-library-view-options norea-sheet--tabbed"
        fullScreenOnPhone={!!sourceFilters && countTextFilters(sourceFilters) > MAX_SHEET_TEXT_FILTERS}
        opened={filterSheetOpen}
        onClose={() => setFilterSheetOpen(false)}
        title={t("library.viewOptions.title")}
        footer={sourceFilters && optionsTab === "filter" && !isKeywordMode &&
          <Group justify="space-between">
            <Button
              variant="subtle"
              onClick={() => setPendingFilters(emptySourceFilterValues(sourceFilters))}
            >
              {t("common.reset")}
            </Button>
            <Group gap="xs">
              <Button variant="default" onClick={() => setFilterSheetOpen(false)}>
                {t("common.cancel")}
              </Button>
              <Button
                onClick={() => {
                  applyFilters(pendingFilters);
                  setFilterSheetOpen(false);
                }}
              >
                {t("common.apply")}
              </Button>
            </Group>
          </Group>
        }
      >
        <Tabs value={optionsTab} onChange={value => value && setOptionsTab(value)} keepMounted={false}>
          <Tabs.List>
            {hasFilters && !isKeywordMode && <Tabs.Tab value="filter">{t("library.viewOptions.filter")}</Tabs.Tab>}
            <Tabs.Tab value="sort">{t("library.viewOptions.sort")}</Tabs.Tab>
            <Tabs.Tab value="display">{t("library.viewOptions.display")}</Tabs.Tab>
          </Tabs.List>
          {sourceFilters && !isKeywordMode && <Tabs.Panel value="filter" pt="md">
            <PluginFilters schema={sourceFilters} values={pendingFilters} onChange={setPendingFilters} />
          </Tabs.Panel>}
          <Tabs.Panel value="sort" pt="md">
            <Radio.Group label={t("source.sortLoaded")} value={sortOrder} onChange={setSortOrder}>
              <Stack className="norea-source-option-list" gap={0}>
                <Radio value="source" label={t("source.sortOriginal")} />
                <Radio value="asc" label={t("source.sortTitleAsc")} />
                <Radio value="desc" label={t("source.sortTitleDesc")} />
              </Stack>
            </Radio.Group>
          </Tabs.Panel>
          <Tabs.Panel value="display" pt="md"><SourceDisplayOptions /></Tabs.Panel>
        </Tabs>
      </ResponsiveSheet>
      <PluginSettingsDialog
        onClose={() => setSettingsOpen(false)}
        onSaved={() => void listing.refetch()}
        plugin={settingsOpen ? plugin : null}
      />
      {quickAdd.categorySheet}
      <ResponsiveSheet
        desktopVariant="side"
        fullScreenOnPhone
        opened={readerSettingsOpen}
        onClose={() => setReaderSettingsOpen(false)}
        title={t("readerSettings.source.title", { name: plugin.name })}
      >
        <ReaderSettingsPanel
          target={{
            kind: "source",
            sourceId: plugin.id,
            label: plugin.name,
          }}
        />
      </ResponsiveSheet>
    </div>
  );
}
