import {
  listAllCachedRepoIndexes,
  setCachedRepoIndex,
  type RepositoryIndexCacheRow,
} from "../../db/queries/repo-index-cache";
import {
  addRepository,
  listRepositories,
  type PluginRepository,
} from "../../db/queries/repository";
import { isAbortError, throwIfAborted } from "../abort";
import { enqueueMainTask } from "../tasks/main-tasks";
import {
  isPluginSourceInstanceOf,
  isValidPluginItem,
  pluginManager,
} from "./manager";
import type { Plugin, PluginItem } from "./types";
import { comparePluginVersions } from "./version";

export interface AvailableEntry {
  item: PluginItem;
  repoUrl: string;
}

export interface RepoFetchFailure {
  repoUrl: string;
  message: string;
}

export interface AvailableResult {
  entries: AvailableEntry[];
  failures: RepoFetchFailure[];
}

export interface PluginUpdate {
  /** The plugin's own index entry, or the template of a source instance. */
  item: PluginItem;
  plugin: Plugin;
  /** The repository listing `item`. */
  repoUrl: string;
}

/** The repository an installed plugin updates from; null when unknown. */
export type PluginPublisherLookup = (pluginId: string) => string | null;

export const installedPluginPublisher: PluginPublisherLookup = (pluginId) =>
  pluginManager.getPluginRepositoryUrl(pluginId);

export interface PluginUpdateOutcome {
  plugin: Plugin;
  error?: unknown;
}

export interface AddedRepository {
  /** False when the URL was already in the list. */
  added: boolean;
  items: PluginItem[];
}

export interface ApplyAutomaticExtensionUpdatesOptions {
  formatTaskTitle?: (plugin: Plugin) => string;
  onUpdated?: () => void;
}

export interface RefreshStaleRepositoryIndexesOptions {
  nowSeconds?: number;
  taskTitle?: string;
  onRefreshed?: (result: AvailableResult) => void;
}

const REPOSITORY_INDEX_MAX_AGE_SECONDS = 24 * 60 * 60;
const DEFAULT_REPOSITORY_INDEX_TASK_TITLE = "Repository index";
/** Maximum concurrent app-side repository JSON index fetches. */
export const REPOSITORY_FETCH_CONCURRENCY = 4;
let launchIndexRefresh: Promise<boolean> | null = null;

function debugRepositoryFlow(message: string, data?: unknown): void {
  console.debug("[browse:repository]", message, data);
}

async function listCachedRepoIndexMap(): Promise<
  Map<string, RepositoryIndexCacheRow>
> {
  const rows = await listAllCachedRepoIndexes();
  return new Map(rows.map((row) => [row.repoUrl, row]));
}

/**
 * Cache-first index loader over the enabled repositories, in priority order.
 * Without `forceRefresh`, each repository returns its cached items and only a
 * repository without a cache row is fetched once. `true` refetches every
 * repository and a repository URL refetches that one, overwriting the cache.
 */
export async function fetchAllAvailable(
  allRepos: readonly PluginRepository[],
  forceRefresh: boolean | string,
  signal?: AbortSignal,
): Promise<AvailableResult> {
  throwIfAborted(signal, "Repository index refresh cancelled.");
  const repos = allRepos.filter((repo) => repo.enabled);
  debugRepositoryFlow("available fetch start", {
    forceRefresh,
    repositoryCount: repos.length,
  });
  if (repos.length === 0) {
    debugRepositoryFlow("available fetch complete", {
      entryCount: 0,
      failureCount: 0,
    });
    return { entries: [], failures: [] };
  }

  const cachedByUrl =
    forceRefresh === true ? new Map<string, RepositoryIndexCacheRow>() : await listCachedRepoIndexMap();
  throwIfAborted(signal, "Repository index refresh cancelled.");

  const perRepoResults = new Array<{
    entries: AvailableEntry[];
    failure?: RepoFetchFailure;
  }>(repos.length);
  const pendingNetworkIndices: number[] = [];

  for (let index = 0; index < repos.length; index += 1) {
    const repo = repos[index]!;
    if (forceRefresh !== true && forceRefresh !== repo.url) {
      const cached = cachedByUrl.get(repo.url);
      debugRepositoryFlow(
        cached ? "available repo cache hit" : "available repo cache miss",
        {
          repoId: repo.id,
          repoUrl: repo.url,
        },
      );
      if (cached) {
        const items = cached.items.filter(isValidPluginItem);
        perRepoResults[index] = {
          entries: items.map((item) => ({ item, repoUrl: repo.url })),
        };
        continue;
      }
    }
    pendingNetworkIndices.push(index);
  }

  let nextPending = 0;
  let abortedError: unknown = null;
  const workerCount = Math.min(
    REPOSITORY_FETCH_CONCURRENCY,
    pendingNetworkIndices.length,
  );
  const worker = async () => {
    while (abortedError === null && nextPending < pendingNetworkIndices.length) {
      if (signal?.aborted) {
        abortedError =
          signal.reason ?? new DOMException("Task was cancelled.", "AbortError");
        return;
      }
      const repoIndex = pendingNetworkIndices[nextPending++]!;
      const repo = repos[repoIndex]!;
      try {
        const items = signal
          ? await pluginManager.fetchRepository(repo.url, signal)
          : await pluginManager.fetchRepository(repo.url);
        throwIfAborted(signal, "Repository index refresh cancelled.");
        await setCachedRepoIndex(repo.url, items);
        debugRepositoryFlow("available repo network fetch complete", {
          repoId: repo.id,
          repoUrl: repo.url,
          itemCount: items.length,
        });
        perRepoResults[repoIndex] = {
          entries: items.map((item) => ({ item, repoUrl: repo.url })),
        };
      } catch (error) {
        if (signal?.aborted || isAbortError(error)) {
          abortedError ??= error;
          return;
        }
        console.warn("[browse:repository] available repo failed", {
          repoId: repo.id,
          repoUrl: repo.url,
          error,
        });
        perRepoResults[repoIndex] = {
          entries: [],
          failure: {
            repoUrl: repo.url,
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
    }
  };
  await Promise.all(Array.from({ length: workerCount }, worker));
  if (abortedError !== null) throw abortedError;
  throwIfAborted(signal, "Repository index refresh cancelled.");

  const entries: AvailableEntry[] = [];
  const failures: RepoFetchFailure[] = [];
  for (const result of perRepoResults) {
    if (!result) continue;
    entries.push(...result.entries);
    if (result.failure) failures.push(result.failure);
  }
  debugRepositoryFlow("available fetch complete", {
    entryCount: entries.length,
    failureCount: failures.length,
  });
  return { entries, failures };
}

export async function listCachedAvailableEntries(): Promise<AvailableEntry[]> {
  const [repos, cachedByUrl] = await Promise.all([
    listRepositories(),
    listCachedRepoIndexMap(),
  ]);
  const entries: AvailableEntry[] = [];
  for (const repo of repos) {
    if (!repo.enabled) continue;
    const cached = cachedByUrl.get(repo.url);
    for (const item of cached?.items.filter(isValidPluginItem) ?? []) {
      entries.push({ item, repoUrl: repo.url });
    }
  }
  return entries;
}

/**
 * Fetches a repository index and, only once it is valid, appends the
 * repository to the list and caches the index.
 */
export async function addPluginRepository(url: string): Promise<AddedRepository> {
  const items = await pluginManager.fetchRepository(url);
  const rowsAffected = await addRepository({ url });
  await setCachedRepoIndex(url, items);
  return { added: rowsAffected > 0, items };
}

export function isMultiSourcePlugin(item: PluginItem): boolean {
  return item.installMode === "multiSource";
}

/**
 * The entry an installed plugin matches in one repository's listing: its own
 * entry, or, for a source instance (`<template id>:<slug>`), the multi-source
 * template it was created from.
 */
function repositoryEntryFor(
  plugin: Plugin,
  available: ReadonlyMap<string, PluginItem>,
): PluginItem | undefined {
  const own = available.get(plugin.id);
  if (own) return isMultiSourcePlugin(own) ? undefined : own;
  const separator = plugin.id.lastIndexOf(":");
  if (separator <= 0) return undefined;
  const template = available.get(plugin.id.slice(0, separator));
  return template && isPluginSourceInstanceOf(plugin.id, template)
    ? template
    : undefined;
}

function entriesByRepository(
  entries: readonly AvailableEntry[],
): Map<string, Map<string, PluginItem>> {
  const byRepository = new Map<string, Map<string, PluginItem>>();
  for (const { item, repoUrl } of entries) {
    const items = byRepository.get(repoUrl) ?? new Map<string, PluginItem>();
    if (!items.has(item.id)) items.set(item.id, item);
    byRepository.set(repoUrl, items);
  }
  return byRepository;
}

/**
 * Every repository listing that offers an installed plugin, in the order of
 * `entries` (repository priority).
 */
function offersFor(
  plugin: Plugin,
  byRepository: ReadonlyMap<string, ReadonlyMap<string, PluginItem>>,
): AvailableEntry[] {
  const offers: AvailableEntry[] = [];
  for (const [repoUrl, items] of byRepository) {
    const item = repositoryEntryFor(plugin, items);
    if (item) offers.push({ item, repoUrl });
  }
  return offers;
}

function pluginVersionMatches(
  installed: readonly Plugin[],
  entries: readonly AvailableEntry[],
  publisherOf: PluginPublisherLookup,
  relation: "newer" | "different",
): PluginUpdate[] {
  const byRepository = entriesByRepository(entries);
  return installed.flatMap((plugin) => {
    const publisher = publisherOf(plugin.id);
    const listing = publisher === null ? undefined : byRepository.get(publisher);
    const item = listing ? repositoryEntryFor(plugin, listing) : undefined;
    return item &&
      publisher !== null &&
      comparePluginVersions(item.version, plugin.version) === relation
      ? [{ item, plugin, repoUrl: publisher }]
      : [];
  });
}

/**
 * Installed plugins, source instances included, whose publishing repository
 * lists a strictly newer version. Other repositories never update a plugin,
 * and a plugin with an unknown publisher is never updated.
 */
export function findPluginUpdates(
  installed: readonly Plugin[],
  entries: readonly AvailableEntry[],
  publisherOf: PluginPublisherLookup,
): PluginUpdate[] {
  return pluginVersionMatches(installed, entries, publisherOf, "newer");
}

/**
 * Installed plugins whose publishing repository lists a lower version or one
 * that cannot be ordered. They are shown, never offered as updates.
 */
export function findDifferentPluginVersions(
  installed: readonly Plugin[],
  entries: readonly AvailableEntry[],
  publisherOf: PluginPublisherLookup,
): PluginUpdate[] {
  return pluginVersionMatches(installed, entries, publisherOf, "different");
}

/**
 * Other repositories that offer an installed plugin, by plugin id. For a
 * plugin with an unknown publisher every offer is listed so the user can
 * choose one; switching publisher is always an explicit action.
 */
export function findPublisherOffers(
  installed: readonly Plugin[],
  entries: readonly AvailableEntry[],
  publisherOf: PluginPublisherLookup,
): Map<string, AvailableEntry[]> {
  const byRepository = entriesByRepository(entries);
  const offers = new Map<string, AvailableEntry[]>();
  for (const plugin of installed) {
    const publisher = publisherOf(plugin.id);
    const others = offersFor(plugin, byRepository).filter(
      ({ repoUrl }) => repoUrl !== publisher,
    );
    if (others.length > 0) offers.set(plugin.id, others);
  }
  return offers;
}

/**
 * The installable catalog: one entry per plugin id, from the highest-priority
 * repository that lists it. `entries` arrive in repository priority order.
 */
export function mergeCatalogEntries(
  entries: readonly AvailableEntry[],
): AvailableEntry[] {
  const seen = new Set<string>();
  return entries.filter(({ item }) => {
    if (seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });
}

/**
 * Updates each plugin in turn and reports every outcome. A failed update
 * leaves that plugin as it was and does not stop the others.
 */
export async function updatePlugins(
  updates: readonly PluginUpdate[],
  update: (pluginUpdate: PluginUpdate) => Promise<unknown>,
): Promise<PluginUpdateOutcome[]> {
  const outcomes: PluginUpdateOutcome[] = [];
  for (const pluginUpdate of updates) {
    try {
      await update(pluginUpdate);
      outcomes.push({ plugin: pluginUpdate.plugin });
    } catch (error) {
      outcomes.push({ plugin: pluginUpdate.plugin, error });
    }
  }
  return outcomes;
}

/**
 * RD7 automatic updates: installs every strictly newer version that an
 * installed plugin's own publisher lists in the cached index. Unknown
 * publishers and other repositories never update a plugin. Each update runs
 * as its own task; one failure leaves that plugin as it was and the others
 * continue. Resolves the outcomes, empty when nothing was due.
 */
export async function applyAutomaticExtensionUpdates(
  options: ApplyAutomaticExtensionUpdatesOptions = {},
): Promise<PluginUpdateOutcome[]> {
  await pluginManager.loadInstalledFromDb();
  const due = findPluginUpdates(
    pluginManager.list(),
    await listCachedAvailableEntries(),
    installedPluginPublisher,
  );
  if (due.length === 0) return [];
  const formatTaskTitle = options.formatTaskTitle ?? ((plugin: Plugin) => plugin.name);
  const outcomes = await updatePlugins(due, ({ item, plugin, repoUrl }) =>
    enqueueMainTask({
      kind: "plugin.install",
      title: formatTaskTitle(plugin),
      subject: { pluginId: plugin.id, url: item.url },
      run: () => pluginManager.updatePlugin(plugin.id, item, repoUrl),
    }).promise,
  );
  options.onUpdated?.();
  return outcomes;
}

async function hasStaleRepositoryIndex(
  repos: readonly PluginRepository[],
  nowSeconds: number,
): Promise<boolean> {
  if (repos.length === 0) return false;
  const cachedByUrl = await listCachedRepoIndexMap();
  return repos.some((repo) => {
    const cached = cachedByUrl.get(repo.url);
    return !cached || nowSeconds - cached.fetchedAt >= REPOSITORY_INDEX_MAX_AGE_SECONDS;
  });
}

/**
 * Refetches the repository indexes at launch when any cached index is a day
 * old or missing, so the update counts stay current without a manual
 * refresh. Runs once per session; resolves whether a refresh ran.
 */
export function refreshStaleRepositoryIndexesAtLaunch(
  options: RefreshStaleRepositoryIndexesOptions = {},
): Promise<boolean> {
  const nowSeconds = options.nowSeconds ?? Date.now() / 1000;
  const taskTitle = options.taskTitle ?? DEFAULT_REPOSITORY_INDEX_TASK_TITLE;
  launchIndexRefresh ??= (async () => {
    const repos = (await listRepositories()).filter((repo) => repo.enabled);
    if (repos.length === 0 || !(await hasStaleRepositoryIndex(repos, nowSeconds))) {
      return false;
    }
    const result = await enqueueMainTask({
      kind: "repository.refreshIndex",
      title: taskTitle,
      run: (context) => fetchAllAvailable(repos, true, context?.signal),
    }).promise;
    options.onRefreshed?.(result);
    return true;
  })();
  return launchIndexRefresh;
}

export function resetLaunchRepositoryIndexRefreshForTests(): void {
  launchIndexRefresh = null;
}

export function hasPluginInputs(plugin: Plugin | null | undefined): boolean {
  if (!plugin) return false;
  return (
    Object.keys(plugin.pluginInputs ?? {}).length > 0 ||
    Object.keys(plugin.pluginSettings ?? {}).length > 0
  );
}

export function sortPluginsByName<T extends PluginItem>(plugins: readonly T[]): T[] {
  return [...plugins].sort(
    (a, b) =>
      (a.name ?? a.id).localeCompare(b.name ?? b.id) ||
      a.id.localeCompare(b.id),
  );
}
