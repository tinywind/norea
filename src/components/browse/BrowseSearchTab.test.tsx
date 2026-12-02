import { MantineProvider } from "@mantine/core";
import { QueryClient } from "@tanstack/react-query";
import { load } from "cheerio";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  globalSearchTaskDedupeKey,
  type GlobalSearchResult,
} from "../../lib/plugins/global-search";
import type { Plugin } from "../../lib/plugins/types";
import type { SourceAccessConfirmation } from "../../lib/tasks/scheduler";
import type { SourceAccessBlock } from "../../lib/tasks/source-access-gate";
import type { TaskRecord } from "../../lib/tasks/task-types";

const mocks = vi.hoisted(() => ({ blocks: [] as SourceAccessBlock[] }));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("../../lib/plugins/manager", () => ({ pluginManager: { list: () => [] } }));
vi.mock("../../lib/tasks/hooks", () => ({
  useTaskSnapshot: () => ({ sourceAccessBlocks: mocks.blocks }),
}));

import {
  cancelStaleGlobalSearchQueries,
  globalSearchQueryKey,
  isAccessFailure,
  isCloudflareError,
  retryOnSourceAccessConfirmed,
  SearchFailures,
  SearchResultSection,
  sortSourceResults,
} from "./BrowseSearchTab";

function plugin(id: string): Plugin {
  return { id, name: `Source ${id}`, lang: "en", version: "1", url: "", iconUrl: "", apiVersion: "0.2", getBaseUrl: () => "https://x" } as Plugin;
}

function result(pluginId: string, count: number): GlobalSearchResult {
  return {
    pluginId,
    pluginName: pluginId,
    novels: Array.from({ length: count }, (_, index) => ({ name: `${index}`, path: `/${index}` })),
  } as GlobalSearchResult;
}

function renderFailures(failures: { error: string; plugin: Plugin }[]) {
  return load(
    renderToStaticMarkup(
      <MantineProvider>
        <SearchFailures
          active
          failures={failures}
          onOpenSite={vi.fn()}
          onRetry={vi.fn()}
          onRetryAll={vi.fn()}
        />
      </MantineProvider>,
    ),
  );
}

const buttonLabels = ($: ReturnType<typeof load>) =>
  $("button").map((_, button) => $(button).attr("aria-label") ?? $(button).text()).get();

describe("cancelStaleGlobalSearchQueries", () => {
  it("cancels stale in-flight queries and matching scheduler tasks while preserving active and settled queries", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    let resolveA!: (value: GlobalSearchResult) => void;
    let resolveB!: (value: GlobalSearchResult) => void;
    const fetchA = queryClient
      .fetchQuery({
        queryKey: globalSearchQueryKey("dragon", "source-a"),
        queryFn: () => new Promise<GlobalSearchResult>((resolve) => { resolveA = resolve; }),
      })
      .catch(() => undefined);
    const fetchB = queryClient
      .fetchQuery({
        queryKey: globalSearchQueryKey("dragon", "source-b"),
        queryFn: () => new Promise<GlobalSearchResult>((resolve) => { resolveB = resolve; }),
      })
      .catch(() => undefined);
    queryClient.setQueryData(globalSearchQueryKey("dragon", "source-c"), result("source-c", 2));

    const tasks = new Map<string, TaskRecord>([
      [
        globalSearchTaskDedupeKey("source-a", "dragon"),
        { id: "task-a", status: "running" } as TaskRecord,
      ],
      [
        globalSearchTaskDedupeKey("source-b", "dragon"),
        { id: "task-b", status: "queued" } as TaskRecord,
      ],
    ]);
    const scheduler = {
      cancel: vi.fn(() => true),
      getTaskByDedupeKey: (dedupeKey: string) => tasks.get(dedupeKey),
    };

    // Narrowing scope to source-a cancels only source-b, keeping source-a running and source-c cached.
    cancelStaleGlobalSearchQueries(queryClient, scheduler, "dragon", ["source-a"]);
    expect(scheduler.cancel).toHaveBeenCalledExactlyOnceWith("task-b");
    expect(queryClient.getQueryState(globalSearchQueryKey("dragon", "source-a"))?.fetchStatus).toBe("fetching");
    expect(queryClient.getQueryState(globalSearchQueryKey("dragon", "source-b"))?.fetchStatus).toBe("idle");
    expect(queryClient.getQueryData(globalSearchQueryKey("dragon", "source-c"))).toEqual(result("source-c", 2));

    // Changing the search query cancels the remaining in-flight search for "dragon".
    scheduler.cancel.mockClear();
    cancelStaleGlobalSearchQueries(queryClient, scheduler, "sword", ["source-a"]);
    expect(scheduler.cancel).toHaveBeenCalledExactlyOnceWith("task-a");
    expect(queryClient.getQueryState(globalSearchQueryKey("dragon", "source-a"))?.fetchStatus).toBe("idle");

    // Resolving cancelled promises afterward must not write stale errors or data into the cache.
    resolveA(result("source-a", 1));
    resolveB({ ...result("source-b", 0), error: "Task was cancelled." });
    await Promise.all([fetchA, fetchB]);
    expect(queryClient.getQueryData(globalSearchQueryKey("dragon", "source-a"))).toBeUndefined();
    expect(queryClient.getQueryData(globalSearchQueryKey("dragon", "source-b"))).toBeUndefined();
    queryClient.clear();
  });
});

describe("retryOnSourceAccessConfirmed", () => {
  function fakeScheduler() {
    const listeners = new Set<(confirmation: SourceAccessConfirmation) => void>();
    return {
      confirm: (confirmation: SourceAccessConfirmation) => {
        for (const listener of listeners) listener(confirmation);
      },
      listenerCount: () => listeners.size,
      subscribeSourceAccessConfirmed: (listener: (confirmation: SourceAccessConfirmation) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
  }

  it("retries only an access-failed source once access to it is confirmed", () => {
    const scheduler = fakeScheduler();
    const retry = vi.fn();
    const stop = retryOnSourceAccessConfirmed(scheduler, ["source-a"], retry);

    scheduler.confirm({ revision: 1, scopeKey: "plugin:source-b:site:b.test", sourceId: "source-b" });
    scheduler.confirm({ rangeId: "range-1", revision: 2, scopeKey: "plugin:source-a:site:a.test", sourceId: "source-a" });
    expect(retry).not.toHaveBeenCalled();

    scheduler.confirm({ revision: 3, scopeKey: "plugin:source-a:site:a.test", sourceId: "source-a" });
    expect(retry).toHaveBeenCalledExactlyOnceWith("source-a");

    stop();
    expect(scheduler.listenerCount()).toBe(0);
  });

  it("treats access checks, not ordinary failures, as waiting for verification", () => {
    expect(isAccessFailure({ ...result("a", 0), accessRequired: true, error: "Blocked" })).toBe(true);
    expect(isAccessFailure({ ...result("a", 0), error: "Just a moment..." })).toBe(true);
    expect(isAccessFailure({ ...result("a", 0), error: "HTTP 403" })).toBe(false);
    expect(isAccessFailure(result("a", 0))).toBe(false);
  });
});

describe("isCloudflareError", () => {
  it("recognizes access checks", () => {
    expect(isCloudflareError("Cloudflare verification is required.")).toBe(true);
    expect(isCloudflareError("Complete the CAPTCHA to continue")).toBe(true);
    expect(isCloudflareError("Just a moment...")).toBe(true);
  });

  it("does not treat a plain 403 or Forbidden as an access check", () => {
    expect(isCloudflareError("HTTP 403")).toBe(false);
    expect(isCloudflareError("Request failed: 403 Forbidden")).toBe(false);
    expect(isCloudflareError("forbidden")).toBe(false);
  });
});

describe("sortSourceResults", () => {
  const rows = [
    { plugin: plugin("b"), result: result("b", 5) },
    { plugin: plugin("a"), result: result("a", 1) },
    { plugin: plugin("c"), result: result("c", 9) },
  ];

  it("puts pinned sources first, then the most results", () => {
    expect(sortSourceResults(rows, "pinned", ["a"]).map(({ plugin: p }) => p.id)).toEqual(["a", "c", "b"]);
  });

  it("sorts by source name", () => {
    expect(sortSourceResults(rows, "name", ["c"]).map(({ plugin: p }) => p.id)).toEqual(["a", "b", "c"]);
  });

  it("tie-breaks equal names and equal counts deterministically by plugin id", () => {
    const tied = [
      { plugin: { ...plugin("z"), name: "Same" }, result: result("z", 3) },
      { plugin: { ...plugin("a"), name: "Same" }, result: result("a", 3) },
    ];
    expect(sortSourceResults(tied, "name", []).map(({ plugin: p }) => p.id)).toEqual(["a", "z"]);
    expect(sortSourceResults(tied, "pinned", []).map(({ plugin: p }) => p.id)).toEqual(["a", "z"]);
  });
});

describe("SearchFailures", () => {
  it("shows one failed source's Retry in place, and Verify only for an access check", () => {
    const plain = renderFailures([{ error: "HTTP 403 Forbidden", plugin: plugin("a") }]);
    expect(buttonLabels(plain)).toEqual(["Retry Source a"]);
    expect(plain("body").text()).toContain("Couldn't search Source a");

    const challenged = renderFailures([{ error: "Cloudflare verification is required.", plugin: plugin("a") }]);
    expect(buttonLabels(challenged)).toEqual(["Retry Source a", "Verify Source a"]);
  });

  it("collapses two or more failures into a chip", () => {
    const $ = renderFailures([
      { error: "boom", plugin: plugin("a") },
      { error: "boom", plugin: plugin("b") },
    ]);
    expect(buttonLabels($)).toEqual(["2 failed"]);
  });
});

describe("SearchResultSection", () => {
  it("shows user categories below matching search result cards and omits them otherwise", () => {
    const $ = load(
      renderToStaticMarkup(
        <MantineProvider>
          <SearchResultSection
            actions={{
              isQuickAddPending: () => false,
              onMore: vi.fn(),
              onOpen: vi.fn(),
              onToggleSelect: vi.fn(),
              openingKey: null,
            }}
            library={{
              categoriesOf: (pluginId, path) =>
                pluginId === "bookkor" && path === "/0"
                  ? ["5 Stars", "Reading"]
                  : [],
              isInLibrary: () => false,
            }}
            result={result("bookkor", 2)}
            source={{
              onOpenSite: vi.fn(),
              onOpenSource: vi.fn(),
              onTogglePinned: vi.fn(),
              pinned: false,
              plugin: plugin("bookkor"),
            }}
          />
        </MantineProvider>,
      ),
    );

    const cards = $(".norea-search-preview-card");
    expect(cards).toHaveLength(2);
    expect(cards.eq(0).find(".norea-source-card-categories").text()).toBe(
      "5 Stars, Reading",
    );
    expect(cards.eq(0).find(".norea-source-card-categories").attr("title")).toBe(
      "5 Stars, Reading",
    );
    expect(cards.eq(1).find(".norea-source-card-categories")).toHaveLength(0);
  });
});
