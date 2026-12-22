import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { notifyChapterDownloadsSettled } from "../../lib/tasks/chapter-download-activity";

const harness = vi.hoisted(() => ({
  effects: [] as Array<() => void | (() => void)>,
  client: undefined as QueryClient | undefined,
  infiniteOptions: [] as Array<{ placeholderData?: unknown; queryKey?: unknown[] }>,
  queryOptions: [] as Array<{ queryKey?: unknown[] }>,
}));
vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useCallback: (callback: unknown) => callback,
  useEffect: (effect: () => void | (() => void)) => harness.effects.push(effect),
  useMemo: (factory: () => unknown) => factory(),
  useRef: () => ({ current: null }),
}));
vi.mock("@tanstack/react-query", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tanstack/react-query")>(),
  useQueryClient: () => harness.client,
  useQuery: (options: { queryKey?: unknown[] }) => {
    harness.queryOptions.push(options);
    return {};
  },
  useInfiniteQuery: (options: { placeholderData?: unknown; queryKey?: unknown[] }) => {
    harness.infiniteOptions.push(options);
    return { data: { pages: [] } };
  },
}));

import { keepPreviousData } from "@tanstack/react-query";
import { DOWNLOAD_SETTLED_REFRESH_INTERVAL_MS, useLibraryQuery } from "./use-library-query";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  harness.effects.length = 0;
  harness.infiniteOptions.length = 0;
  harness.queryOptions.length = 0;
  harness.client?.clear();
});

it.each([
  { active: true, settledBeforeEntry: false },
  { active: false, settledBeforeEntry: false },
  { active: true, settledBeforeEntry: true },
])("refreshes repair tags and works (active: $active, settled before entry: $settledBeforeEntry)", async ({ active, settledBeforeEntry }) => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  harness.client = client;
  let needsRepair = true;
  const summaryKey = ["novel", "library", "summary", { categoryId: 2 }] as const;
  const repairKey = ["novel", "library", { categoryId: 2, repairNeededOnly: true, limit: 100 }] as const;
  const ordinaryKey = ["novel", "library", { categoryId: 2, repairNeededOnly: false }] as const;
  const summaryQuery = vi.fn(async () => ({ repairNeededNovels: Number(needsRepair) }));
  const repairQuery = vi.fn(async () => needsRepair ? [7] : []);
  const ordinaryQuery = vi.fn(async () => [7, 8]);
  cleanups.push(
    new QueryObserver(client, { queryKey: summaryKey, queryFn: summaryQuery }).subscribe(() => undefined),
    new QueryObserver(client, { queryKey: repairKey, queryFn: repairQuery }).subscribe(() => undefined),
    new QueryObserver(client, { queryKey: ordinaryKey, queryFn: ordinaryQuery }).subscribe(() => undefined),
  );
  await vi.waitFor(() => expect(client.getQueryData(repairKey)).toEqual([7]));

  if (settledBeforeEntry) {
    useLibraryQuery(false, { categoryId: 2, repairNeededOnly: true }, "nameAsc");
    for (const effect of harness.effects.splice(0)) effect();
    needsRepair = false;
  }
  useLibraryQuery(active, { categoryId: 2, repairNeededOnly: true }, "nameAsc");
  for (const effect of harness.effects) {
    const cleanup = effect();
    if (cleanup) cleanups.push(cleanup);
  }
  if (!settledBeforeEntry) {
    needsRepair = false;
    notifyChapterDownloadsSettled();
  }
  if (active) {
    await vi.waitFor(() => {
      expect(client.getQueryData(summaryKey)).toEqual({ repairNeededNovels: 0 });
      expect(client.getQueryData(repairKey)).toEqual([]);
    });
  } else {
    expect(summaryQuery).toHaveBeenCalledTimes(1);
    expect(repairQuery).toHaveBeenCalledTimes(1);
  }
  expect(ordinaryQuery).toHaveBeenCalledTimes(1);
  for (const cleanup of cleanups.splice(0)) cleanup();
  const invalidate = vi.spyOn(client, "invalidateQueries");
  notifyChapterDownloadsSettled();
  expect(invalidate).not.toHaveBeenCalled();
});

it("keeps the current grid while a filter change loads, so cards are not remounted", () => {
  harness.client = new QueryClient();
  useLibraryQuery(true, { categoryId: 2 }, "nameAsc");
  expect(harness.infiniteOptions.at(-1)?.placeholderData).toBe(keepPreviousData);
});

it("includes tagMatchMode in novel, summary, status filter, and tag filter query keys", () => {
  harness.client = new QueryClient();
  useLibraryQuery(
    true,
    { categoryId: 2, statuses: ["Ongoing"], tagMatchMode: "or", tags: ["Fantasy", "Drama"] },
    "nameAsc",
  );
  expect(harness.infiniteOptions.at(-1)?.queryKey).toEqual([
    "novel",
    "library",
    {
      categoryId: 2,
      limit: 100,
      sortOrder: "nameAsc",
      statuses: ["Ongoing"],
      tagMatchMode: "or",
      tags: ["Fantasy", "Drama"],
    },
  ]);
  const statusQuery = harness.queryOptions.find(
    (option) => Array.isArray(option.queryKey) && option.queryKey[2] === "statuses",
  );
  const tagQuery = harness.queryOptions.find(
    (option) => Array.isArray(option.queryKey) && option.queryKey[2] === "tags",
  );
  expect(statusQuery?.queryKey?.[3]).toMatchObject({
    tagMatchMode: "or",
    tags: ["Fantasy", "Drama"],
  });
  expect(tagQuery?.queryKey?.[3]).toMatchObject({
    statuses: ["Ongoing"],
    tagMatchMode: "or",
    tags: ["Fantasy", "Drama"],
  });
});

it("refreshes library tags at most once a second while 1000 downloads settle, and again after the last", async () => {
  vi.useFakeTimers();
  try {
    const client = new QueryClient();
    harness.client = client;
    useLibraryQuery(true, { categoryId: 2, repairNeededOnly: true }, "nameAsc");
    for (const effect of harness.effects) {
      const cleanup = effect();
      if (cleanup) cleanups.push(cleanup);
    }
    const summaryRefreshTimes: number[] = [];
    const invalidate = client.invalidateQueries.bind(client);
    vi.spyOn(client, "invalidateQueries").mockImplementation((filters, options) => {
      if (JSON.stringify(filters?.queryKey) === JSON.stringify(["novel", "library", "summary"])) {
        summaryRefreshTimes.push(performance.now());
      }
      return invalidate(filters, options);
    });
    const startedAt = performance.now();
    let lastSettledAt = startedAt;
    for (let index = 0; index < 1000; index += 1) {
      notifyChapterDownloadsSettled();
      lastSettledAt = performance.now();
      await vi.advanceTimersByTimeAsync(5);
    }
    await vi.advanceTimersByTimeAsync(DOWNLOAD_SETTLED_REFRESH_INTERVAL_MS);
    const elapsedMs = performance.now() - startedAt;

    expect(summaryRefreshTimes.length).toBeLessThanOrEqual(Math.ceil(elapsedMs / DOWNLOAD_SETTLED_REFRESH_INTERVAL_MS) + 1);
    expect(summaryRefreshTimes.at(-1)).toBeGreaterThanOrEqual(lastSettledAt);
  } finally {
    vi.useRealTimers();
  }
});
