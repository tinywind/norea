import { beforeEach, describe, expect, it, vi } from "vitest";
import { cancelScraperExecutor } from "../http/scraper-transport";
import { taskScheduler } from "../tasks/scheduler";
import { PluginManager } from "./manager";
import { globalSearch } from "./global-search";
import { wrapRuntimeMethods } from "./runtime";
import { SourceAccessRequiredError } from "./source-access";
import type { NovelItem, Plugin } from "./types";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));
vi.mock("../http/scraper-transport", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../http/scraper-transport")>();
  return {
    ...actual,
    cancelScraperExecutor: vi.fn(async () => true),
  };
});

function makePlugin(
  id: string,
  searchImpl: (term: string, page: number) => Promise<NovelItem[]>,
): Plugin {
  return wrapRuntimeMethods({
    apiVersion: "0.2",
    id,
    name: `Plugin ${id}`,
    lang: "en",
    version: "1.0.0",
    url: `https://${id}.test/index.js`,
    iconUrl: `https://${id}.test/icon.png`,
    getBaseUrl: () => `https://${id}.test`,
    popularNovels: () => Promise.resolve([]),
    parseNovel: () =>
      Promise.resolve({ novelId: "novel", name: "", path: "", status: "Ongoing", chapters: [] }),
    parseNovelSince: () =>
      Promise.resolve({ novelId: "novel", name: "", path: "", status: "Ongoing", chapters: [] }),
    getChapterAcquisitionPlan: () => ({ type: "resource" }),
    searchNovels: searchImpl,
  });
}

function makeManager(plugins: Plugin[]): PluginManager {
  const manager = new PluginManager();
  // Bypass installPlugin's network path — drop directly into the
  // in-memory map.
  const installed = (
    manager as unknown as { installed: Map<string, Plugin> }
  ).installed;
  for (const plugin of plugins) {
    installed.set(plugin.id, plugin);
  }
  return manager;
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await Promise.resolve();
  }
}

describe("globalSearch", () => {
  beforeEach(() => {
    vi.mocked(cancelScraperExecutor).mockReset().mockResolvedValue(true);
    taskScheduler.resumeSourceQueue();
    taskScheduler.setSourceForegroundConcurrency(3);
  });

  it("returns [] when no plugins are installed", async () => {
    const manager = new PluginManager();
    const results = await globalSearch(manager, "anything");
    expect(results).toEqual([]);
  });

  it("collects results from every plugin", async () => {
    const manager = makeManager([
      makePlugin("a", async () => [{ name: "A1", path: "/a/1" }]),
      makePlugin("b", async () => [{ name: "B1", path: "/b/1" }]),
    ]);

    const results = await globalSearch(manager, "x");

    const ids = results.map((r) => r.pluginId).sort();
    expect(ids).toEqual(["a", "b"]);
    const a = results.find((r) => r.pluginId === "a")!;
    expect(a.novels).toEqual([{ name: "A1", path: "/a/1" }]);
    expect(a.error).toBeUndefined();
  });

  it("captures plugin errors into the per-row error field", async () => {
    const manager = makeManager([
      makePlugin("ok", async () => [{ name: "OK", path: "/ok" }]),
      makePlugin("bad", async () => {
        throw new Error("source unreachable");
      }),
    ]);

    const results = await globalSearch(manager, "x");

    const bad = results.find((r) => r.pluginId === "bad")!;
    expect(bad.error).toBe("source unreachable");
    expect(bad.novels).toEqual([]);
    const ok = results.find((r) => r.pluginId === "ok")!;
    expect(ok.error).toBeUndefined();
  });

  it("marks a search that ended on an access check apart from ordinary failures", async () => {
    const manager = makeManager([
      makePlugin("checked", async () => {
        throw new SourceAccessRequiredError("Complete the challenge.", {
          kind: "cloudflare",
          url: "https://cdn.elsewhere.test/challenge",
        });
      }),
      makePlugin("bad", async () => {
        throw new Error("source unreachable");
      }),
    ]);

    const results = await globalSearch(manager, "x");

    expect(results.find((r) => r.pluginId === "checked")).toMatchObject({
      accessRequired: true,
      error: "Complete the challenge.",
    });
    expect(results.find((r) => r.pluginId === "bad")?.accessRequired).toBeUndefined();
  });

  it("searches only the supplied source scope", async () => {
    const excludedSearch = vi.fn(async () => []);
    const selected = makePlugin("selected", async () => []);
    const manager = makeManager([
      makePlugin("excluded", excludedSearch),
      selected,
    ]);

    const results = await globalSearch(manager, "scoped", {
      plugins: [selected],
    });

    expect(results.map((result) => result.pluginId)).toEqual(["selected"]);
    expect(excludedSearch).not.toHaveBeenCalled();
  });

  it("does not fall back to all sources when the scope is empty", async () => {
    const search = vi.fn(async () => []);
    const manager = makeManager([makePlugin("excluded", search)]);

    expect(await globalSearch(manager, "empty", { plugins: [] })).toEqual([]);
    expect(search).not.toHaveBeenCalled();
  });

  it("replaces queued searches without running sources outside the new scope", async () => {
    const excludedSearch = vi.fn(async () => []);
    const selectedSearch = vi.fn(async () => []);
    const selected = makePlugin("selected", selectedSearch);
    const manager = makeManager([
      makePlugin("excluded", excludedSearch),
      selected,
    ]);
    const previousController = new AbortController();
    const previousResult = vi.fn();

    taskScheduler.pauseSourceQueue();
    try {
      const previousSearch = globalSearch(manager, "same query", {
        signal: previousController.signal,
        onResult: previousResult,
      });
      previousController.abort();
      const scopedSearch = globalSearch(manager, "same query", {
        plugins: [selected],
      });
      taskScheduler.resumeSourceQueue();

      expect(await previousSearch).toEqual([]);
      expect((await scopedSearch).map((result) => result.pluginId)).toEqual([
        "selected",
      ]);
      expect(previousResult).not.toHaveBeenCalled();
      expect(excludedSearch).not.toHaveBeenCalled();
      expect(selectedSearch).toHaveBeenCalledOnce();
    } finally {
      taskScheduler.resumeSourceQueue();
    }
  });

  it("captures plugin timeouts into the per-row error field", async () => {
    const manager = makeManager([
      makePlugin("slow", async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return [{ name: "Late", path: "/late" }];
      }),
    ]);

    const results = await globalSearch(manager, "x", { timeoutMs: 5 });

    expect(results).toHaveLength(1);
    expect(results[0]?.pluginId).toBe("slow");
    expect(results[0]?.novels).toEqual([]);
    expect(results[0]?.error).toContain("Search timed out");
    expect(cancelScraperExecutor).toHaveBeenCalledWith(
      "search:0",
      "scraper: global search timed out",
    );
  });

  it("awaits cross-platform executor cancellation before releasing the timed-out search slot to a queued plugin", async () => {
    let finishCancel!: () => void;
    const cancelGate = new Promise<boolean>((resolve) => {
      finishCancel = () => resolve(true);
    });
    vi.mocked(cancelScraperExecutor).mockImplementation(() => cancelGate);
    let queuedStarted = false;
    const manager = makeManager([
      makePlugin("a-slow", async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return [];
      }),
      makePlugin("b-slow", async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return [];
      }),
      makePlugin("c-slow", async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return [];
      }),
      makePlugin("z-queued", async () => {
        queuedStarted = true;
        return [];
      }),
    ]);

    const pending = globalSearch(manager, "x", { timeoutMs: 5 });
    try {
      await vi.waitFor(() =>
        expect(cancelScraperExecutor).toHaveBeenCalledTimes(3),
      );
      await settle();
      expect(queuedStarted).toBe(false);
    } finally {
      finishCancel();
    }
    await vi.waitFor(() => expect(queuedStarted).toBe(true));
    const results = await pending;
    expect(results.find((r) => r.pluginId === "a-slow")?.error).toContain(
      "Search timed out",
    );
    expect(results.find((r) => r.pluginId === "z-queued")?.error).toBeUndefined();
  });

  it("holds the timed-out search executor until cancelScraperExecutor resolves and rejects stale follow-up calls", async () => {
    let finishCancel!: () => void;
    vi.mocked(cancelScraperExecutor).mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          finishCancel = () => resolve(true);
        }),
    );

    const { invoke } = await import("@tauri-apps/api/core");
    const invokeMock = vi.mocked(invoke);
    invokeMock.mockReset();
    let followUpError: unknown = null;
    let triggerFollowUp!: () => void;
    const followUpGate = new Promise<void>((resolve) => {
      triggerFollowUp = resolve;
    });

    const source = `
      const { fetchApi } = require("@libs/fetch");
      module.exports.default = {
        apiVersion: "0.2",
        id: "compiled-slow",
        name: "Compiled Slow",
        lang: "en",
        version: "1.0.0",
        url: "https://slow.test/plugin.js",
        iconUrl: "",
        getBaseUrl: () => "https://slow.test",
        popularNovels: async () => [],
        parseNovel: async () => ({ novelId: "1", name: "N", path: "/n", status: "Ongoing", chapters: [] }),
        parseNovelSince: async () => ({ novelId: "1", name: "N", path: "/n", status: "Ongoing", chapters: [] }),
        getChapterAcquisitionPlan: () => ({ type: "resource" }),
        searchNovels: async () => {
          await globalThis.__testFollowUpGate;
          try {
            await fetchApi("https://slow.test/late-follow-up");
          } catch (error) {
            globalThis.__testFollowUpError = error;
          }
          return [];
        },
      };
    `;
    (globalThis as Record<string, unknown>).__testFollowUpGate = followUpGate;
    (globalThis as Record<string, unknown>).__testFollowUpError = null;

    const manager = new PluginManager();
    const { createPluginRuntimeHandle } = await import("./runtime");
    const { createShimResolver } = await import("./shims");
    const { createPluginFetchShim } = await import("../http");
    const { loadPlugin } = await import("./sandbox");
    const item = {
      apiVersion: "0.2" as const,
      id: "compiled-slow",
      name: "Compiled Slow",
      lang: "en",
      version: "1.0.0",
      url: "https://slow.test/plugin.js",
      iconUrl: "",
    };
    const compile = ({
      executor,
      signal,
    }: {
      executor: "immediate" | `search:${number}` | `pool:${number}` | `server:${number}` | `vpn:${0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9}:${number}`;
      signal?: () => AbortSignal | undefined;
    }) =>
      loadPlugin(source, {
        resolveRequire: createShimResolver(
          item.id,
          () => "https://slow.test",
          executor,
          signal,
        ),
        fetch: createPluginFetchShim(
          () => "https://slow.test",
          item.id,
          executor,
          signal,
        ),
      });
    const handle = createPluginRuntimeHandle({ item, source, compiler: compile });
    (manager as unknown as { installed: Map<string, Plugin> }).installed.set(
      item.id,
      handle.getRuntime("immediate"),
    );
    (
      manager as unknown as {
        runtimeHandles: Map<string, ReturnType<typeof createPluginRuntimeHandle>>;
      }
    ).runtimeHandles.set(item.id, handle);

    try {
      const pending = globalSearch(manager, "x", { timeoutMs: 5 });
      await vi.waitFor(() => expect(cancelScraperExecutor).toHaveBeenCalledOnce());

      let settledBeforeCancel = false;
      void pending.then(() => {
        settledBeforeCancel = true;
      });
      await settle();
      expect(settledBeforeCancel).toBe(false);

      finishCancel();
      const results = await pending;
      expect(results[0]?.error).toContain("Search timed out");

      // Once the timed-out plugin resumes and attempts a follow-up fetchApi call,
      // its bound per-attempt AbortSignal rejects immediately without invoking webview_fetch.
      triggerFollowUp();
      await vi.waitFor(() =>
        expect((globalThis as Record<string, unknown>).__testFollowUpError).not.toBeNull(),
      );
      followUpError = (globalThis as Record<string, unknown>).__testFollowUpError;
      expect(followUpError).toMatchObject({ name: "AbortError" });
      expect(invokeMock).not.toHaveBeenCalledWith("webview_fetch", expect.anything());
    } finally {
      finishCancel();
      triggerFollowUp();
      delete (globalThis as Record<string, unknown>).__testFollowUpGate;
      delete (globalThis as Record<string, unknown>).__testFollowUpError;
    }
  });

  it("searches while download source queues are paused", async () => {
    let started = 0;
    const manager = makeManager([
      makePlugin("queued", async () => {
        started += 1;
        return [{ name: "Ready", path: "/ready" }];
      }),
    ]);

    taskScheduler.pauseSourceQueue();
    try {
      const promise = globalSearch(manager, "x", { timeoutMs: 5 });
      await settle();

      expect(started).toBe(1);

      const results = await promise;

      expect(started).toBe(1);
      expect(results[0]?.novels).toEqual([{ name: "Ready", path: "/ready" }]);
      expect(results[0]?.error).toBeUndefined();
    } finally {
      taskScheduler.resumeSourceQueue();
    }
  });

  it("invokes onResult once per plugin", async () => {
    const manager = makeManager([
      makePlugin("a", async () => []),
      makePlugin("b", async () => []),
      makePlugin("c", async () => []),
    ]);
    const onResult = vi.fn();

    await globalSearch(manager, "x", { onResult });

    expect(onResult).toHaveBeenCalledTimes(3);
  });

  it("searches in parallel when download concurrency is one", async () => {
    taskScheduler.setSourceForegroundConcurrency(1);
    let active = 0;
    let maxActive = 0;
    const slow = (id: string) =>
      makePlugin(id, async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        return [];
      });

    const manager = makeManager([
      slow("a"),
      slow("b"),
      slow("c"),
      slow("d"),
    ]);

    await globalSearch(manager, "x");

    expect(maxActive).toBe(3);
  });

  it("does not change the concurrency of queued downloads", async () => {
    taskScheduler.setSourceForegroundConcurrency(1);
    const started: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const downloads = ["download-a", "download-b"].map(id => taskScheduler.enqueueSource({
      kind: "chapter.download",
      priority: "user",
      title: id,
      source: { id, name: id },
      run: async () => { started.push(id); await gate; },
    }));

    try {
      await settle();
      expect(started).toEqual(["download-a"]);
      const manager = makeManager([makePlugin("search", async () => [])]);
      await globalSearch(manager, "x");
      await settle();
      expect(started).toEqual(["download-a"]);
    } finally {
      release();
      await Promise.all(downloads.map(task => task.promise));
    }
  });

  it("keeps search concurrency independent of a larger download pool", async () => {
    taskScheduler.setSourceForegroundConcurrency(8);
    let active = 0;
    let maxActive = 0;
    const slow = (id: string) =>
      makePlugin(id, async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 10));
        active -= 1;
        return [];
      });

    const manager = makeManager([
      slow("a"),
      slow("b"),
      slow("c"),
      slow("d"),
      slow("e"),
    ]);

    await globalSearch(manager, "x");

    expect(maxActive).toBe(3);
  });

  it("discards results once the signal is aborted before any task starts", async () => {
    const manager = makeManager([
      makePlugin("a", async () => [{ name: "x", path: "/x" }]),
    ]);
    const controller = new AbortController();
    controller.abort();

    const results = await globalSearch(manager, "x", {
      signal: controller.signal,
    });

    expect(results).toEqual([]);
  });

  it("short-circuits remaining tasks once the signal aborts mid-flight", async () => {
    let started = 0;
    const slow = (id: string) =>
      makePlugin(id, async () => {
        started += 1;
        await new Promise((resolve) => setTimeout(resolve, 10));
        return [];
      });
    const manager = makeManager([
      slow("a"),
      slow("b"),
      slow("c"),
      slow("d"),
      slow("e"),
    ]);
    const controller = new AbortController();

    const promise = globalSearch(manager, "x", {
      signal: controller.signal,
    });
    // Let the first search group start, then abort.
    await new Promise((resolve) => setTimeout(resolve, 1));
    controller.abort();

    const results = await promise;
    expect(results.length).toBeLessThan(5);
    expect(started).toBeLessThan(5);
  });

  it("records a contract error when searchNovels returns invalid NovelItem entries", async () => {
    const manager = makeManager([
      makePlugin("full-url", async () => [
        { name: "Bad", path: "https://full-url.test/novel/1" },
      ]),
      makePlugin("empty-name", async () => [{ name: "   ", path: "/novel/2" }]),
    ]);

    const results = await globalSearch(manager, "test");

    expect(results.find((r) => r.pluginId === "full-url")?.error).toMatch(
      /exclude the base URL/,
    );
    expect(results.find((r) => r.pluginId === "empty-name")?.error).toMatch(
      /valid name or path/,
    );
  });
});
