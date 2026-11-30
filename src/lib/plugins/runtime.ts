import type { ScraperExecutorId } from "../tasks/scraper-queue";
import { assertNovelItems } from "./return-contracts";
import type {
  ChapterAcquisitionPlan,
  ChapterResource,
  NovelItem,
  Plugin,
  PluginItem,
  PluginPopularOptions,
  SourceNovel,
  SourcePage,
} from "./types";

export interface PluginRuntimeCompileRequest {
  source: string;
  item: PluginItem;
  executor: ScraperExecutorId;
  overrideIdentity?: boolean;
  signal?: () => AbortSignal | undefined;
}

export type PluginRuntimeCompiler = (
  request: PluginRuntimeCompileRequest,
) => Plugin;

export interface PluginRuntimeHandle {
  readonly item: PluginItem;
  readonly sourceHash: string;
  getRuntime(executor: ScraperExecutorId, signal?: AbortSignal): Plugin;
  releaseRuntime(executor: ScraperExecutorId): void;
  loadedExecutors(): ScraperExecutorId[];
}

export interface PluginRuntimeHandleOptions {
  item: PluginItem;
  source: string;
  compiler: PluginRuntimeCompiler;
  initialRuntime?: Plugin;
}

export function hashPluginSource(source: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < source.length; index += 1) {
    hash ^= source.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

const wrappedRuntimes = new WeakSet<Plugin>();

function wrapRuntimeMethods(plugin: Plugin): Plugin {
  if (wrappedRuntimes.has(plugin)) return plugin;
  const popularNovels = plugin.popularNovels;
  const searchNovels = plugin.searchNovels;
  plugin.popularNovels = async (
    pageNo: number,
    options?: PluginPopularOptions,
  ): Promise<NovelItem[]> =>
    assertNovelItems(
      plugin.id,
      "popularNovels",
      await popularNovels.call(plugin, pageNo, options),
    );
  plugin.searchNovels = async (
    searchTerm: string,
    pageNo: number,
  ): Promise<NovelItem[]> =>
    assertNovelItems(
      plugin.id,
      "searchNovels",
      await searchNovels.call(plugin, searchTerm, pageNo),
    );
  wrappedRuntimes.add(plugin);
  return plugin;
}

interface CachedRuntimeEntry {
  runtime: Plugin;
  signalHolder?: { current?: AbortSignal };
}

export function createPluginRuntimeHandle({
  compiler,
  initialRuntime,
  item,
  source,
}: PluginRuntimeHandleOptions): PluginRuntimeHandle {
  const runtimes = new Map<ScraperExecutorId, CachedRuntimeEntry>();
  if (initialRuntime) {
    runtimes.set("immediate", { runtime: wrapRuntimeMethods(initialRuntime) });
  }

  return {
    item,
    sourceHash: hashPluginSource(source),
    getRuntime(executor, signal) {
      const cached = runtimes.get(executor);
      if (cached) {
        if (cached.signalHolder) {
          cached.signalHolder.current = signal;
          return cached.runtime;
        }
        if (signal === undefined) {
          return cached.runtime;
        }
      }

      const signalHolder =
        signal !== undefined
          ? ({ current: signal } as { current?: AbortSignal })
          : undefined;
      const runtime = wrapRuntimeMethods(
        compiler({
          source,
          item,
          executor,
          overrideIdentity: true,
          ...(signalHolder ? { signal: () => signalHolder.current } : {}),
        }),
      );
      runtimes.set(executor, { runtime, signalHolder });
      return runtime;
    },
    releaseRuntime(executor) {
      runtimes.delete(executor);
    },
    loadedExecutors() {
      return [...runtimes.keys()];
    },
  };
}

function immediateRuntime(handle: PluginRuntimeHandle): Plugin {
  return handle.getRuntime("immediate");
}

function bindOptionalMethod<
  TArgs extends unknown[],
  TResult,
>(
  handle: PluginRuntimeHandle,
  select: (plugin: Plugin) => ((...args: TArgs) => TResult) | undefined,
): ((...args: TArgs) => TResult) | undefined {
  const plugin = immediateRuntime(handle);
  const method = select(plugin);
  return method ? method.bind(plugin) : undefined;
}

export function createLazyPluginProxy(
  handle: PluginRuntimeHandle,
): Plugin {
  const plugin = {
    ...handle.item,
    getBaseUrl: () => immediateRuntime(handle).getBaseUrl(),
    popularNovels: async (
      pageNo: number,
      options?: PluginPopularOptions,
    ): Promise<NovelItem[]> => {
      const runtime = immediateRuntime(handle);
      return assertNovelItems(
        runtime.id,
        "popularNovels",
        await runtime.popularNovels(pageNo, options),
      );
    },
    parseNovel: async (novelPath: string): Promise<SourceNovel> => {
      const runtime = immediateRuntime(handle);
      return runtime.parseNovel(novelPath);
    },
    parseNovelSince: async (
      novelPath: string,
      sinceChapterNumber: number,
    ): Promise<SourceNovel> => {
      const runtime = immediateRuntime(handle);
      return runtime.parseNovelSince(novelPath, sinceChapterNumber);
    },
    getChapterAcquisitionPlan: (
      chapterPath,
      contentType,
    ): ChapterAcquisitionPlan => {
      const runtime = immediateRuntime(handle);
      return runtime.getChapterAcquisitionPlan(chapterPath, contentType);
    },
    searchNovels: async (
      searchTerm: string,
      pageNo: number,
    ): Promise<NovelItem[]> => {
      const runtime = immediateRuntime(handle);
      return assertNovelItems(
        runtime.id,
        "searchNovels",
        await runtime.searchNovels(searchTerm, pageNo),
      );
    },
  } satisfies Plugin;

  Object.defineProperties(plugin, {
    customJS: {
      get: () => immediateRuntime(handle).customJS,
    },
    customCSS: {
      get: () => immediateRuntime(handle).customCSS,
    },
    filters: {
      get: () => immediateRuntime(handle).filters,
    },
    hasUpdate: {
      get: () => immediateRuntime(handle).hasUpdate,
    },
    hasSettings: {
      get: () => immediateRuntime(handle).hasSettings,
    },
    imageRequestInit: {
      get: () => immediateRuntime(handle).imageRequestInit,
    },
    getChapterResource: {
      get: () =>
        bindOptionalMethod<
          Parameters<NonNullable<Plugin["getChapterResource"]>>,
          Promise<ChapterResource>
        >(
          handle,
          (runtime) => runtime.getChapterResource,
        ),
    },
    parsePage: {
      get: () =>
        bindOptionalMethod<[string, string], Promise<SourcePage>>(
          handle,
          (runtime) => runtime.parsePage,
        ),
    },
    pluginInputs: {
      get: () => immediateRuntime(handle).pluginInputs,
    },
    pluginSettings: {
      get: () => immediateRuntime(handle).pluginSettings,
    },
    resolveUrl: {
      get: () =>
        bindOptionalMethod<[string, boolean?], string>(
          handle,
          (runtime) => runtime.resolveUrl,
        ),
    },
  });

  return plugin;
}
