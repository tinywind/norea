import { beforeEach, describe, expect, it, vi } from "vitest";
import { taskScheduler } from "../tasks/scheduler";
import { wrapRuntimeMethods } from "./runtime";
import { fetchSourceListing } from "./source-listing";
import type { NovelItem, Plugin } from "./types";

function makeWrappedPlugin(overrides: Partial<Plugin> = {}): Plugin {
  return wrapRuntimeMethods({
    apiVersion: "0.2",
    id: "demo",
    name: "Demo Source",
    lang: "en",
    version: "1.0.0",
    url: "https://demo.test/plugin.js",
    iconUrl: "https://demo.test/icon.png",
    getBaseUrl: () => "https://demo.test",
    popularNovels: async () => [{ name: "Popular", path: "/popular/1" }],
    searchNovels: async () => [{ name: "Search Hit", path: "/search/1" }],
    parseNovel: async () => ({
      novelId: "1",
      name: "Novel",
      path: "/novel/1",
      status: "Ongoing",
      chapters: [],
    }),
    parseNovelSince: async () => ({
      novelId: "1",
      name: "Novel",
      path: "/novel/1",
      status: "Ongoing",
      chapters: [],
    }),
    getChapterAcquisitionPlan: () => ({ type: "resource" }),
    ...overrides,
  });
}

describe("fetchSourceListing", () => {
  beforeEach(() => {
    taskScheduler.resumeSourceQueue();
  });

  it("dispatches popular listing through the executor-bound runtime plugin", async () => {
    const popularNovels = vi.fn(async (): Promise<NovelItem[]> => [
      { name: "Popular 1", path: "/novel/1" },
    ]);
    const runtime = makeWrappedPlugin({ popularNovels });
    const getPluginForExecutor = vi.fn(() => runtime);

    const items = await fetchSourceListing({
      mode: "popular",
      plugin: runtime,
      page: 2,
      filterScope: "genre=fantasy",
      filters: { genre: { value: ["fantasy"] } },
      title: "Popular Demo",
      manager: { getPluginForExecutor },
    });

    expect(items).toEqual([{ name: "Popular 1", path: "/novel/1" }]);
    expect(getPluginForExecutor).toHaveBeenCalledWith("demo", expect.any(String));
    expect(popularNovels).toHaveBeenCalledWith(2, {
      showLatestNovels: false,
      filters: { genre: { value: ["fantasy"] } },
    });
  });

  it("dispatches search listing and enforces runtime NovelItem validation once", async () => {
    const runtime = makeWrappedPlugin({
      searchNovels: async () => [
        { name: "Bad", path: "https://demo.test/novel/1" },
      ],
    });
    const getPluginForExecutor = vi.fn(() => runtime);

    await expect(
      fetchSourceListing({
        mode: "search",
        plugin: runtime,
        query: "hero",
        page: 1,
        title: "Search Demo",
        manager: { getPluginForExecutor },
      }),
    ).rejects.toThrow(/exclude the base URL/);
  });

  it("cancels the queued listing task when the caller AbortSignal aborts", async () => {
    const runtime = makeWrappedPlugin({
      popularNovels: async () => [{ name: "Later", path: "/later" }],
    });
    const controller = new AbortController();
    taskScheduler.pauseSourceQueue();
    try {
      const pending = fetchSourceListing(
        {
          mode: "popular",
          plugin: runtime,
          page: 1,
          filterScope: "default",
          filters: {},
          title: "Popular Demo",
          manager: { getPluginForExecutor: () => runtime },
        },
        controller.signal,
      );
      controller.abort();
      await expect(pending).rejects.toThrow();
    } finally {
      taskScheduler.resumeSourceQueue();
    }
  });
});
