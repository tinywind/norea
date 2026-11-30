import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RecentlyReadEntry } from "../db/queries/chapter";
import {
  collectElements,
  mountBackNavigationHarness,
  type BackNavigationHarness,
} from "../test/android-back-navigation.test-support";
import { useReaderStore } from "../store/reader";

const mocks = vi.hoisted(() => ({
  clearMutate: vi.fn(),
  clearMutationOptions: undefined as
    | { onSuccess?: () => void; onSettled?: () => void }
    | undefined,
  confirm: vi.fn<(options: { danger?: boolean; title: string }) => Promise<boolean>>(),
  entries: [] as RecentlyReadEntry[],
  fetchNextPage: vi.fn(),
  getAdjacentChapter: vi.fn(),
  hasNextPage: false,
  invalidateQueries: vi.fn(),
  isFetchingNextPage: false,
  listReadingHistoryPage: vi.fn(),
  queryOptions: [] as {
    queryFn: (context: { pageParam: unknown }) => unknown;
    queryKey: readonly unknown[];
  }[],
  navigate: vi.fn(),
  removeMutate: vi.fn(),
  removeMutationOptions: undefined as
    | { onSuccess?: (data: unknown, novelId: number) => void }
    | undefined,
}));

vi.mock("../db/queries/chapter", () => ({
  clearAllHistory: vi.fn(),
  clearNovelHistory: vi.fn(),
  getAdjacentChapter: mocks.getAdjacentChapter,
  hasStoredChapterContent: (chapter: { isDownloaded: boolean; contentBytes: number }) =>
    chapter.isDownloaded || chapter.contentBytes > 0,
}));
vi.mock("../db/queries/history-search", () => ({
  listReadingHistoryPage: mocks.listReadingHistoryPage,
}));
vi.mock("@tanstack/react-query", async () => {
  const chapter = await import("../db/queries/chapter");
  return {
    useMutation: (options: {
      mutationFn: unknown;
      onSuccess?: (...args: never[]) => void;
      onSettled?: () => void;
    }) => {
      if (options.mutationFn === chapter.clearNovelHistory) {
        mocks.removeMutationOptions = options as typeof mocks.removeMutationOptions;
      } else if (options.mutationFn === chapter.clearAllHistory) {
        mocks.clearMutationOptions = options as typeof mocks.clearMutationOptions;
      }
      return {
        isPending: false,
        mutate:
          options.mutationFn === chapter.clearNovelHistory
            ? mocks.removeMutate
            : options.mutationFn === chapter.clearAllHistory
              ? mocks.clearMutate
              : vi.fn(),
      };
    },
    useInfiniteQuery: (options: (typeof mocks.queryOptions)[number]) => {
      mocks.queryOptions.push(options);
      return {
        data: { pages: [{ entries: mocks.entries, nextCursor: null }] },
        error: null,
        fetchNextPage: mocks.fetchNextPage,
        hasNextPage: mocks.hasNextPage,
        isFetchingNextPage: mocks.isFetchingNextPage,
        isLoading: false,
      };
    },
    useQueryClient: () => ({ invalidateQueries: mocks.invalidateQueries }),
  };
});
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => mocks.navigate }));
vi.mock("../i18n", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("../components/ui/ConfirmDialog", () => ({ useConfirm: () => mocks.confirm }));

import { HistoryPage } from "./history";

const entry: RecentlyReadEntry = {
  chapterId: 52,
  chapterName: "Chapter 52",
  chapterNumber: null,
  novelCover: null,
  novelId: 4,
  novelInLibrary: true,
  novelIsLocal: false,
  novelName: "Novel Title",
  novelPath: "/n/4",
  pluginId: "source",
  novelSourceNovelId: "book-4",
  position: 52,
  progress: 45,
  readAt: Date.now() / 1000,
};

let harness: BackNavigationHarness | undefined;
let tree: ReturnType<typeof HistoryPage> | undefined;

beforeEach(() => {
  mocks.entries = [entry, { ...entry, chapterId: 9, novelId: 5, novelName: "Done", progress: 100 }];
  mocks.hasNextPage = false;
  mocks.isFetchingNextPage = false;
  mocks.queryOptions = [];
  mocks.removeMutationOptions = undefined;
  mocks.clearMutationOptions = undefined;
  useReaderStore.getState().resetReaderSettings();
  useReaderStore.getState().resetReadingProgress();
});

afterEach(async () => {
  await harness?.unmount();
  harness = undefined;
  vi.clearAllMocks();
});

async function mountPage() {
  function Probe() {
    tree = HistoryPage();
    return null;
  }
  harness = mountBackNavigationHarness();
  await harness.render(<Probe />);
  const elements = collectElements(tree);
  return {
    appBarMenu: elements.find((element) => Array.isArray(element.props.items))!.props.items as {
      disabled?: boolean;
      label: string;
      onClick: () => void;
    }[],
    rows: elements.filter((element) => typeof element.props.onContinue === "function"),
    searchBar: elements.find((element) => typeof element.props.onSubmit === "function")!,
    sentinel: elements.find((element) => typeof element.props.onNearEnd === "function"),
  };
}

it("asks before removing one novel and removes it only when confirmed", async () => {
  const { rows } = await mountPage();
  mocks.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  await harness!.run(() => (rows[0]!.props.onRemove as () => void)());
  expect(mocks.confirm).toHaveBeenLastCalledWith(expect.objectContaining({ danger: true }));
  expect(mocks.removeMutate).not.toHaveBeenCalled();
  await harness!.run(() => (rows[0]!.props.onRemove as () => void)());
  expect(mocks.removeMutate).toHaveBeenCalledWith(4);
});

it("offers Clear all history in the app bar overflow behind a danger confirmation", async () => {
  const { appBarMenu } = await mountPage();
  expect(appBarMenu.map((item) => item.label)).toEqual(["history.clearAll.action"]);
  mocks.confirm.mockResolvedValueOnce(true);
  await harness!.run(() => appBarMenu[0]!.onClick());
  expect(mocks.confirm).toHaveBeenCalledWith(
    expect.objectContaining({ danger: true, title: "history.clearAll.title" }),
  );
  expect(mocks.clearMutate).toHaveBeenCalledOnce();
});

it("disables Clear all history when there is nothing to clear", async () => {
  mocks.entries = [];
  const { appBarMenu } = await mountPage();
  expect(appBarMenu[0]!.disabled).toBe(true);
});

it("resumes an unfinished chapter, opens a downloaded next chapter from 0%, and opens the novel when none is downloaded", async () => {
  const { rows } = await mountPage();
  const continueRow = (index: number, next: unknown) =>
    (rows[index]!.props.onContinue as (next: unknown) => void)(next);

  continueRow(0, undefined);
  expect(mocks.navigate).toHaveBeenLastCalledWith({ search: { chapterId: 52 }, to: "/reader" });
  continueRow(1, { id: 10, isDownloaded: true, contentBytes: 120 });
  expect(mocks.navigate).toHaveBeenLastCalledWith({ search: { chapterId: 10, fromStart: true }, to: "/reader" });
  continueRow(1, { id: 10, isDownloaded: false, contentBytes: 0 });
  expect(mocks.navigate).toHaveBeenLastCalledWith({ search: { id: 5 }, to: "/novel" });
  continueRow(1, null);
  expect(mocks.navigate).toHaveBeenLastCalledWith({ search: { id: 5 }, to: "/novel" });
  expect(mocks.getAdjacentChapter).not.toHaveBeenCalled();
});

it("looks the next chapter up when a finished row is tapped before it loaded", async () => {
  mocks.getAdjacentChapter.mockResolvedValueOnce({ id: 11, isDownloaded: true, contentBytes: 80 });
  const { rows } = await mountPage();
  await harness!.run(() => (rows[1]!.props.onContinue as (next: unknown) => void)(undefined));
  expect(mocks.getAdjacentChapter).toHaveBeenCalledWith(5, 52, 1);
  expect(mocks.navigate).toHaveBeenLastCalledWith({ search: { chapterId: 11, fromStart: true }, to: "/reader" });
});

it("searches the full history in SQLite only once Enter applies the query, and clear resets it", async () => {
  const { searchBar } = await mountPage();
  expect(mocks.queryOptions.at(-1)!.queryKey).toEqual(["chapter", "history", "page", "", "all"]);

  await harness!.run(() => (searchBar.props.onChange as (value: string) => void)("dragon "));
  expect(mocks.queryOptions.at(-1)!.queryKey).toEqual(["chapter", "history", "page", "", "all"]);
  const typed = collectElements(tree).find((element) => typeof element.props.onSubmit === "function")!;
  await harness!.run(() => (typed.props.onSubmit as () => void)());
  const applied = mocks.queryOptions.at(-1)!;
  expect(applied.queryKey).toEqual(["chapter", "history", "page", "dragon", "all"]);
  const cursor = { chapterId: 3, position: 2, readAt: 10 };
  void applied.queryFn({ pageParam: cursor });
  expect(mocks.listReadingHistoryPage).toHaveBeenLastCalledWith({
    cursor,
    progress: "all",
    readMode: "committed",
    search: "dragon",
  });

  await harness!.run(() => (searchBar.props.onClear as () => void)());
  expect(mocks.queryOptions.at(-1)!.queryKey).toEqual(["chapter", "history", "page", "", "all"]);
});

it("loads the next history page near the end, with Load more as the fallback", async () => {
  mocks.hasNextPage = true;
  const { sentinel } = await mountPage();
  expect(sentinel!.props.enabled).toBe(true);
  (sentinel!.props.onNearEnd as () => void)();
  expect(mocks.fetchNextPage).toHaveBeenCalledOnce();

  const loadMore = collectElements(tree).find((element) => element.props.children === "common.loadMore")!;
  (loadMore.props.onClick as () => void)();
  expect(mocks.fetchNextPage).toHaveBeenCalledTimes(2);
});

it("does not request another page while one is loading or after the last one", async () => {
  mocks.hasNextPage = true;
  mocks.isFetchingNextPage = true;
  expect((await mountPage()).sentinel!.props.enabled).toBe(false);
  await harness!.unmount();
  mocks.hasNextPage = false;
  mocks.isFetchingNextPage = false;
  const { sentinel } = await mountPage();
  expect(sentinel!.props.enabled).toBe(false);
  expect(collectElements(tree).some((element) => element.props.children === "common.loadMore")).toBe(false);
});

it("clears per-novel reader resume state without dropping reader settings when removing or clearing history", async () => {
  const anchor = {
    progress: 40,
    savedAt: 10,
    segmentCount: 10,
    segmentIndex: 3,
    offset: 0.5,
  };
  useReaderStore.setState({
    lastReadChapterByNovel: { 4: 52, 5: 9 },
    novelPageIndexByNovel: { 4: 2, 5: 4 },
    chapterScrollAnchors: {
      52: { ...anchor, novelId: 4 },
      9: { ...anchor, novelId: 5 },
    },
    readerSettingsByNovel: {
      4: { enabled: true, appearance: { textSize: 22 } },
      5: { enabled: true, appearance: { textSize: 24 } },
    },
  });

  await mountPage();
  await harness!.run(() => {
    mocks.removeMutationOptions?.onSuccess?.(undefined, 4);
  });

  let readerState = useReaderStore.getState();
  expect(readerState.lastReadChapterByNovel).toEqual({ 5: 9 });
  expect(readerState.novelPageIndexByNovel).toEqual({ 5: 4 });
  expect(Object.keys(readerState.chapterScrollAnchors)).toEqual(["9"]);
  expect(readerState.readerSettingsByNovel[4]).toEqual({
    enabled: true,
    appearance: { textSize: 22 },
  });
  expect(mocks.invalidateQueries).toHaveBeenCalledWith({
    queryKey: ["chapter", "history"],
  });
  expect(mocks.invalidateQueries).toHaveBeenCalledWith({
    queryKey: ["novel"],
  });

  mocks.invalidateQueries.mockClear();
  await harness!.run(() => {
    mocks.clearMutationOptions?.onSuccess?.();
    mocks.clearMutationOptions?.onSettled?.();
  });

  readerState = useReaderStore.getState();
  expect(readerState.lastReadChapterByNovel).toEqual({});
  expect(readerState.novelPageIndexByNovel).toEqual({});
  expect(readerState.chapterScrollAnchors).toEqual({});
  expect(readerState.readerSettingsByNovel[5]).toEqual({
    enabled: true,
    appearance: { textSize: 24 },
  });
  expect(mocks.invalidateQueries).toHaveBeenCalledWith({
    queryKey: ["chapter", "history"],
  });
  expect(mocks.invalidateQueries).toHaveBeenCalledWith({
    queryKey: ["novel"],
  });
});
