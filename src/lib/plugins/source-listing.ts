import { taskScheduler, type TaskHandle } from "../tasks/scheduler";
import { enqueueSourceTask } from "../tasks/source-tasks";
import type { ScraperExecutorId } from "../tasks/scraper-queue";
import { pluginManager, type PluginManager } from "./manager";
import type { NovelItem, Plugin } from "./types";

type SourceListingPluginManager = Pick<PluginManager, "getPluginForExecutor">;

export type SourceListingRequest =
  | {
      mode: "search";
      plugin: Pick<Plugin, "getBaseUrl" | "id" | "name">;
      query: string;
      page: number;
      title: string;
      manager?: SourceListingPluginManager;
    }
  | {
      mode: "popular";
      plugin: Pick<Plugin, "getBaseUrl" | "id" | "name">;
      page: number;
      filterScope: string;
      filters: Record<string, unknown>;
      title: string;
      manager?: SourceListingPluginManager;
    };

export function enqueueSourceListingTask(
  request: SourceListingRequest,
): TaskHandle<NovelItem[]> {
  const manager = request.manager ?? pluginManager;
  const isSearch = request.mode === "search";
  return enqueueSourceTask<NovelItem[]>({
    plugin: request.plugin,
    kind: isSearch ? "source.search" : "source.listPopular",
    priority: "interactive",
    title: request.title,
    subject: {
      path: isSearch
        ? `keyword:${request.query}:${request.page}`
        : `popular:${request.page}`,
    },
    dedupeKey: isSearch
      ? `source.search:${request.plugin.id}:${request.query}:${request.page}`
      : `source.list:${request.plugin.id}:popular:${request.filterScope}:${request.page}`,
    run: async (context) => {
      const executor: ScraperExecutorId = context.executor ?? "immediate";
      const runtimePlugin = manager.getPluginForExecutor(
        request.plugin.id,
        executor,
      );
      if (isSearch) {
        return runtimePlugin.searchNovels(request.query, request.page);
      }
      return runtimePlugin.popularNovels(request.page, {
        showLatestNovels: false,
        filters: request.filters as never,
      });
    },
  });
}

export async function fetchSourceListing(
  request: SourceListingRequest,
  signal?: AbortSignal,
): Promise<NovelItem[]> {
  const task = enqueueSourceListingTask(request);
  const cancelTask = () => taskScheduler.cancel(task.id);
  signal?.addEventListener("abort", cancelTask, { once: true });
  if (signal?.aborted) cancelTask();
  try {
    return await task.promise;
  } finally {
    signal?.removeEventListener("abort", cancelTask);
  }
}
