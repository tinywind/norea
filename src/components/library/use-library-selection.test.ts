import { beforeEach, expect, it, vi } from "vitest";

interface Mutation {
  mutationFn: (input: string) => Promise<number>;
  onSettled?: () => void;
}
const mocks = vi.hoisted(() => ({
  mutations: [] as Mutation[],
  selected: new Set([1]),
  setSelected: vi.fn(),
  selecting: false,
  setSelecting: vi.fn(),
  listIds: vi.fn(),
  getNovel: vi.fn(),
  t: vi.fn((key: string) => key),
  invalidate: vi.fn(async () => undefined),
  addCategory: vi.fn(async () => undefined),
  removeCategory: vi.fn(async () => undefined),
  listUnqueued: vi.fn(),
  queued: new Set<number>(),
  submit: vi.fn(() => ({ id: "request", materialized: Promise.resolve(), promise: Promise.resolve() })),
  setNovelsRead: vi.fn(),
  confirm: vi.fn(),
  restoreRead: vi.fn(async () => ({ rowsAffected: 0, chunks: 0 })),
  refreshBatch: vi.fn(),
  serverSource: vi.fn(async () => null),
  undoToast: vi.fn(),
  invalidateReadState: vi.fn(async (_client: unknown, _scope: { novelId: number }) => undefined),
}));
vi.mock("react", () => ({
  useCallback: (callback: unknown) => callback,
  useEffect: vi.fn(),
  useState: (initial: unknown) => typeof initial === "function"
    ? [mocks.selected, mocks.setSelected]
    : [mocks.selecting, mocks.setSelecting],
  useRef: (current: unknown) => ({ current }),
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: mocks.invalidate }),
  useMutation: (mutation: Mutation) => {
    mocks.mutations.push(mutation);
    return mutation;
  },
}));
vi.mock("../../lib/android-back-navigation", () => ({ useOverlayBackNavigation: vi.fn() }));
vi.mock("@mantine/notifications", () => ({ notifications: { show: vi.fn() } }));
vi.mock("../../i18n", () => ({ useTranslation: () => ({ t: mocks.t }) }));
vi.mock("../../db/queries/category", () => ({ addNovelsToCategory: mocks.addCategory, removeNovelsFromCategory: mocks.removeCategory }));
vi.mock("../../db/queries/novel", () => ({
  getNovelById: mocks.getNovel,
  listLibraryNovelIds: mocks.listIds,
  listNovelsByIds: async (ids: number[]) => (await Promise.all(ids.map((id) => mocks.getNovel(id)))).filter(Boolean),
  setNovelInLibrary: vi.fn(),
}));
vi.mock("../../store/content-deletion", () => ({ confirmContentDeletion: vi.fn() }));
vi.mock("../../db/queries/chapter", () => ({
  hasStoredChapterContent: (chapter: { isDownloaded?: boolean; contentBytes?: number; mediaBytes?: number }) =>
    Boolean(chapter.isDownloaded) || (chapter.contentBytes ?? 0) > 0 || (chapter.mediaBytes ?? 0) > 0,
  listLibraryDownloadChaptersByNovels: vi.fn(async () => new Map()),
  listUnqueuedChapterDownloads: mocks.listUnqueued,
  restoreChapterReadStates: mocks.restoreRead,
  setNovelsReadState: mocks.setNovelsRead,
}));
vi.mock("../ui/ConfirmDialog", () => ({ useConfirm: () => mocks.confirm }));
vi.mock("../read-state-undo-toast", () => ({ showReadStateUndoToast: mocks.undoToast }));
vi.mock("../../lib/reader-query-invalidation", () => ({ invalidateChapterReadStateQueries: mocks.invalidateReadState }));
vi.mock("../../lib/updates/update-index-events", () => ({ markUpdatesIndexDirty: vi.fn() }));
vi.mock("../../lib/tasks/chapter-download", () => ({ isChapterDownloadQueued: (id: number) => mocks.queued.has(id) }));
vi.mock("../../lib/tasks/chapter-download-requests", () => ({ submitChapterDownloadRequest: mocks.submit }));
vi.mock("../../lib/tasks/novel-full-refresh", () => ({ refreshSelectedNovelsMetadata: mocks.refreshBatch }));
vi.mock("../../lib/content-sync/novel-source", () => ({ readServerNovelSource: mocks.serverSource }));
import { useLibrarySelection } from "./use-library-selection";
import { notifications } from "@mantine/notifications";
import { useOverlayBackNavigation } from "../../lib/android-back-navigation";
import { confirmContentDeletion } from "../../store/content-deletion";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.mutations.length = 0;
  mocks.selected = new Set([1]);
  mocks.selecting = false;
  mocks.listIds.mockReset().mockResolvedValue([]);
  mocks.listUnqueued.mockReset().mockResolvedValue([]);
  mocks.queued = new Set();
  mocks.refreshBatch.mockReset().mockReturnValue({ id: "batch-1", promise: Promise.resolve({ refreshed: 1, skippedLocal: 0, failedIds: [] }) });
  mocks.serverSource.mockReset().mockResolvedValue(null);
  mocks.getNovel.mockReset().mockImplementation(async (id: number) => ({ id, name: `Novel ${id}`, pluginId: "source", path: `/work/${id}`, isLocal: false }));
});

it("delegates selected metadata refresh to the queued batch task and retains only failures", async () => {
  mocks.refreshBatch.mockImplementation((options: { onNovelSettled?: (id: number) => void; taskTitle: (novel: { id: number; name: string }) => string }) => {
    expect(options.taskTitle({ id: 1, name: "Novel 1" })).toBe("tasks.task.refreshNovelMetadataFull");
    options.onNovelSettled?.(1);
    return { id: "batch-1", promise: Promise.resolve({ refreshed: 2, skippedLocal: 1, failedIds: [3] }) };
  });
  const selection = useLibrarySelection({}, "nameAsc");
  const mutation = selection.refreshAllMetadataMutation as unknown as {
    mutationFn: (input: { novelIds: number[] }) => Promise<{ refreshed: number; skippedLocal: number; failedIds: number[] }>;
    onSuccess: (outcome: { refreshed: number; skippedLocal: number; failedIds: number[] }) => void;
    onError: (error: unknown) => void;
  };
  const outcome = await mutation.mutationFn({ novelIds: [1, 2, 3, 4, 1] });
  expect(mocks.refreshBatch).toHaveBeenCalledWith(expect.objectContaining({
    novelIds: [1, 2, 3, 4, 1],
    aggregateTaskTitle: "novel.refreshAllDetails",
    pluginNotLoadedMessage: "source.pluginNotLoaded",
  }));
  expect(outcome).toEqual({ refreshed: 2, skippedLocal: 1, failedIds: [3] });
  expect(mocks.invalidate).toHaveBeenCalledWith({ queryKey: ["novel", "detail", 1] });
  expect(mocks.invalidate).toHaveBeenCalledWith({ queryKey: ["novel", "detail", 1, "chapters"] });
  mutation.onSuccess(outcome);
  expect(mocks.setSelected).toHaveBeenLastCalledWith(new Set([3]));
  expect(mocks.setSelecting).not.toHaveBeenCalledWith(false);
  mutation.onError(new DOMException("Task was cancelled.", "AbortError"));
  expect(vi.mocked(notifications.show)).toHaveBeenCalledTimes(1);
});

it("leaves selection mode after the selected metadata refresh succeeds", async () => {
  const selection = useLibrarySelection({}, "nameAsc");
  const mutation = selection.refreshAllMetadataMutation as unknown as {
    mutationFn: (input: { novelIds: number[] }) => Promise<{ refreshed: number; skippedLocal: number; failedIds: number[] }>;
    onSuccess: (outcome: { refreshed: number; skippedLocal: number; failedIds: number[] }) => void;
  };
  const outcome = await mutation.mutationFn({ novelIds: [1] });
  mutation.onSuccess(outcome);
  expect(mocks.setSelected).toHaveBeenLastCalledWith(new Set());
  expect(mocks.setSelecting).toHaveBeenLastCalledWith(false);
});

it("applies category additions and removals without removing novels from the library", async () => {
  const selection = useLibrarySelection({}, "nameAsc");
  type Input = { add: number[]; novelIds: number[]; remove: number[] };
  const change = selection.assignCategoryMutation as unknown as {
    mutationFn: (input: Input) => Promise<void>;
    onSuccess: (result: void, input: Input) => void;
  };
  const input = { add: [3], novelIds: [1, 2], remove: [7] };
  await change.mutationFn(input);
  expect(mocks.addCategory).toHaveBeenCalledWith([1, 2], 3);
  expect(mocks.removeCategory).toHaveBeenCalledWith([1, 2], 7);
  change.onSuccess(undefined, input);
  expect(mocks.invalidate).toHaveBeenCalledWith({ queryKey: ["category"] });
  expect(mocks.invalidate).toHaveBeenCalledWith({ queryKey: ["novel", "library"] });
  expect(mocks.setSelected).toHaveBeenLastCalledWith(new Set());
  expect(mocks.setSelecting).toHaveBeenLastCalledWith(false);
  expect(vi.mocked(notifications.show)).toHaveBeenCalledWith(expect.objectContaining({ message: "library.categoryAction.done" }));
});

it("selects every matching work beyond the visible library page", async () => {
  const filter = { search: "series", sourceId: "source", categoryId: 4, unreadOnly: true };
  const ids = Array.from({ length: 250 }, (_, index) => index + 10);
  mocks.listIds.mockResolvedValue(ids);
  useLibrarySelection(filter, "nameAsc");
  await expect(mocks.mutations[3]!.mutationFn("")).resolves.toBe(250);
  expect(mocks.listIds).toHaveBeenCalledWith(filter);
  expect(mocks.setSelected).toHaveBeenLastCalledWith(new Set(ids));
});

it("does not restore a selection cleared while the full list was loading", async () => {
  let resolve!: (ids: number[]) => void;
  mocks.listIds.mockReturnValue(new Promise<number[]>(done => { resolve = done; }));
  const selection = useLibrarySelection({}, "nameAsc");
  const pending = mocks.mutations[3]!.mutationFn("");
  selection.clearSelection();
  resolve([1, 2, 3]);
  await pending;
  expect(mocks.setSelected).toHaveBeenCalledTimes(1);
  expect(mocks.setSelected).toHaveBeenCalledWith(new Set());
});

it("clears a stale selection when the filtered result is empty", async () => {
  useLibrarySelection({ search: "missing" }, "nameAsc");
  await mocks.mutations[3]!.mutationFn("");
  expect(mocks.setSelected).toHaveBeenLastCalledWith(new Set());
});

it("exits selection mode on back only while selection mode is on", () => {
  const selection = useLibrarySelection({}, "nameAsc");
  expect(useOverlayBackNavigation).toHaveBeenLastCalledWith(true, selection.exitSelection);
  vi.mocked(useOverlayBackNavigation).mock.lastCall![1]();
  expect(mocks.setSelected).toHaveBeenLastCalledWith(new Set());
  expect(mocks.setSelecting).toHaveBeenLastCalledWith(false);

  mocks.selected = new Set();
  useLibrarySelection({}, "nameAsc");
  expect(useOverlayBackNavigation).toHaveBeenLastCalledWith(false, expect.any(Function));
  mocks.selecting = true;
  expect(useLibrarySelection({}, "nameAsc").selectionMode).toBe(true);
  expect(useOverlayBackNavigation).toHaveBeenLastCalledWith(true, expect.any(Function));
  mocks.selecting = false;
  mocks.selected = new Set([1]);
  useLibrarySelection({}, "nameAsc", false);
  expect(useOverlayBackNavigation).toHaveBeenLastCalledWith(false, expect.any(Function));
});

it("sizes the remove-from-library download option with the exact stored chapter count", async () => {
  useLibrarySelection({}, "nameAsc");
  const remove = mocks.mutations[2] as unknown as {
    mutationFn: (input: { downloadedCount?: number; novelIds: number[] }) => Promise<boolean>;
  };
  await remove.mutationFn({ downloadedCount: 0, novelIds: [1, 2] });
  expect(confirmContentDeletion).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "library", ids: [1, 2], downloadedCount: 0 }));
  await remove.mutationFn({ downloadedCount: 12, novelIds: [3] });
  expect(confirmContentDeletion).toHaveBeenLastCalledWith(expect.objectContaining({ ids: [3], downloadedCount: 12 }));
});

interface DownloadOnceOutcome { queued: number; skippedLocal: number }
interface DownloadOnceMutation {
  mutationFn: (input: { novelIds: number[] }) => Promise<DownloadOnceOutcome>;
  onSuccess: (outcome: DownloadOnceOutcome) => void;
}
const chapterRow = (id: number, position: number) =>
  ({ id, position, path: `/c/${id}`, name: `Chapter ${id}`, chapterNumber: null, contentType: "html" });

it("queues every unqueued chapter of each selected source novel once at user priority", async () => {
  const fullPage = Array.from({ length: 500 }, (_, index) => chapterRow(index + 100, 600 - index));
  mocks.getNovel.mockImplementation(async (id: number) =>
    id === 9 ? null : { id, name: `Novel ${id}`, pluginId: "source", path: `/work/${id}`, isLocal: id === 3 });
  mocks.listUnqueued.mockImplementation(async (novelId: number, after: number) => {
    if (novelId === 1) return after === 0 ? fullPage : [chapterRow(700, 1)];
    return novelId === 2 ? [chapterRow(800, 2), chapterRow(801, 1)] : [];
  });
  mocks.queued = new Set([801]);
  useLibrarySelection({}, "nameAsc");
  const mutation = mocks.mutations[4] as unknown as DownloadOnceMutation;

  await expect(mutation.mutationFn({ novelIds: [1, 2, 3, 9] })).resolves.toEqual({ queued: 502, skippedLocal: 1 });
  expect(mocks.listUnqueued.mock.calls.filter(([novelId]) => novelId === 1)).toEqual([[1, 0], [1, 599]]);
  expect(mocks.listUnqueued.mock.calls.filter(([novelId]) => novelId === 2)).toEqual([[2, 0]]);
  expect(mocks.listUnqueued.mock.calls).toHaveLength(3);
  expect(mocks.submit).toHaveBeenCalledTimes(2);
  const calls = mocks.submit.mock.calls as unknown as [{ novelIds: number[]; prepare: () => Promise<{ jobs: Array<{ id: number; priority: string }>; materializeAllTasks?: boolean }> }][];
  const first = await calls[0]![0].prepare();
  expect(calls[0]![0].novelIds).toEqual([1]);
  expect(first.materializeAllTasks).toBe(true);
  expect(first.jobs).toHaveLength(501);
  expect(first.jobs[0]).toMatchObject({ id: 700, priority: "user", novelId: 1 });
  expect(first.jobs.every((job) => job.priority === "user")).toBe(true);
  expect((await calls[1]![0].prepare()).jobs.map((job) => job.id)).toEqual([800]);
});

it("keeps selection until the one-time download queue accepts its chapters", async () => {
  mocks.listUnqueued.mockResolvedValue([chapterRow(11, 1)]);
  let accept!: () => void;
  const materialized = new Promise<void>(resolve => { accept = resolve; });
  mocks.submit.mockReturnValueOnce({ id: "waiting", materialized, promise: Promise.resolve() });
  const mutation = useLibrarySelection({}, "nameAsc").downloadOnceMutation as unknown as DownloadOnceMutation;
  let completed = false;
  const pending = mutation.mutationFn({ novelIds: [1] }).then(outcome => { completed = true; mutation.onSuccess(outcome); });
  try {
    await vi.waitFor(() => expect(mocks.submit).toHaveBeenCalledOnce());
    expect(completed).toBe(false);
    expect(mocks.setSelected).not.toHaveBeenCalled();
    expect(mocks.setSelecting).not.toHaveBeenCalled();
    accept();
    await pending;
    expect(mocks.setSelected).toHaveBeenLastCalledWith(new Set());
    expect(mocks.setSelecting).toHaveBeenLastCalledWith(false);
  } finally { accept(); await pending; }
});

it("keeps selected novels available to retry when download queue publication fails", async () => {
  mocks.listUnqueued.mockResolvedValue([chapterRow(11, 1)]);
  const failure = new Error("Queue publication failed");
  const materialized = Promise.reject(failure);
  void materialized.catch(() => undefined);
  mocks.submit.mockReturnValueOnce({ id: "failed", materialized, promise: Promise.resolve() });
  const mutation = useLibrarySelection({}, "nameAsc").downloadOnceMutation as unknown as DownloadOnceMutation;
  await expect(mutation.mutationFn({ novelIds: [1] })).rejects.toBe(failure);
  expect(mocks.setSelected).not.toHaveBeenCalled();
  expect(mocks.setSelecting).not.toHaveBeenCalled();
});

it("reports the queued chapters, the local works skipped, and when nothing was left to queue", () => {
  useLibrarySelection({}, "nameAsc");
  const mutation = mocks.mutations[4] as unknown as DownloadOnceMutation;
  mutation.onSuccess({ queued: 12, skippedLocal: 0 });
  expect(vi.mocked(notifications.show)).toHaveBeenLastCalledWith({ color: "ok", message: "library.downloadOnce.done" });
  expect(mocks.t).toHaveBeenCalledWith("library.downloadOnce.done", { count: 12 });
  expect(mocks.setSelecting).toHaveBeenLastCalledWith(false);
  mutation.onSuccess({ queued: 4, skippedLocal: 2 });
  expect(mocks.t).toHaveBeenCalledWith("library.downloadOnce.doneSkippedLocal", { count: 4, skipped: 2 });
  mutation.onSuccess({ queued: 0, skippedLocal: 1 });
  expect(vi.mocked(notifications.show)).toHaveBeenLastCalledWith({ color: "warn", message: "library.downloadOnce.nothingSkippedLocal" });
  mutation.onSuccess({ queued: 0, skippedLocal: 0 });
  expect(vi.mocked(notifications.show)).toHaveBeenLastCalledWith({ color: "warn", message: "library.downloadOnce.nothing" });
});

it("marks whole novels read, refreshes each one, and offers Undo for the chapters it changed", async () => {
  useLibrarySelection({}, "nameAsc");
  const undo = mocks.mutations[5] as unknown as { mutate: (input: unknown) => void };
  undo.mutate = vi.fn();
  const mark = mocks.mutations[6] as unknown as {
    mutationFn: (input: { novelIds: number[]; unread: boolean }) => Promise<unknown>;
    onSuccess: (result: { rowsAffected: number; previous: Array<{ id: number }> }, input: { novelIds: number[]; unread: boolean }) => void;
  };
  const previous = [{ id: 11, unread: true, progress: 0 }];
  mocks.setNovelsRead.mockResolvedValue({ rowsAffected: 1, chunks: 1, previous });
  await mark.mutationFn({ novelIds: [1, 2], unread: false });
  expect(mocks.setNovelsRead).toHaveBeenCalledWith([1, 2], false, 50_000);

  mark.onSuccess({ rowsAffected: 1, previous }, { novelIds: [1, 2], unread: false });
  expect(mocks.setSelecting).toHaveBeenLastCalledWith(false);
  expect(mocks.invalidateReadState.mock.calls.map(([, scope]) => scope)).toEqual([{ novelId: 1 }, { novelId: 2 }]);
  expect(mocks.t).toHaveBeenCalledWith("library.readState.markedRead", { chapters: 1, count: 2 });
  const toast = mocks.undoToast.mock.calls[0]![0] as { onUndo: () => void };
  toast.onUndo();
  expect(undo.mutate).toHaveBeenCalledWith({ novelIds: [1, 2], previous });

  mark.onSuccess({ rowsAffected: 0, previous: [] }, { novelIds: [3], unread: true });
  expect(mocks.undoToast).toHaveBeenCalledTimes(1);
  expect(vi.mocked(notifications.show)).toHaveBeenLastCalledWith({ color: "ok", message: "library.readState.markedUnread" });
});

it("waits for consent before changing more chapters than Undo can restore", async () => {
  useLibrarySelection({}, "nameAsc");
  const mark = mocks.mutations[6] as unknown as {
    mutationFn: (input: { novelIds: number[]; unread: boolean }) => Promise<unknown>;
  };
  const needsConfirmation = { confirmationChapterCount: 50_001, previous: [], rowsAffected: 0, chunks: 0 };
  mocks.setNovelsRead.mockResolvedValueOnce(needsConfirmation);
  mocks.confirm.mockResolvedValueOnce(false);
  const input = { novelIds: [3], unread: true };
  await expect(mark.mutationFn(input)).resolves.toBe(null);
  expect(mocks.setNovelsRead).toHaveBeenCalledTimes(1);

  mocks.setNovelsRead.mockResolvedValueOnce(needsConfirmation)
    .mockResolvedValueOnce({ rowsAffected: 50_001, chunks: 1, previous: [] });
  mocks.confirm.mockResolvedValueOnce(true);
  await expect(mark.mutationFn(input)).resolves.toMatchObject({ rowsAffected: 50_001 });
  expect(mocks.setNovelsRead).toHaveBeenLastCalledWith([3], true, 50_001);
});
