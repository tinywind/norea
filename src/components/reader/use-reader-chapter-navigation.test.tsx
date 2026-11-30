import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getAdjacentChapter } from "../../db/queries/chapter";
import { getNovelById } from "../../db/queries/novel";
import { readServerNovelSource } from "../../lib/content-sync/novel-source";
import { recordAppNavigationEntry } from "../../lib/navigation-history";
import { useNetworkStore } from "../../lib/network";
import { cancelChapterDownloadBatches, enqueueChapterDownload } from "../../lib/tasks/chapter-download";
import { taskScheduler } from "../../lib/tasks/scheduler";
import type { ReaderContentHandle } from "../ReaderContent";
import { useReaderChapterNavigation } from "./use-reader-chapter-navigation";
import { useNextReaderChapter } from "./use-next-reader-chapter";
import { useReaderDocument } from "../use-reader-document";

const navigation = vi.hoisted(() => ({ navigate: vi.fn(), t: (key: string) => key }));
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => navigation.navigate,
  useRouterState: () => "/reader?chapterId=11",
}));
vi.mock("../../i18n", () => ({ useTranslation: () => ({ t: navigation.t }) }));
vi.mock("../../lib/page-activity", () => ({ usePageActivity: () => false }));
vi.mock("../../lib/android-back-navigation", () => ({ usePageBackNavigation: vi.fn() }));
vi.mock("../../db/queries/chapter", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../db/queries/chapter")>()),
  getAdjacentChapter: vi.fn(async () => null),
}));
vi.mock("../../db/queries/novel", () => ({
  getNovelById: vi.fn(async () => ({ id: 7, pluginId: "source", name: "Work", path: "/work" })),
}));
vi.mock("../../lib/content-sync/novel-source", () => ({ readServerNovelSource: vi.fn(async () => null) }));
vi.mock("../use-reader-document", () => ({ useReaderDocument: vi.fn(() => ({ document: undefined, isCurrent: false })) }));
vi.mock("../../lib/tasks/chapter-download", () => ({
  subscribeChapterDownloads: vi.fn(() => () => {}),
  enqueueChapterDownload: vi.fn(() => ({ id: "download", promise: new Promise<void>(() => {}) })),
  cancelChapterDownloadBatches: vi.fn(() => 1),
}));

let root: Root | undefined;
let queryClient: QueryClient;
let current: ReturnType<typeof useReaderChapterNavigation>;
type NavigationChapter = NonNullable<Parameters<typeof useReaderChapterNavigation>[0]["chapter"]>;
const chapter = {
  id: 11, novelId: 7, position: 1, name: "Chapter", path: "/chapter/1",
  chapterNumber: "1", contentType: "html", isDownloaded: false, contentBytes: 80,
  page: "1", bookmark: false, progress: 0, sourceContentType: "html",
  mediaBytes: 5, mediaRepairNeeded: true, releaseTime: null, readAt: null,
  createdAt: null, foundAt: 1, updatedAt: 1,
} as const;

function mount() {
  const document = {
    nodeType: 9, activeElement: null, body: null as unknown,
    documentElement: { nodeName: "HTML" }, addEventListener() {}, removeEventListener() {},
  };
  const container = {
    nodeType: 1, nodeName: "DIV", tagName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml",
    ownerDocument: document, firstChild: null, textContent: "", addEventListener() {}, removeEventListener() {},
  };
  document.body = container;
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", Object.assign(new EventTarget(), { document, HTMLIFrameElement: class {} }));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  root = createRoot(container as unknown as Element);
}

function Probe({
  storedChapter,
  nextChapter,
  ready = true,
  contentRef = { current: null },
  onBeforeBack,
}: {
  storedChapter: NavigationChapter;
  nextChapter?: NavigationChapter;
  ready?: boolean;
  contentRef?: { current: ReaderContentHandle | null };
  onBeforeBack?: () => void;
}) {
  current = useReaderChapterNavigation({
    chapterId: storedChapter.id, chapter: storedChapter, previousChapter: undefined, nextChapter,
    readerProgressPersistenceReady: ready, contentRef, openedChapterRef: { current: storedChapter.id },
    onBeforeBack,
  });
  return null;
}

async function render(storedChapter: NavigationChapter, nextChapter?: NavigationChapter) {
  await act(async () => root!.render(
    <QueryClientProvider client={queryClient}><Probe storedChapter={storedChapter} nextChapter={nextChapter} /></QueryClientProvider>,
  ));
}

beforeEach(() => {
  vi.mocked(readServerNovelSource).mockResolvedValue(null);
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  queryClient?.clear();
  useNetworkStore.setState({ connectivity: "online" });
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("opens a stored incomplete chapter offline without automatically downloading it after refresh", async () => {
  mount();
  await render(chapter);
  await render({ ...chapter });
  await act(async () => current.openChapter(chapter));
  expect(enqueueChapterDownload).not.toHaveBeenCalled();
  expect(current.autoDownloadingChapterId).toBeNull();
});

it("navigates to an adjacent stored incomplete body without scheduling a download", async () => {
  mount();
  const nextChapter = { ...chapter, id: 12, position: 2, chapterNumber: "2", path: "/chapter/2" };
  await render({ ...chapter, isDownloaded: true }, nextChapter);
  await act(async () => current.openAdjacent(1));
  expect(navigation.navigate).toHaveBeenCalledWith({ to: "/reader", search: { chapterId: 12 }, replace: true });
  expect(current.initialProgressOverride).toEqual({
    chapterId: 12,
    progress: 0,
    allowProgressReset: true,
  });
  expect(enqueueChapterDownload).not.toHaveBeenCalled();
});

it("prepares a stored incomplete next chapter document without requesting source content", async () => {
  mount();
  const nextChapter = { ...chapter, id: 12, content: "<p>Stored next chapter</p>" };
  queryClient.setQueryData(["chapter", "detail", 12], nextChapter);
  function NextProbe() {
    useNextReaderChapter({
      active: true, nextChapter, currentNovelId: 7, bionicReading: false, currentChapterReady: true,
    });
    return null;
  }
  await act(async () => root!.render(<QueryClientProvider client={queryClient}><NextProbe /></QueryClientProvider>));
  expect(useReaderDocument).toHaveBeenCalledWith("<p>Stored next chapter</p>", false, 12);
  expect(enqueueChapterDownload).not.toHaveBeenCalled();
});

it("still schedules an interactive download when the chapter body is missing", async () => {
  mount();
  await render({ ...chapter, contentBytes: 0 });
  expect(enqueueChapterDownload).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 11, priority: "interactive" }));
  expect(vi.mocked(enqueueChapterDownload).mock.calls[0][0]).not.toHaveProperty("serverOnly");
  expect(current.autoDownloadingChapterId).toBe(11);
});

it("cancels an admitted VPN chapter handle when leaving the reader without cancelling an unrelated scheduler task", async () => {
  mount();
  const cancel = vi.spyOn(taskScheduler, "cancel");
  await act(async () => root!.render(<QueryClientProvider client={queryClient}>
    <Probe storedChapter={{ ...chapter, contentBytes: 0 }} ready={false} />
  </QueryClientProvider>));
  await act(async () => { current.handleReaderBack(); });
  expect(cancelChapterDownloadBatches).toHaveBeenCalledExactlyOnceWith(["download"]);
  expect(cancel).not.toHaveBeenCalled();
  expect(current.autoDownloadingChapterId).toBeNull();
});

it("shows a retryable failure instead of staying busy when the chapter download rejects", async () => {
  mount();
  vi.mocked(enqueueChapterDownload).mockImplementationOnce(() => ({
    id: "download", promise: Promise.reject(new Error("Source failed")),
  }) as ReturnType<typeof enqueueChapterDownload>);
  await render({ ...chapter, contentBytes: 0 });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(current.chapterUnavailable).toEqual({ reason: "failed", message: "Source failed" });
  expect(current.awaitingChapterDownload).toBe(false);
  expect(current.autoDownloadingChapterId).toBeNull();

  await act(async () => current.retryChapterDownload());
  expect(enqueueChapterDownload).toHaveBeenCalledTimes(2);
  expect(current.chapterUnavailable).toBeNull();
  expect(current.awaitingChapterDownload).toBe(true);
});

it("allows the source only on the retry of a chapter the content server lacks", async () => {
  mount();
  vi.mocked(enqueueChapterDownload).mockImplementationOnce(() => ({
    id: "download", promise: Promise.reject(new Error("This chapter is not on the content server.")),
  }) as ReturnType<typeof enqueueChapterDownload>);
  await render({ ...chapter, contentBytes: 0 });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(vi.mocked(enqueueChapterDownload).mock.calls[0][0]).not.toHaveProperty("sourceFallback");

  await act(async () => current.retryChapterDownload());
  expect(enqueueChapterDownload).toHaveBeenCalledTimes(2);
  expect(vi.mocked(enqueueChapterDownload).mock.calls[1][0]).toMatchObject({ id: 11, sourceFallback: true });
});

it("reports an offline chapter without a stored body as unavailable instead of busy", async () => {
  mount();
  useNetworkStore.setState({ connectivity: "offline" });
  await render({ ...chapter, contentBytes: 0 });
  expect(current.chapterUnavailable).toEqual({ reason: "offline" });
  expect(current.awaitingChapterDownload).toBe(false);
});


it("uses the common downloader for an opened content-server chapter", async () => {
  mount();
  vi.mocked(readServerNovelSource).mockResolvedValue({ serverUrl: "https://content.example", workId: "work" });
  await render({ ...chapter, contentBytes: 0 });
  expect(enqueueChapterDownload).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 11, priority: "interactive" }));
  expect(vi.mocked(enqueueChapterDownload).mock.calls[0][0]).not.toHaveProperty("serverOnly");
  expect(readServerNovelSource).not.toHaveBeenCalled();
});

it("uses the common downloader for an adjacent content-server chapter", async () => {
  mount();
  vi.mocked(readServerNovelSource).mockResolvedValue({ serverUrl: "https://content.example", workId: "work" });
  const nextChapter = { ...chapter, id: 12, position: 2, chapterNumber: "2", path: "/chapter/2", contentBytes: 0 };
  await render(chapter, nextChapter);
  await act(async () => current.openAdjacent(1));
  expect(navigation.navigate).toHaveBeenCalledWith({ to: "/reader", search: { chapterId: 12 }, replace: true });
  expect(current.initialProgressOverride).toEqual({
    chapterId: 12,
    progress: 0,
    allowProgressReset: true,
  });
  expect(enqueueChapterDownload).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 12, chapterPath: "/chapter/2", priority: "interactive" }));
  expect(vi.mocked(enqueueChapterDownload).mock.calls[0][0]).not.toHaveProperty("serverOnly");
});

it("does not start a download when the reader closes while loading its work", async () => {
  mount();
  const novel = await getNovelById(7);
  let resolveNovel!: (novel: Awaited<ReturnType<typeof getNovelById>>) => void;
  vi.mocked(getNovelById).mockReturnValueOnce(new Promise(resolve => { resolveNovel = resolve; }));
  await act(async () => root!.render(<QueryClientProvider client={queryClient}>
    <Probe storedChapter={{ ...chapter, contentBytes: 0 }} ready={false} />
  </QueryClientProvider>));
  await act(async () => { current.handleReaderBack(); });
  await act(async () => { resolveNovel(novel); });
  expect(enqueueChapterDownload).not.toHaveBeenCalled();
  expect(current.autoDownloadingChapterId).toBeNull();
});

it("completes the current chapter synchronously before awaiting adjacent lookup on forward advance", async () => {
  mount();
  let resolveAdjacent!: (value: null) => void;
  vi.mocked(getAdjacentChapter).mockReturnValueOnce(new Promise((resolve) => { resolveAdjacent = resolve; }));
  const completeIfAtEnd = vi.fn(() => true);
  const contentRef = {
    current: {
      completeIfAtEnd,
      patchMediaElements: vi.fn(),
      scrollByPage: vi.fn(),
      scrollToStart: vi.fn(),
    },
  };
  await act(async () => root!.render(<QueryClientProvider client={queryClient}>
    <Probe storedChapter={{ ...chapter, isDownloaded: true }} contentRef={contentRef} />
  </QueryClientProvider>));

  const pending = current.openAdjacent(1);
  expect(completeIfAtEnd).toHaveBeenCalledOnce();
  resolveAdjacent(null);
  await act(async () => { await pending; });
  expect(navigation.navigate).not.toHaveBeenCalled();
});

it("runs onBeforeBack on reader back and pops or replaces cleanly when returning to novel", async () => {
  mount();
  const historyGo = vi.fn();
  Object.assign(window, { history: { go: historyGo, length: 2, back: vi.fn() } });
  const onBeforeBack = vi.fn();
  await act(async () => root!.render(<QueryClientProvider client={queryClient}>
    <Probe storedChapter={{ ...chapter, isDownloaded: true }} onBeforeBack={onBeforeBack} />
  </QueryClientProvider>));

  recordAppNavigationEntry({ historyIndex: 0, href: "/", pathname: "/" });
  recordAppNavigationEntry({ historyIndex: 1, href: "/reader?chapterId=11", pathname: "/reader" });
  await act(async () => { current.handleBackToNovel(7); });
  expect(onBeforeBack).toHaveBeenCalledOnce();
  expect(navigation.navigate).toHaveBeenCalledWith({ to: "/novel", search: { id: 7 }, replace: true });

  navigation.navigate.mockClear();
  recordAppNavigationEntry({ historyIndex: 0, href: "/novel?id=7", pathname: "/novel" });
  recordAppNavigationEntry({ historyIndex: 1, href: "/reader?chapterId=11", pathname: "/reader" });
  await act(async () => { current.handleBackToNovel(7); });
  expect(onBeforeBack).toHaveBeenCalledTimes(2);
  expect(historyGo).toHaveBeenCalledWith(-1);
  expect(navigation.navigate).not.toHaveBeenCalled();
});

it("transitions to a not-found state instead of awaiting download when the parent novel is missing", async () => {
  mount();
  Object.assign(window, { history: { go: vi.fn(), length: 1, back: vi.fn() } });
  vi.mocked(getNovelById).mockResolvedValueOnce(null);
  await render({ ...chapter, contentBytes: 0 });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(enqueueChapterDownload).not.toHaveBeenCalled();
  expect(current.chapterUnavailable).toEqual({ reason: "not-found" });
  expect(current.awaitingChapterDownload).toBe(false);
  expect(current.autoDownloadingChapterId).toBeNull();

  await act(async () => { current.handleReaderBack(); });
  expect(navigation.navigate).toHaveBeenCalledWith({ to: "/" });
});
