import {
  deleteInstalledPlugin,
  listInstalledPlugins,
  upsertInstalledPlugin,
} from "../../db/queries/installed-plugin";
import {
  appFetchText,
  createPluginFetchShim,
} from "../http";
import type { ScraperExecutorId } from "../tasks/scraper-queue";
import { isRecord } from "../type-guards";
import { getPluginBaseUrl } from "./base-url";
import { assertPluginFilters } from "./filterTypes";
import {
  assertPluginInputSchema,
  clearPluginInputValues,
  setPluginInputValue,
} from "./inputs";
import {
  createLazyPluginProxy,
  createPluginRuntimeHandle,
  type PluginRuntimeHandle,
} from "./runtime";
import { loadPlugin } from "./sandbox";
import { createShimResolver } from "./shims";
import {
  CURRENT_PLUGIN_API_VERSION,
  isPluginInstallMode,
  type Plugin,
  type PluginInstallMode,
  type PluginItem,
} from "./types";

export class PluginValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PluginValidationError";
  }
}

export interface UninstallPluginResult {
  removed: boolean;
}

const REQUIRED_PLUGIN_METADATA_FIELDS = [
  "id",
  "name",
  "lang",
  "version",
] as const;

const REQUIRED_PLUGIN_METHOD_FIELDS = [
  "popularNovels",
  "parseNovel",
  "parseNovelSince",
  "getChapterAcquisitionPlan",
  "searchNovels",
  "getBaseUrl",
] as const;

const LOCAL_PLUGIN_LANGUAGE = "multi";

function readRequiredPluginString(
  value: unknown,
  field: string,
  sourceLabel: string,
): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new PluginValidationError(
      `Plugin ${sourceLabel} is missing required string field '${field}'.`,
    );
  }
  return value;
}

function readOptionalPluginString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== ""
    ? value
    : undefined;
}

function readOptionalPluginInstallMode(
  value: unknown,
  sourceLabel: string,
): PluginInstallMode | undefined {
  if (value === undefined) return undefined;
  if (isPluginInstallMode(value)) return value;
  throw new PluginValidationError(
    `Plugin ${sourceLabel} has unsupported installMode '${String(value)}'.`,
  );
}

function slugifyPluginInstanceId(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "source";
}

function assertPluginContract(plugin: Plugin, sourceLabel: string): void {
  const value = plugin as unknown as Record<string, unknown>;
  if (value.apiVersion !== CURRENT_PLUGIN_API_VERSION) {
    throw new PluginValidationError(
      `Plugin ${sourceLabel} must declare apiVersion '${CURRENT_PLUGIN_API_VERSION}'.`,
    );
  }
  for (const field of [...REQUIRED_PLUGIN_METADATA_FIELDS, "url"] as const) {
    readRequiredPluginString(value[field], field, sourceLabel);
  }
  if (typeof value.iconUrl !== "string") {
    throw new PluginValidationError(
      `Plugin ${sourceLabel} is missing required string field 'iconUrl'.`,
    );
  }
  readOptionalPluginInstallMode(value.installMode, sourceLabel);
  for (const field of REQUIRED_PLUGIN_METHOD_FIELDS) {
    if (typeof value[field] !== "function") {
      throw new PluginValidationError(
        `Plugin ${sourceLabel} is missing required function '${field}'.`,
      );
    }
  }
  try {
    assertPluginFilters(value.filters, sourceLabel);
    assertPluginInputSchema(value.pluginInputs, "pluginInputs", sourceLabel);
    assertPluginInputSchema(value.pluginSettings, "pluginSettings", sourceLabel);
  } catch (error) {
    if (error instanceof PluginValidationError) throw error;
    throw new PluginValidationError(
      error instanceof Error ? error.message : String(error),
    );
  }
}

function pluginItemFromLocalSource(
  plugin: Plugin,
  sourceUrl: string,
): PluginItem {
  const value = plugin as unknown as Record<string, unknown>;
  if (value.apiVersion !== CURRENT_PLUGIN_API_VERSION) {
    throw new PluginValidationError(
      `Plugin ${sourceUrl} must declare apiVersion '${CURRENT_PLUGIN_API_VERSION}'.`,
    );
  }
  return {
    id: readRequiredPluginString(value.id, "id", sourceUrl),
    name: readRequiredPluginString(value.name, "name", sourceUrl),
    lang: readOptionalPluginString(value.lang) ?? LOCAL_PLUGIN_LANGUAGE,
    version: readRequiredPluginString(value.version, "version", sourceUrl),
    url: sourceUrl,
    iconUrl: readOptionalPluginString(value.iconUrl) ?? "",
    installMode: readOptionalPluginInstallMode(value.installMode, sourceUrl),
    apiVersion: CURRENT_PLUGIN_API_VERSION,
  };
}

/**
 * Type-guard for repository index `PluginItem` entries. Drops malformed entries
 * or unsupported `apiVersion` / `installMode` values.
 */
export function isValidPluginItem(value: unknown): value is PluginItem {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === "string" &&
    value.id.trim() !== "" &&
    typeof value.name === "string" &&
    value.name.trim() !== "" &&
    typeof value.url === "string" &&
    value.url.trim() !== "" &&
    typeof value.lang === "string" &&
    value.lang.trim() !== "" &&
    typeof value.version === "string" &&
    value.version.trim() !== "" &&
    typeof value.iconUrl === "string" &&
    value.apiVersion === CURRENT_PLUGIN_API_VERSION &&
    (value.installMode === undefined || isPluginInstallMode(value.installMode))
  );
}

function withPluginMetadata(
  plugin: Plugin,
  item: PluginItem,
  options: { overrideIdentity?: boolean } = {},
): Plugin {
  const target = plugin as Plugin & Partial<PluginItem>;
  if (options.overrideIdentity) {
    target.id = item.id;
    target.name = item.name;
    target.lang = item.lang;
    target.version = item.version;
    target.url = item.url;
    target.iconUrl = item.iconUrl;
    target.installMode = item.installMode;
    return plugin;
  }

  target.id = typeof target.id === "string" ? target.id : item.id;
  target.name = typeof target.name === "string" ? target.name : item.name;
  target.lang = typeof target.lang === "string" ? target.lang : item.lang;
  target.version =
    typeof target.version === "string" ? target.version : item.version;
  target.url = typeof target.url === "string" ? target.url : item.url;
  target.iconUrl =
    typeof target.iconUrl === "string" ? target.iconUrl : item.iconUrl;
  target.installMode =
    readOptionalPluginInstallMode(target.installMode, item.url) ??
    item.installMode;
  return plugin;
}

function pluginItemFromPlugin(plugin: Plugin, sourceUrl: string): PluginItem {
  return {
    id: plugin.id,
    name: plugin.name,
    lang: plugin.lang,
    version: plugin.version,
    iconUrl: plugin.iconUrl,
    url: sourceUrl,
    installMode: plugin.installMode,
    apiVersion: plugin.apiVersion,
  };
}

/**
 * Whether an installed plugin id names a source instance created from the
 * multi-source template `item` (`<template id>:<slug>`).
 */
export function isPluginSourceInstanceOf(pluginId: string, item: PluginItem): boolean {
  return item.installMode === "multiSource" && pluginId.startsWith(`${item.id}:`);
}

export interface PluginInstanceInstallInput {
  name: string;
  inputs?: Record<string, string>;
}

export interface InstalledPluginMetadata extends PluginItem {
  sourceHash: string;
  loadedExecutors: ScraperExecutorId[];
}

/**
 * Manages installed plugins for the running session.
 *
 * Plugins are kept in memory and persisted to SQLite. App startup
 * rehydrates installed plugin metadata from the DB without hitting
 * the repository network path or evaluating plugin source.
 */
export class PluginManager {
  private readonly installed = new Map<string, Plugin>();
  private readonly runtimeHandles = new Map<string, PluginRuntimeHandle>();
  private readonly publishers = new Map<string, string | null>();
  private readonly installedAt = new Map<string, number>();
  private readonly pluginsLoadedListeners = new Set<
    (plugins: readonly Plugin[]) => void
  >();
  private installedLoadPromise: Promise<void> | null = null;

  subscribePluginsLoaded(
    listener: (plugins: readonly Plugin[]) => void,
  ): () => void {
    this.pluginsLoadedListeners.add(listener);
    return () => {
      this.pluginsLoadedListeners.delete(listener);
    };
  }

  private notifyPluginsLoaded(plugins: readonly Plugin[]): void {
    for (const listener of this.pluginsLoadedListeners) {
      listener(plugins);
    }
  }

  private compareInstalledIds(leftId: string, rightId: string): number {
    const installedOrder =
      (this.installedAt.get(rightId) ?? 0) -
      (this.installedAt.get(leftId) ?? 0);
    if (installedOrder !== 0) return installedOrder;
    return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
  }

  /**
   * Fetch a repository index URL and return the PluginItem[] list.
   * Drops malformed entries silently. Throws PluginValidationError
   * if the response isn't valid JSON or isn't an array.
   */
  async fetchRepository(
    repositoryUrl: string,
    signal?: AbortSignal,
  ): Promise<PluginItem[]> {
    const text = signal
      ? await appFetchText(repositoryUrl, { signal })
      : await appFetchText(repositoryUrl);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new PluginValidationError(
        `Repository ${repositoryUrl} returned invalid JSON: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    if (!Array.isArray(parsed)) {
      throw new PluginValidationError(
        `Repository ${repositoryUrl} did not return a JSON array.`,
      );
    }
    return parsed.filter(isValidPluginItem);
  }

  /**
   * Download `item.url`, sandbox-load it, register the result keyed
   * by the loaded plugin's `id`, and persist the source to DB so
   * the next app start rehydrates it without re-fetching. Throws if
   * the loaded plugin's `id` doesn't match `item.id`. `repositoryUrl` is the
   * repository whose index listed `item`; later updates come only from it.
   */
  async installPlugin(item: PluginItem, repositoryUrl: string | null): Promise<Plugin> {
    if (item.installMode === "multiSource") {
      throw new PluginValidationError(
        `Plugin '${item.id}' must be installed as a source instance.`,
      );
    }
    const source = await appFetchText(item.url);
    const plugin = this.loadRuntimePlugin(source, item, "immediate");
    if (plugin.id !== item.id) {
      throw new PluginValidationError(
        `Plugin id mismatch: repository index says '${item.id}', source says '${plugin.id}'.`,
      );
    }
    await this.registerInstalledPlugin(plugin, item.url, source, repositoryUrl);
    return plugin;
  }

  async installPluginInstance(
    item: PluginItem,
    input: PluginInstanceInstallInput,
    repositoryUrl: string | null,
  ): Promise<Plugin> {
    const name = input.name.trim();
    if (name === "") {
      throw new PluginValidationError("Source name is required.");
    }

    const source = await appFetchText(item.url);
    const provider = this.loadRuntimePlugin(source, item, "immediate");
    if (provider.id !== item.id) {
      throw new PluginValidationError(
        `Plugin id mismatch: repository index says '${item.id}', source says '${provider.id}'.`,
      );
    }

    const idHint = input.inputs?.repository ?? name;
    const instanceItem: PluginItem = {
      ...item,
      id: this.nextAvailablePluginId(
        `${item.id}:${slugifyPluginInstanceId(idHint)}`,
      ),
      name,
      installMode: "single",
    };
    const plugin = this.loadRuntimePlugin(source, instanceItem, "immediate", {
      overrideIdentity: true,
    });
    await this.registerInstalledPlugin(plugin, item.url, source, repositoryUrl);

    for (const [key, value] of Object.entries(input.inputs ?? {})) {
      setPluginInputValue(plugin.id, key, value);
    }

    return plugin;
  }

  /**
   * Install a local plugin source file. Repository-only metadata is
   * synthesized when absent, but the runtime methods must be present
   * before the plugin is persisted.
   */
  async installPluginFromSource(
    source: string,
    sourceUrl: string,
  ): Promise<Plugin> {
    const item = pluginItemFromLocalSource(
      loadPlugin(source, {
        resolveRequire: createShimResolver(
          sourceUrl,
          undefined,
          "immediate",
        ),
        fetch: createPluginFetchShim(
          undefined,
          sourceUrl,
          "immediate",
        ),
      }),
      sourceUrl,
    );
    if (item.installMode === "multiSource") {
      throw new PluginValidationError(
        `Plugin '${item.id}' must be installed as a source instance.`,
      );
    }
    const plugin = this.loadRuntimePlugin(source, item, "immediate");
    await this.registerInstalledPlugin(plugin, sourceUrl, source, null);
    return plugin;
  }

  private loadRuntimePlugin(
    source: string,
    item: PluginItem,
    executor: ScraperExecutorId,
    options: {
      overrideIdentity?: boolean;
      signal?: () => AbortSignal | undefined;
    } = {},
  ): Plugin {
    let plugin: Plugin | undefined;
    const baseUrl = () => {
      if (!plugin) {
        throw new PluginValidationError(
          `Plugin '${item.id}' accessed its base URL during module load.`,
        );
      }
      return getPluginBaseUrl(plugin);
    };
    plugin = withPluginMetadata(
      loadPlugin(source, {
        resolveRequire: options.signal
          ? createShimResolver(item.id, baseUrl, executor, options.signal)
          : createShimResolver(item.id, baseUrl, executor),
        fetch: options.signal
          ? createPluginFetchShim(baseUrl, item.id, executor, options.signal)
          : createPluginFetchShim(baseUrl, item.id, executor),
      }),
      item,
      options,
    );
    assertPluginContract(plugin, item.url);
    try {
      getPluginBaseUrl(plugin);
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : `Plugin '${item.id}' returned an invalid base URL.`;
      throw new PluginValidationError(message);
    }
    return plugin;
  }

  /**
   * Replace an installed plugin with the repository source `item` points at.
   * `item` is the plugin's own index entry, or the multi-source template an
   * installed source instance was created from; an instance keeps its id and
   * name. The new source is downloaded, compiled and validated, then stored,
   * and only then swapped in, so a failure at any step leaves the old plugin
   * running and stored. Plugin inputs and settings are keyed by id and stay.
   * `repositoryUrl` lists `item` and becomes the plugin's publisher, so
   * passing another repository is how the user switches publisher.
   */
  async updatePlugin(
    pluginId: string,
    item: PluginItem,
    repositoryUrl: string,
  ): Promise<Plugin> {
    const current = this.runtimeHandles.get(pluginId);
    if (!current) {
      throw new PluginValidationError(`Plugin '${pluginId}' is not installed.`);
    }
    const instance = isPluginSourceInstanceOf(pluginId, item);
    if (!instance && pluginId !== item.id) {
      throw new PluginValidationError(
        `Plugin '${pluginId}' cannot be updated from repository entry '${item.id}'.`,
      );
    }

    const source = await appFetchText(item.url);
    const provider = this.loadRuntimePlugin(source, item, "immediate");
    if (provider.id !== item.id) {
      throw new PluginValidationError(
        `Plugin id mismatch: repository index says '${item.id}', source says '${provider.id}'.`,
      );
    }
    const plugin = instance
      ? this.loadRuntimePlugin(
          source,
          { ...item, id: pluginId, name: current.item.name, installMode: "single" },
          "immediate",
          { overrideIdentity: true },
        )
      : provider;
    await this.registerInstalledPlugin(plugin, item.url, source, repositoryUrl);
    return plugin;
  }

  /** Stores the plugin first and swaps it in memory only once it is stored. */
  private async registerInstalledPlugin(
    plugin: Plugin,
    sourceUrl: string,
    source: string,
    repositoryUrl: string | null,
  ): Promise<void> {
    const item = pluginItemFromPlugin(plugin, sourceUrl);
    const handle = createPluginRuntimeHandle({
      item,
      source,
      initialRuntime: plugin,
      compiler: ({ executor, item, overrideIdentity, signal, source }) =>
        this.loadRuntimePlugin(source, item, executor, {
          overrideIdentity,
          signal,
        }),
    });
    await upsertInstalledPlugin({
      id: plugin.id,
      name: plugin.name,
      lang: plugin.lang,
      version: plugin.version,
      iconUrl: plugin.iconUrl,
      sourceUrl,
      sourceCode: source,
      repositoryUrl,
    });
    this.installed.set(plugin.id, plugin);
    this.runtimeHandles.set(plugin.id, handle);
    this.publishers.set(plugin.id, repositoryUrl);
    this.installedAt.set(plugin.id, Math.floor(Date.now() / 1000));
    this.notifyPluginsLoaded([plugin]);
  }

  /**
   * Rehydrate every previously-installed plugin from the DB as metadata-backed
   * lazy handles. Stored source compiles only when a runtime method is used.
   */
  async loadInstalledFromDb(): Promise<void> {
    if (this.installedLoadPromise) {
      return this.installedLoadPromise;
    }
    const load = this.loadInstalledFromDbOnce().catch((error) => {
      this.installedLoadPromise = null;
      throw error;
    });
    this.installedLoadPromise = load;
    return load;
  }

  async reloadInstalledFromDb(): Promise<void> {
    this.installedLoadPromise = null;
    this.installed.clear();
    this.runtimeHandles.clear();
    this.publishers.clear();
    this.installedAt.clear();
    await this.loadInstalledFromDb();
  }

  private async loadInstalledFromDbOnce(): Promise<void> {
    const rows = await listInstalledPlugins();
    for (const row of rows) {
      try {
        const item: PluginItem = {
          id: readRequiredPluginString(row.id, "id", row.sourceUrl),
          name: readRequiredPluginString(row.name, "name", row.sourceUrl),
          lang: readRequiredPluginString(row.lang, "lang", row.sourceUrl),
          version: readRequiredPluginString(
            row.version,
            "version",
            row.sourceUrl,
          ),
          iconUrl: typeof row.iconUrl === "string" ? row.iconUrl : "",
          url: readRequiredPluginString(
            row.sourceUrl,
            "url",
            row.sourceUrl,
          ),
          apiVersion: CURRENT_PLUGIN_API_VERSION,
        };
        const handle = createPluginRuntimeHandle({
          item,
          source: row.sourceCode,
          compiler: ({ executor, item, overrideIdentity, signal, source }) =>
            this.loadRuntimePlugin(source, item, executor, {
              overrideIdentity,
              signal,
            }),
        });
        this.runtimeHandles.set(row.id, handle);
        this.installed.set(row.id, createLazyPluginProxy(handle));
        this.publishers.set(row.id, row.repositoryUrl);
        this.installedAt.set(row.id, row.installedAt);
      } catch (error) {
        console.warn(
          `[PluginManager] failed to reload '${row.id}' from DB:`,
          error,
        );
      }
    }
    this.notifyPluginsLoaded(this.list());
  }

  /**
   * The repository an installed plugin was installed or last updated from;
   * null for local files and installs whose publisher is unknown.
   */
  getPluginRepositoryUrl(id: string): string | null {
    return this.publishers.get(id) ?? null;
  }

  getPlugin(id: string): Plugin | undefined {
    return this.installed.get(id);
  }

  getInstalledPluginMetadata(id: string): InstalledPluginMetadata | undefined {
    const handle = this.runtimeHandles.get(id);
    if (!handle) return undefined;
    return {
      ...handle.item,
      sourceHash: handle.sourceHash,
      loadedExecutors: handle.loadedExecutors(),
    };
  }

  listInstalledPluginMetadata(): InstalledPluginMetadata[] {
    return [...this.runtimeHandles.values()]
      .sort((left, right) =>
        this.compareInstalledIds(left.item.id, right.item.id),
      )
      .map((handle) => ({
        ...handle.item,
        sourceHash: handle.sourceHash,
        loadedExecutors: handle.loadedExecutors(),
      }));
  }

  getPluginForExecutor(
    id: string,
    executor: ScraperExecutorId,
    signal?: AbortSignal,
  ): Plugin {
    const base = this.installed.get(id);
    if (!base) {
      throw new PluginValidationError(`Plugin '${id}' is not installed.`);
    }
    if (executor === "immediate" && !signal) return base;

    return this.runtimeHandles.get(id)?.getRuntime(executor, signal) ?? base;
  }

  /** Releases a single plugin's cached runtime on `executor` (for example after a timeout). */
  releasePluginExecutorRuntime(id: string, executor: ScraperExecutorId): void {
    this.runtimeHandles.get(id)?.releaseRuntime(executor);
  }

  /** Releases cached runtimes after the executor's tasks and browser have been cleaned up. */
  releaseExecutorRuntimes(executor: ScraperExecutorId): void {
    for (const handle of this.runtimeHandles.values()) handle.releaseRuntime(executor);
  }

  async uninstallPlugin(id: string): Promise<UninstallPluginResult> {
    if (!this.installed.has(id)) return { removed: false };
    try {
      await deleteInstalledPlugin(id);
    } catch (error) {
      throw new Error(
        `Failed to delete installed plugin '${id}' during uninstall.`,
        { cause: error },
      );
    }
    this.installed.delete(id);
    this.runtimeHandles.delete(id);
    this.publishers.delete(id);
    this.installedAt.delete(id);
    clearPluginInputValues(id);
    return { removed: true };
  }

  list(): Plugin[] {
    return [...this.installed.values()].sort((left, right) =>
      this.compareInstalledIds(left.id, right.id),
    );
  }

  has(id: string): boolean {
    return this.installed.has(id);
  }

  size(): number {
    return this.installed.size;
  }

  private nextAvailablePluginId(baseId: string): string {
    if (!this.installed.has(baseId)) return baseId;
    for (let index = 2; ; index += 1) {
      const candidate = `${baseId}-${index}`;
      if (!this.installed.has(candidate)) return candidate;
    }
  }
}

/** Process-global singleton for the running session. */
export const pluginManager = new PluginManager();
