import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  LibraryUpdateEntry,
  LibraryUpdatesCursor,
  LibraryUpdatesPage,
} from "../db/queries/chapter";
import type { UpdateCheckResult } from "../lib/updates/check-library-updates";
import {
  collectElements,
  mountBackNavigationHarness,
  type BackNavigationHarness,
} from "../test/android-back-navigation.test-support";
import { useUpdatesStore } from "../store/updates";

const mocks = vi.hoisted(() => ({
  checkForNewChapters: vi.fn(),
  checkMutationOptions: undefined as
    | {
        mutationFn: (novelIds?: readonly number[]) => unknown;
        onSuccess?: (result: UpdateCheckResult, novelIds?: readonly number[]) => void;
      }
    | undefined,
  fetchNextPage: vi.fn(),
  getQueryData: vi.fn(),
  hasNextPage: false,
  indexListeners: new Set<() => void>(),
  invalidateQueries: vi.fn(),
  isFetching: false,
  isFetchingNextPage: false,
  isPending: false,
  listLibraryUpdatesPage: vi.fn(),
  navigate: vi.fn(),
  pages: [] as LibraryUpdatesPage[],
  queryError: null as Error | null,
  queryOptions: [] as {
    enabled?: boolean;
    getNextPageParam: (lastPage: LibraryUpdatesPage) => LibraryUpdatesCursor | undefined;
    queryFn: (context: { pageParam: LibraryUpdatesCursor | null }) => unknown;
    queryKey: readonly unknown[];
  }[],
  refetch: vi.fn(),
  setQueriesData: vi.fn(),
  setQueryData: vi.fn(),
}));

vi.mock("@tanstack/react-query", () => ({
  useInfiniteQuery: (options: (typeof mocks.queryOptions)[number]) => {
    mocks.queryOptions.push(options);
    return {
      data: mocks.isPending || mocks.queryError ? undefined : { pageParams: [null], pages: mocks.pages },
      error: mocks.queryError,
      fetchNextPage: mocks.fetchNextPage,
      hasNextPage: mocks.hasNextPage,
      isFetching: mocks.isFetching,
      isFetchingNextPage: mocks.isFetchingNextPage,
      isPending: mocks.isPending,
      refetch: mocks.refetch,
    };
  },
  useMutation: (options: NonNullable<typeof mocks.checkMutationOptions>) => {
    mocks.checkMutationOptions = options;
    return {
      error: null,
      isPending: false,
      mutate: vi.fn(),
    };
  },
  useQuery: () => ({ data: null }),
  useQueryClient: () => ({
    getQueryData: mocks.getQueryData,
    invalidateQueries: mocks.invalidateQueries,
    setQueriesData: mocks.setQueriesData,
    setQueryData: mocks.setQueryData,
  }),
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => mocks.navigate }));
vi.mock("../db/queries/chapter", () => ({
  listLibraryUpdatesPage: mocks.listLibraryUpdatesPage,
}));
vi.mock("../db/queries/novel-freshness", () => ({
  getLatestLibraryCheckAt: vi.fn(async () => null),
}));
vi.mock("../lib/tasks/chapter-download", () => ({
  enqueueChapterDownload: vi.fn(() => ({ promise: Promise.resolve() })),
  listChapterDownloadStatuses: vi.fn(() => new Map()),
  subscribeChapterDownloads: vi.fn(() => () => undefined),
}));
vi.mock("../lib/updates/check-library-updates", () => ({
  cancelLibraryUpdateCheck: vi.fn(),
  checkForNewChapters: mocks.checkForNewChapters,
}));
vi.mock("../lib/updates/update-index-events", () => ({
  subscribeUpdatesIndexChanges: (listener: () => void) => {
    mocks.indexListeners.add(listener);
    return () => mocks.indexListeners.delete(listener);
  },
}));
vi.mock("../i18n", () => ({
  formatRelativeTimeForLocale: () => "just now",
  useTranslation: () => ({
    locale: "en",
    t: (key: string) => key,
  }),
}));
vi.mock("../store/updates-seen", () => ({
  useUpdatesSeenStore: (selector: (state: { markUpdatesSeen: () => void }) => unknown) =>
    selector({ markUpdatesSeen: vi.fn() }),
}));

import {
  markUpdatesPagesDownloaded,
  UPDATES_LIST_KEY,
  UpdatesPage,
  updatesListQueryKey,
  type UpdatesInfiniteData,
} from "./updates";

function makeEntry(chapterId: number, overrides: Partial<LibraryUpdateEntry> = {}): LibraryUpdateEntry {
  return {
    chapterId,
    chapterName: `Chapter ${chapterId}`,
    chapterPath: `/novel/1/ch-${chapterId}`,
    contentType: "html",
    isDownloaded: false,
    novelCover: null,
    novelId: 1,
    novelIsLocal: false,
    novelName: "Test Novel",
    novelPath: "/novel/1",
    novelSourceNovelId: "book-1",
    pluginId: "source-a",
    position: chapterId,
    sortAt: Math.floor(Date.now() / 1000),
    ...overrides,
  };
}

let harness: BackNavigationHarness | undefined;
let tree: ReturnType<typeof UpdatesPage> | undefined;
const initialUpdatesStore = useUpdatesStore.getInitialState();

beforeEach(() => {
  vi.useFakeTimers();
  useUpdatesStore.setState(initialUpdatesStore, true);
  mocks.pages = [{ hasMore: false, nextCursor: null, updates: [makeEntry(10)] }];
  mocks.hasNextPage = false;
  mocks.isFetching = false;
  mocks.isFetchingNextPage = false;
  mocks.isPending = false;
  mocks.queryError = null;
  mocks.queryOptions = [];
  mocks.checkMutationOptions = undefined;
  mocks.indexListeners.clear();
});

afterEach(async () => {
  await harness?.unmount();
  harness = undefined;
  useUpdatesStore.setState(initialUpdatesStore, true);
  vi.useRealTimers();
  vi.clearAllMocks();
});

async function mountPage(active = true) {
  function Probe() {
    tree = UpdatesPage({ active });
    return null;
  }
  harness = mountBackNavigationHarness();
  Object.assign(document, { querySelector: () => null });
  await harness.render(<Probe />);
  return collectElements(tree);
}

describe("markUpdatesPagesDownloaded", () => {
  it("preserves cache identity when no chapter matches and updates matching rows in one pass", () => {
    const initial: UpdatesInfiniteData = {
      pageParams: [null],
      pages: [
        {
          hasMore: false,
          nextCursor: null,
          updates: [makeEntry(11), makeEntry(12)],
        },
      ],
    };

    expect(markUpdatesPagesDownloaded(initial, new Set([99]))).toBe(initial);

    const updated = markUpdatesPagesDownloaded(initial, new Set([11, 12]));
    expect(updated).not.toBe(initial);
    expect(updated?.pages[0]?.updates.map((entry) => entry.isDownloaded)).toEqual([
      true,
      true,
    ]);
    expect(markUpdatesPagesDownloaded(updated, new Set([11]))).toBe(updated);
  });
});

describe("UpdatesPage TanStack Query integration", () => {
  it("queries paginated updates by scope via useInfiniteQuery and wires cursor pagination", async () => {
    mocks.hasNextPage = true;
    const elements = await mountPage(true);

    const options = mocks.queryOptions.at(-1)!;
    expect(options.queryKey).toEqual(updatesListQueryKey("new"));
    expect(options.enabled).toBe(true);

    const cursor: LibraryUpdatesCursor = { chapterId: 10, position: 10, sortAt: 100 };
    expect(options.getNextPageParam({ hasMore: true, nextCursor: cursor, updates: [] })).toEqual(cursor);
    expect(options.getNextPageParam({ hasMore: false, nextCursor: cursor, updates: [] })).toBeUndefined();

    void options.queryFn({ pageParam: cursor });
    expect(mocks.listLibraryUpdatesPage).toHaveBeenCalledWith(100, cursor, "new", "committed");

    const loadMore = elements.find((element) => element.props.children === "common.loadMore")!;
    (loadMore.props.onClick as () => void)();
    expect(mocks.fetchNextPage).toHaveBeenCalledOnce();
  });

  it("seeds the new-updates cache and invalidates backlog when a check finishes", async () => {
    await mountPage(true);
    const result: UpdateCheckResult = {
      checkedNovels: 2,
      deferredNovels: 0,
      failures: [],
      hasMoreUpdates: true,
      newChapters: 1,
      nextUpdateCursor: { chapterId: 20, position: 20, sortAt: 200 },
      skippedNovels: 0,
      updates: [makeEntry(20)],
    };

    await harness!.run(() => {
      mocks.checkMutationOptions?.onSuccess?.(result, undefined);
    });

    expect(mocks.setQueryData).toHaveBeenCalledWith(updatesListQueryKey("new"), {
      pageParams: [null],
      pages: [
        {
          hasMore: true,
          nextCursor: result.nextUpdateCursor,
          updates: result.updates,
        },
      ],
    });
    expect(mocks.invalidateQueries).toHaveBeenCalledWith({
      queryKey: updatesListQueryKey("backlog"),
    });
    expect(useUpdatesStore.getState().lastCheckResult?.newChapters).toBe(1);
  });

  it("debounces active updates-index invalidations and marks inactive queries stale without refetching", async () => {
    await mountPage(true);
    mocks.invalidateQueries.mockClear();

    for (const listener of mocks.indexListeners) listener();
    for (const listener of mocks.indexListeners) listener();
    expect(mocks.invalidateQueries).not.toHaveBeenCalledWith({
      queryKey: UPDATES_LIST_KEY,
    });

    vi.advanceTimersByTime(500);
    expect(mocks.invalidateQueries).toHaveBeenCalledWith({
      queryKey: UPDATES_LIST_KEY,
    });

    await harness!.unmount();
    mocks.invalidateQueries.mockClear();
    mocks.indexListeners.clear();

    await mountPage(false);
    for (const listener of mocks.indexListeners) listener();
    expect(mocks.invalidateQueries).toHaveBeenCalledWith({
      queryKey: UPDATES_LIST_KEY,
      refetchType: "none",
    });
  });
});
