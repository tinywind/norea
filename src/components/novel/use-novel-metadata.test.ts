import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  mutations: [] as { mutationFn: () => Promise<unknown>; onSuccess: (result: never) => Promise<void> | void }[],
  queryClient: { setQueryData: vi.fn(), invalidateQueries: vi.fn(), cancelQueries: vi.fn(), getQueryData: vi.fn() },
  source: vi.fn(), refresh: vi.fn(), refreshSource: vi.fn(), cover: vi.fn(), plugin: vi.fn(), loadPlugins: vi.fn(), library: vi.fn(),
  enqueue: vi.fn(), enqueueServer: vi.fn(), sync: vi.fn(), confirmDeletion: vi.fn(), check: vi.fn(), isTauri: false,
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => mocks.queryClient,
  useMutation: (options: (typeof mocks.mutations)[number]) => { mocks.mutations.push(options); return options; },
}));
vi.mock("react", () => ({ useState: (value: () => unknown) => [value(), vi.fn()], useEffect: vi.fn() }));
vi.mock("../../i18n", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("../../db/queries/novel", () => ({ setNovelInLibrary: mocks.library }));
vi.mock("../../lib/content-sync/novel-source", () => ({ readServerNovelSource: mocks.source }));
vi.mock("../../lib/content-sync/work-refresh", () => ({ syncServerNovelOnOpen: mocks.refresh, refreshServerNovelFromSource: mocks.refreshSource }));
vi.mock("../../lib/novel-cover-storage", () => ({ saveNovelCoverFromSource: mocks.cover }));
vi.mock("../../lib/plugins/manager", () => ({ pluginManager: { getPlugin: mocks.plugin, getPluginForExecutor: mocks.plugin, loadInstalledFromDb: mocks.loadPlugins } }));
vi.mock("../../lib/plugins/sync-novel", () => ({ getSourceDuplicateChapterInfo: () => [], syncNovelFromSource: mocks.sync }));
vi.mock("../../lib/tauri-runtime", () => ({ isTauriRuntime: () => mocks.isTauri }));
vi.mock("../../lib/tasks/scheduler", () => ({ taskScheduler: { enqueueSource: mocks.enqueueServer } }));
vi.mock("../../lib/tasks/source-tasks", () => ({ enqueueSourceTask: mocks.enqueue }));
vi.mock("../../lib/updates/update-index-events", () => ({ markUpdatesIndexDirty: vi.fn() }));
vi.mock("../../lib/updates/check-library-updates", () => ({ checkNovelForNewChapters: mocks.check }));
vi.mock("../../store/content-deletion", () => ({ confirmContentDeletion: mocks.confirmDeletion }));

import type { SyncServerNovelResult } from "../../lib/content-sync/work-refresh";
import { useNovelMetadata } from "./use-novel-metadata";

const syncedChanged: SyncServerNovelResult = { changed: true, metadataInstalled: false, chaptersAffected: 1 };
const syncedUnchanged: SyncServerNovelResult = { changed: false, metadataInstalled: false, chaptersAffected: 0 };

const novel = { id: 3, name: "Novel", path: "/novel", pluginId: "source-a", sourceNovelId: "novel-a", cover: "https://source/cover.jpg", isLocal: false, inLibrary: false };
beforeEach(() => {
  vi.clearAllMocks();
  mocks.mutations.length = 0;
  mocks.isTauri = false;
  mocks.source.mockResolvedValue({ serverUrl: "http://original", workId: "work-a" });
  mocks.refresh.mockReset().mockResolvedValue(syncedChanged);
  mocks.refreshSource.mockReset().mockResolvedValue(false);
  mocks.cover.mockResolvedValue(undefined);
  mocks.plugin.mockReturnValue(undefined);
  mocks.loadPlugins.mockReset().mockResolvedValue(undefined);
  mocks.enqueue.mockImplementation(options => ({ promise: options.run({ signal: new AbortController().signal, executor: "background" }) }));
  mocks.enqueueServer.mockImplementation(options => ({ id: "server-task", promise: options.run({ signal: new AbortController().signal, executor: "server:0" }) }));
  mocks.sync.mockResolvedValue({ duplicateChapters: [] });
  mocks.check.mockReset().mockReturnValue({ promise: Promise.resolve({ duplicateChapters: [] }) });
});

it("refreshes a bound work on its server through the task queue without requiring an installed source plugin", async () => {
  useNovelMetadata(3, novel);
  await mocks.mutations[1]!.mutationFn();
  expect(mocks.refresh).toHaveBeenCalledWith(3, expect.any(AbortSignal), expect.any(Function), 30);
  expect(mocks.enqueueServer).toHaveBeenCalledWith(expect.objectContaining({
    kind: "source.checkLibraryUpdates",
    priority: "user",
    serverLane: true,
    title: "tasks.task.checkUpdates",
    subject: expect.objectContaining({ novelId: 3, novelName: "Novel" }),
  }));
  expect(mocks.check).not.toHaveBeenCalled();
  await mocks.mutations[2]!.mutationFn();
  expect(mocks.refreshSource).toHaveBeenCalledWith(3, "tasks.task.refreshNovelMetadataFull", undefined, { priority: "user", refreshCover: true });
  expect(mocks.enqueueServer).toHaveBeenLastCalledWith(expect.objectContaining({
    kind: "source.refreshNovel",
    priority: "user",
    serverLane: true,
    title: "tasks.task.refreshNovelMetadataFull",
  }));
});

it("checks a bound work's source for new chapters with the same check as Updates", async () => {
  mocks.isTauri = true;
  mocks.plugin.mockReturnValue({ id: "source-a" });
  useNovelMetadata(3, novel);
  await mocks.mutations[1]!.mutationFn();
  expect(mocks.loadPlugins).toHaveBeenCalledOnce();
  expect(mocks.check).toHaveBeenCalledWith({ id: "source-a" }, novel, { priority: "user", title: "tasks.task.checkUpdates" });
  expect(mocks.enqueueServer).not.toHaveBeenCalled();
  expect(mocks.refreshSource).not.toHaveBeenCalled();
});

it("refreshes server-published local metadata through its server binding", async () => {
  useNovelMetadata(3, { ...novel, isLocal: true });
  await mocks.mutations[1]!.mutationFn();
  expect(mocks.refresh).toHaveBeenCalledWith(3, expect.any(AbortSignal), expect.any(Function), 30);
  expect(mocks.enqueueServer).toHaveBeenCalledWith(expect.objectContaining({
    kind: "source.checkLibraryUpdates",
    serverLane: true,
  }));
  expect(mocks.plugin).not.toHaveBeenCalled();
});

it("adds a server work to the library without requesting a cover from the original site", async () => {
  mocks.plugin.mockReturnValue({ id: "source-a" });
  useNovelMetadata(3, novel);
  const mutation = mocks.mutations[0]!;
  const result = await mutation.mutationFn();
  await mutation.onSuccess(result as never);
  expect(mocks.library).toHaveBeenCalledWith(3, true);
  expect(mocks.cover).not.toHaveBeenCalled();
});

it("keeps source cover storage for unbound source-site novels", async () => {
  mocks.source.mockResolvedValue(null);
  mocks.plugin.mockReturnValue({ id: "source-a" });
  mocks.cover.mockResolvedValue(undefined);
  useNovelMetadata(3, novel);
  const mutation = mocks.mutations[0]!;
  const result = await mutation.mutationFn();
  await mutation.onSuccess(result as never);
  expect(mocks.cover).toHaveBeenCalledExactlyOnceWith(
    { id: "source-a" },
    expect.objectContaining({ id: 3, path: "/novel", pluginId: "source-a" }),
    "https://source/cover.jpg",
    {
      priority: "deferred",
      signal: expect.any(AbortSignal),
    },
  );
});

it("attempts source metadata even when the server refresh fails", async () => {
  mocks.refresh.mockRejectedValueOnce(new Error("Server offline"));
  useNovelMetadata(3, novel);
  await expect(mocks.mutations[2]!.mutationFn()).rejects.toThrow("Server offline");
  expect(mocks.refreshSource).toHaveBeenCalledWith(3, "tasks.task.refreshNovelMetadataFull", undefined, { priority: "user", refreshCover: true });
  expect(mocks.enqueueServer).toHaveBeenCalledWith(expect.objectContaining({ kind: "source.refreshNovel", serverLane: true }));
});

it("finishes a source refresh before a delayed optional server refresh", async () => {
  let complete!: (value: SyncServerNovelResult) => void;
  mocks.refresh.mockImplementation(() => new Promise(resolve => { complete = resolve; }));
  mocks.plugin.mockReturnValue({ id: "source-a" });
  useNovelMetadata(3, novel);
  const finished = vi.fn();
  const pending = mocks.mutations[1]!.mutationFn().then(finished);
  await vi.waitFor(() => expect(finished).toHaveBeenCalledWith({ duplicateChapters: [] }));
  expect(mocks.check).toHaveBeenCalledOnce();
  expect((mocks.refresh.mock.calls[0]![2] as () => boolean)()).toBe(false);
  complete(syncedChanged);
  await pending;
  await vi.waitFor(() => expect(mocks.queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["novel", "detail", 3] }));
});

it("reports a source failure before a delayed optional server refresh", async () => {
  let complete!: (value: SyncServerNovelResult) => void;
  const failure = new Error("Source unavailable");
  mocks.refresh.mockImplementation(() => new Promise(resolve => { complete = resolve; }));
  mocks.plugin.mockReturnValue({ id: "source-a" });
  mocks.check.mockReturnValue({ promise: Promise.reject(failure) });
  useNovelMetadata(3, novel);
  const rejected = vi.fn();
  const pending = mocks.mutations[1]!.mutationFn().catch(rejected);
  await vi.waitFor(() => expect(rejected).toHaveBeenCalledWith(failure));
  complete(syncedUnchanged);
  await pending;
});

it("keeps a successful source refresh successful when the optional server fails", async () => {
  mocks.refresh.mockRejectedValue(new Error("Server offline"));
  mocks.plugin.mockReturnValue({ id: "source-a" });
  useNovelMetadata(3, novel);
  await expect(mocks.mutations[1]!.mutationFn()).resolves.toEqual({ duplicateChapters: [] });
});

it("rebuilds the chapter list with a fresh cover, and checks for new chapters through the shared check", async () => {
  mocks.source.mockResolvedValue(null);
  mocks.plugin.mockReturnValue({ id: "source-a" });
  useNovelMetadata(3, novel);
  await mocks.mutations[2]!.mutationFn();
  expect(mocks.sync).toHaveBeenCalledWith(
    { id: "source-a" },
    expect.objectContaining({ path: "/novel" }),
    expect.objectContaining({ chapterRefreshMode: "full", refreshCover: true }),
  );
  await mocks.mutations[1]!.mutationFn();
  expect(mocks.check).toHaveBeenCalledWith({ id: "source-a" }, novel, { priority: "user", title: "tasks.task.checkUpdates" });
  expect(mocks.sync).toHaveBeenCalledOnce();
});

it("asks before removing a library novel and sizes the optional deletions", async () => {
  mocks.confirmDeletion.mockResolvedValue(true);
  useNovelMetadata(3, { ...novel, inLibrary: true });
  const mutation = mocks.mutations[0]! as unknown as { mutationFn: (input?: unknown) => Promise<unknown> };
  await expect(mutation.mutationFn({ downloadedCount: 4, serverWork: false })).resolves.toBeUndefined();
  expect(mocks.confirmDeletion).toHaveBeenCalledWith({
    kind: "library", ids: [3], title: "Novel", downloadedCount: 4, serverWork: false,
  });
  expect(mocks.library).not.toHaveBeenCalled();
});

type ToggleMutation = {
  onMutate: () => Promise<{ previous: unknown; queryKey: unknown } | undefined>;
  onError: (error: Error, variables: undefined, context: unknown) => void;
};

it("shows a novel as added at once and rolls back when the write fails", async () => {
  const record = { ...novel, inLibrary: false };
  mocks.queryClient.getQueryData.mockReturnValue(record);
  useNovelMetadata(3, novel);
  const mutation = mocks.mutations[0]! as unknown as ToggleMutation;
  const context = await mutation.onMutate();
  const [queryKey, update] = mocks.queryClient.setQueryData.mock.calls[0]!;
  expect(update(record)).toEqual({ ...record, inLibrary: true });
  expect(mocks.queryClient.cancelQueries).toHaveBeenCalledWith({ exact: true, queryKey });

  mutation.onError(new Error("Disk full"), undefined, context);
  expect(mocks.queryClient.setQueryData).toHaveBeenLastCalledWith(queryKey, record);
});

it("does not mark a removal before its confirmation", async () => {
  useNovelMetadata(3, { ...novel, inLibrary: true });
  const mutation = mocks.mutations[0]! as unknown as ToggleMutation;
  expect(await mutation.onMutate()).toBeUndefined();
  expect(mocks.queryClient.setQueryData).not.toHaveBeenCalled();
});
