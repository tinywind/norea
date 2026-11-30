import { afterEach, beforeEach, expect, it, vi } from "vitest";
// Load the real reconciliation dependencies before starting timed sync operations.
import "./incoming-chapter-number-reconciliation";
vi.mock("./migration-feed-state", () => ({ listIncomingMigrationSummaries: vi.fn(async () => []) }));
vi.mock("./chapters", () => ({ fetchServerChapters: mocks.chapters }));
vi.mock("../../db/queries/content-sync", () => ({
  listNovelMigrations: vi.fn(async () => []),
  isNovelMigrationSourceHeld: vi.fn(async () => false),
  cacheServerChapters: mocks.cache,
  readWorkSyncCache: vi.fn(async () => null),
  writeWorkSyncCache: vi.fn(),
  readWorkDeletionExclusionsCache: vi.fn(async () => null),
  writeWorkDeletionExclusionsCache: vi.fn(),
  readChapterDeletionExclusionsCache: vi.fn(async () => null),
  writeChapterDeletionExclusionsCache: vi.fn(),
}));
import type { NovelMetadataV1 } from "../work-metadata";

const mocks = vi.hoisted(() => ({
  novel: vi.fn(), source: vi.fn(), read: vi.fn(), install: vi.fn(), cover: vi.fn(), refresh: vi.fn(),
  plugin: vi.fn(), executor: vi.fn(), enqueue: vi.fn(), cancel: vi.fn(), sync: vi.fn(),
  load: vi.fn(), chapters: vi.fn(), cache: vi.fn(), storedCover: vi.fn(), commit: vi.fn(), syncFile: vi.fn(), canPull: vi.fn(), record: vi.fn(),
  settings: { serverUrl: "http://server", deviceName: "Tablet", lookupTimeoutSeconds: 3 },
}));
vi.mock("../../db/queries/novel", () => ({ getNovelById: mocks.novel }));
vi.mock("../../db/work-metadata", () => ({ knownNovelMetadataDirectory: () => "contents/source/Book-book", readWorkMetadataSyncFile: mocks.syncFile }));
vi.mock("./works", async original => ({ ...await original<typeof import("./works")>(), canPullWorkMetadata: mocks.canPull, recordInstalledWorkMetadata: mocks.record }));
vi.mock("../../store/content-sync", () => ({ useContentSyncStore: { getState: () => mocks.settings } }));
vi.mock("./novel-source", () => ({ readServerNovelSource: mocks.source }));
vi.mock("./browse", () => ({ readServerCover: mocks.cover, refreshServerNovel: mocks.refresh }));
vi.mock("./device", () => ({ registerContentDevice: vi.fn(async () => "token") }));
vi.mock("./client", async original => ({ ...await original<typeof import("./client")>(), contentServerRequest: vi.fn() }));
vi.mock("../work-metadata", async original => ({ ...await original<typeof import("../work-metadata")>(), readStoredNovelMetadata: mocks.read, installStoredNovelMetadata: mocks.install, readStoredNovelCover: mocks.storedCover }));
vi.mock("../plugins/manager", () => ({ pluginManager: { getPlugin: mocks.plugin, getPluginForExecutor: mocks.executor, loadInstalledFromDb: mocks.load } }));
vi.mock("../tauri-runtime", () => ({ isTauriRuntime: () => true }));
vi.mock("../plugins/sync-novel", () => ({ syncNovelFromSource: mocks.sync }));
vi.mock("../tasks/source-tasks", () => ({ enqueueSourceTask: mocks.enqueue }));
vi.mock("../tasks/scheduler", () => ({ taskScheduler: { cancel: mocks.cancel } }));

import { isNovelMigrationSourceHeld } from "../../db/queries/content-sync";
import { contentServerRequest, ContentServerError } from "./client";
import { contentWorkId } from "./works";
import { recordServerWorkDeletionExclusion } from "./deletion-exclusions";
import { syncServerNovelOnOpen, refreshServerNovelFromSource } from "./work-refresh";

const chapter = { chapterPath: "/chapter/1", name: "One", chapterNumber: "1", position: 1, page: "1", contentType: "html" as const, releaseTime: null, directory: "1-One" };
const local: NovelMetadataV1 = {
  schemaVersion: 1, identity: { pluginId: "source", novelId: "book", novelPath: "/book" },
  novel: { name: "Book", author: "Author", artist: null, summary: "Local summary", status: null, rating: null, genres: null, isLocal: false },
  cover: null,
  chapters: {},
};
beforeEach(() => {
  vi.clearAllMocks();
  mocks.chapters.mockResolvedValue([chapter]);
  mocks.cache.mockResolvedValue(1);
  mocks.settings.serverUrl = "http://server";
  mocks.novel.mockResolvedValue({ id: 42, ...local.novel, pluginId: "source", sourceNovelId: "book", path: "/book" });
  mocks.source.mockResolvedValue(null);
  mocks.read.mockResolvedValue({ directory: "contents/source/Book-book", metadata: structuredClone(local) });
  mocks.syncFile.mockReset().mockResolvedValue({ pluginId: "source", path: "/book", directory: "contents/source/Book-book", fingerprint: "stored", revision: 1 });
  mocks.canPull.mockReset().mockResolvedValue(true);
  mocks.storedCover.mockReset().mockResolvedValue(null);
  mocks.cover.mockReset().mockResolvedValue(null);
  mocks.install.mockImplementation(async (metadata, _cover, guard) => {
    if (await guard(await mocks.read()) === false) return null;
    mocks.commit(metadata);
    return { metadata };
  });
  mocks.plugin.mockReturnValue({ id: "source", name: "Source" });
  mocks.executor.mockReturnValue({ id: "source" });
  mocks.enqueue.mockImplementation(options => ({ id: "task", promise: options.run({ signal: new AbortController().signal, executor: "background" }) }));
  vi.mocked(contentServerRequest).mockReset();
});
afterEach(() => vi.useRealTimers());

it.each(["response", "install"])("keeps local metadata and chapter availability unchanged after deletion during %s", async phase => {
  const metadata = { ...local, novel: { ...local.novel, summary: "Delayed server summary" } };
  vi.mocked(contentServerRequest).mockResolvedValue({ id: await contentWorkId(local.identity), metadata, hasCover: false });
  const remove = () => recordServerWorkDeletionExclusion("http://server", local.identity);
  if (phase === "response") mocks.chapters.mockImplementationOnce(async () => { await remove(); return [chapter]; });
  else mocks.install.mockImplementationOnce(async (metadata, _cover, guard) => {
    await remove();
    if (await guard(await mocks.read()) === false) return null;
    mocks.commit(metadata);
    return { metadata };
  });
  expect(await syncServerNovelOnOpen(42)).toEqual({ changed: false, metadataInstalled: false, chaptersAffected: 0 });
  expect(mocks.commit).not.toHaveBeenCalled();
  expect(mocks.cache).not.toHaveBeenCalled();
});

it("refreshes only the opened work and retains locally known chapters", async () => {
  const metadata = { ...local, novel: { ...local.novel, summary: "Updated" } };
  const id = await contentWorkId(local.identity);
  vi.mocked(contentServerRequest).mockResolvedValue({ id, metadata, hasCover: false });
  expect(await syncServerNovelOnOpen(42)).toEqual({ changed: true, metadataInstalled: true, chaptersAffected: 1 });
  expect(mocks.cache).toHaveBeenCalledWith(42, [chapter], undefined);
  expect(contentServerRequest).toHaveBeenCalledOnce();
  expect(vi.mocked(contentServerRequest).mock.calls[0]![1]).toBe(`/works/${id}`);
  expect(mocks.install.mock.calls[0]![0]).toMatchObject({ identity: local.identity, novel: { summary: "Updated" } });
  expect(mocks.record).toHaveBeenCalledWith("http://server", expect.objectContaining({ metadata }), false);
});

it("skips metadata and cover transfers on 304 while refreshing chapter availability", async () => {
  vi.mocked(contentServerRequest).mockResolvedValue(undefined);
  expect(await syncServerNovelOnOpen(42)).toEqual({ changed: true, metadataInstalled: false, chaptersAffected: 1 });
  expect(vi.mocked(contentServerRequest).mock.calls[0]?.[2]).toMatchObject({
    headers: { "If-None-Match": expect.stringMatching(/^"[a-f0-9]{64}"$/) }, acceptNotModified: true,
  });
  expect(mocks.cover).not.toHaveBeenCalled();
  expect(mocks.install).not.toHaveBeenCalled();
  expect(mocks.cache).toHaveBeenCalledWith(42, [chapter], undefined);
});

it("retains known metadata when an opened work receives empty server fields", async () => {
  const stored = {
    ...local,
    novel: { ...local.novel, artist: "Artist", status: "Completed", genres: "Fantasy", rating: 4.5 },
    chapters: { "1": "Opening" },
  };
  const incoming = {
    ...local,
    novel: { ...local.novel, name: "Updated title", author: "", artist: " \t ", summary: null, status: null, genres: "", rating: null },
    chapters: { "2": "New chapter" },
  };
  mocks.read.mockResolvedValue({ directory: "contents/source/Book-book", metadata: stored });
  vi.mocked(contentServerRequest).mockResolvedValue({ id: await contentWorkId(local.identity), metadata: incoming, hasCover: false });
  expect(await syncServerNovelOnOpen(42)).toEqual({ changed: true, metadataInstalled: true, chaptersAffected: 1 });
  expect(mocks.commit).toHaveBeenCalledWith({
    ...stored, novel: { ...stored.novel, name: "Updated title" },
    chapters: { "1": "Opening", "2": "New chapter" },
  });
  expect(stored.novel.name).toBe("Book");
  expect(incoming.novel.summary).toBeNull();
});

it("skips installation when a sparse server document contributes no metadata changes", async () => {
  vi.mocked(contentServerRequest).mockResolvedValue({
    id: await contentWorkId(local.identity),
    metadata: { ...local, novel: { ...local.novel, author: null, summary: " \t " } },
    hasCover: false,
  });
  mocks.cache.mockResolvedValue(0);
  expect(await syncServerNovelOnOpen(42)).toEqual({ changed: false, metadataInstalled: false, chaptersAffected: 0 });
  expect(mocks.install).not.toHaveBeenCalled();
});

it("does not reinstall unchanged metadata when the server catalog omits locally known chapters", async () => {
  const chapters = { "1": "Opening", "2": "Second" };
  mocks.read.mockResolvedValue({ directory: "contents/source/Book-book", metadata: { ...local, chapters } });
  vi.mocked(contentServerRequest).mockResolvedValue({ id: await contentWorkId(local.identity), metadata: { ...local, chapters: { "1": "Opening" } }, hasCover: false });
  mocks.cache.mockResolvedValue(0);
  expect(await syncServerNovelOnOpen(42)).toEqual({ changed: false, metadataInstalled: false, chaptersAffected: 0 });
  expect(mocks.commit).not.toHaveBeenCalled();
});

it("installs a server work's metadata again when its files were removed from this device", async () => {
  const source = { serverUrl: "http://server", workId: "work" };
  mocks.source.mockResolvedValue(source);
  mocks.read.mockResolvedValue(null);
  mocks.refresh.mockResolvedValue(42);
  expect(await syncServerNovelOnOpen(42)).toEqual({ changed: true, metadataInstalled: true, chaptersAffected: 0 });
  expect(mocks.refresh).toHaveBeenCalledExactlyOnceWith(source);
  expect(contentServerRequest).not.toHaveBeenCalled();

  mocks.source.mockResolvedValue(null);
  await expect(syncServerNovelOnOpen(42)).rejects.toThrow("Local work metadata is missing");
  expect(mocks.refresh).toHaveBeenCalledOnce();
});

it("does not try a folder-name work identity after an exact identity misses", async () => {
  vi.mocked(contentServerRequest).mockRejectedValueOnce(new ContentServerError(404));
  expect(await syncServerNovelOnOpen(42)).toEqual({ changed: false, metadataInstalled: false, chaptersAffected: 0 });
  expect(contentServerRequest).toHaveBeenCalledOnce();
  expect(mocks.install).not.toHaveBeenCalled();
});

it("does not replace edits made while the server request was in flight", async () => {
  vi.mocked(contentServerRequest).mockImplementationOnce(async () => {
    mocks.read.mockResolvedValue({ directory: "contents/source/Book-book", metadata: { ...local, novel: { ...local.novel, name: "Edited locally" } } });
    return { id: await contentWorkId(local.identity), metadata: { ...local, novel: { ...local.novel, summary: "Server summary" } }, hasCover: false };
  });
  await expect(syncServerNovelOnOpen(42)).resolves.toEqual({ changed: true, metadataInstalled: false, chaptersAffected: 1 });
  expect(mocks.commit).not.toHaveBeenCalled();
  expect(mocks.cache).toHaveBeenCalledWith(42, [chapter], undefined);
});

it("preserves metadata awaiting upload before an ordinary source work is opened", async () => {
  mocks.read.mockResolvedValue({ directory: "contents/source/Book-book", metadata: { ...local, novel: { ...local.novel, summary: "Refreshed source summary" } } });
  mocks.canPull.mockResolvedValue(false);
  vi.mocked(contentServerRequest).mockResolvedValue({ id: await contentWorkId(local.identity), metadata: local, hasCover: false });
  expect(await syncServerNovelOnOpen(42)).toEqual({ changed: true, metadataInstalled: false, chaptersAffected: 1 });
  expect(mocks.install).not.toHaveBeenCalled();
  expect(mocks.commit).not.toHaveBeenCalled();
  expect(mocks.cache).toHaveBeenCalledWith(42, [chapter], undefined);
});

it("preserves an unchanged source refresh completed while server metadata was loading", async () => {
  const originalFile = await mocks.syncFile();
  mocks.syncFile.mockResolvedValueOnce(originalFile).mockResolvedValue({ ...originalFile, revision: 2 });
  vi.mocked(contentServerRequest).mockResolvedValue({ id: await contentWorkId(local.identity), metadata: { ...local, novel: { ...local.novel, summary: "Server summary" } }, hasCover: false });
  expect(await syncServerNovelOnOpen(42)).toEqual({ changed: true, metadataInstalled: false, chaptersAffected: 1 });
  expect(mocks.install).toHaveBeenCalledOnce();
  expect(mocks.commit).not.toHaveBeenCalled();
  expect(mocks.cache).toHaveBeenCalledWith(42, [chapter], undefined);
});

it("keeps unchanged work metadata out of the installation path while refreshing chapter availability", async () => {
  vi.mocked(contentServerRequest).mockResolvedValue({ id: await contentWorkId(local.identity), metadata: structuredClone(local), hasCover: false });
  expect(await syncServerNovelOnOpen(42)).toEqual({ changed: true, metadataInstalled: false, chaptersAffected: 1 });
  expect(mocks.install).not.toHaveBeenCalled();
  expect(mocks.cache).toHaveBeenCalledWith(42, [chapter], undefined);
});

it("does not report a local change when metadata and cached chapters are unchanged", async () => {
  mocks.cache.mockResolvedValue(0);
  vi.mocked(contentServerRequest).mockResolvedValue({ id: await contentWorkId(local.identity), metadata: structuredClone(local), hasCover: false });
  expect(await syncServerNovelOnOpen(42)).toEqual({ changed: false, metadataInstalled: false, chaptersAffected: 0 });
  expect(mocks.install).not.toHaveBeenCalled();
});

it("skips conflicting server metadata without failing the installation transaction", async () => {
  let guardResult: unknown = "not called";
  mocks.cache.mockResolvedValue(0);
  mocks.install.mockImplementation(async (_metadata, _cover, guard) => {
    guardResult = await guard({ directory: "contents/source/Book-book", metadata: { ...local, novel: { ...local.novel, name: "Edited locally" } } });
    return null;
  });
  vi.mocked(contentServerRequest).mockResolvedValue({ id: await contentWorkId(local.identity), metadata: { ...local, novel: { ...local.novel, summary: "Server summary" } }, hasCover: false });
  expect(await syncServerNovelOnOpen(42)).toEqual({ changed: false, metadataInstalled: false, chaptersAffected: 0 });
  expect(guardResult).toBe(false);
});

it("does not reinstall an identical cover when the work is opened again", async () => {
  const metadata = { ...local, cover: { fileName: "cover.jpg", contentType: "image/jpeg" } };
  mocks.read.mockResolvedValue({ directory: "contents/source/Book-book", metadata });
  mocks.storedCover.mockResolvedValue(new Uint8Array([1, 2, 3]));
  mocks.cover.mockResolvedValue({ bytes: new Uint8Array([1, 2, 3]), contentType: "image/jpeg" });
  vi.mocked(contentServerRequest).mockResolvedValue({ id: await contentWorkId(local.identity), metadata, hasCover: true });
  expect(await syncServerNovelOnOpen(42)).toEqual({ changed: true, metadataInstalled: false, chaptersAffected: 1 });
  expect(mocks.install).not.toHaveBeenCalled();
});

it("installs changed cover bytes even when their metadata is unchanged", async () => {
  const metadata = { ...local, cover: { fileName: "cover.jpg", contentType: "image/jpeg" } };
  mocks.read.mockResolvedValue({ directory: "contents/source/Book-book", metadata });
  mocks.storedCover.mockResolvedValue(new Uint8Array([1]));
  mocks.cover.mockResolvedValue({ bytes: new Uint8Array([2]), contentType: "image/jpeg" });
  vi.mocked(contentServerRequest).mockResolvedValue({ id: await contentWorkId(local.identity), metadata, hasCover: true });
  expect(await syncServerNovelOnOpen(42)).toEqual({ changed: true, metadataInstalled: true, chaptersAffected: 1 });
  expect(mocks.install).toHaveBeenCalledWith(metadata, new Uint8Array([2]), expect.any(Function));
  expect(mocks.commit).toHaveBeenCalledOnce();
});

it("retains source cover bytes changed while a server refresh was pending", async () => {
  const metadata = { ...local, cover: { fileName: "cover.jpg", contentType: "image/jpeg" } };
  mocks.read.mockResolvedValue({ directory: "contents/source/Book-book", metadata });
  mocks.storedCover.mockResolvedValueOnce(new Uint8Array([1])).mockResolvedValue(new Uint8Array([3]));
  mocks.cover.mockResolvedValue({ bytes: new Uint8Array([2]), contentType: "image/jpeg" });
  vi.mocked(contentServerRequest).mockResolvedValue({ id: await contentWorkId(local.identity), metadata, hasCover: true });
  expect(await syncServerNovelOnOpen(42)).toEqual({ changed: true, metadataInstalled: false, chaptersAffected: 1 });
  expect(mocks.commit).not.toHaveBeenCalled();
});

it("keeps server chapters without applying metadata after the source has refreshed", async () => {
  vi.mocked(contentServerRequest).mockResolvedValue({ id: await contentWorkId(local.identity), metadata: { ...local, novel: { ...local.novel, summary: "Server summary" } }, hasCover: false });
  expect(await syncServerNovelOnOpen(42, undefined, () => false)).toEqual({ changed: true, metadataInstalled: false, chaptersAffected: 1 });
  expect(mocks.install).not.toHaveBeenCalled();
  expect(mocks.cache).toHaveBeenCalledWith(42, [chapter], undefined);
});

it("rechecks source precedence inside the metadata installation guard", async () => {
  let sourceRefreshed = false;
  vi.mocked(contentServerRequest).mockResolvedValue({ id: await contentWorkId(local.identity), metadata: { ...local, novel: { ...local.novel, summary: "Server summary" } }, hasCover: false });
  mocks.install.mockImplementation(async (metadata, _cover, guard) => {
    sourceRefreshed = true;
    if (await guard(await mocks.read()) === false) return null;
    mocks.commit(metadata);
    return { metadata };
  });
  expect(await syncServerNovelOnOpen(42, undefined, () => !sourceRefreshed)).toEqual({ changed: true, metadataInstalled: false, chaptersAffected: 1 });
  expect(mocks.commit).not.toHaveBeenCalled();
  expect(mocks.cache).toHaveBeenCalledWith(42, [chapter], undefined);
});

it("times out without installing a late server response", async () => {
  vi.useFakeTimers();
  let finish!: (value: unknown) => void;
  vi.mocked(contentServerRequest).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const pending = expect(syncServerNovelOnOpen(42)).rejects.toThrow("timed out");
  await vi.waitFor(() => expect(contentServerRequest).toHaveBeenCalledOnce());
  await vi.advanceTimersByTimeAsync(3000);
  await pending;
  finish({ id: await contentWorkId(local.identity), metadata: local, hasCover: false });
  await vi.advanceTimersByTimeAsync(0);
  expect(mocks.install).not.toHaveBeenCalled();
});

it("skips disconnected work refresh without making a server request", async () => {
  mocks.settings.serverUrl = "";
  expect(await syncServerNovelOnOpen(42)).toEqual({ changed: false, metadataInstalled: false, chaptersAffected: 0 });
  expect(contentServerRequest).not.toHaveBeenCalled();
});

it("enriches a bound work through its installed plugin and the source task executor", async () => {
  mocks.source.mockResolvedValue({ serverUrl: "http://server", workId: "work" });
  expect(await refreshServerNovelFromSource(42, "Refresh Book")).toBe(true);
  expect(mocks.executor).toHaveBeenCalledWith("source", "background");
  expect(mocks.load).toHaveBeenCalledOnce();
  expect(mocks.sync).toHaveBeenCalledWith({ id: "source" }, { name: "Book", path: "/book", cover: undefined }, expect.objectContaining({ novelId: 42, preserveMissingMetadata: true, refreshCover: false }));
  expect(mocks.enqueue).toHaveBeenCalledWith(expect.objectContaining({ priority: "deferred" }));
});

it("keeps an explicit source refresh ahead of automatic work enrichment", async () => {
  mocks.source.mockResolvedValue({ serverUrl: "http://server", workId: "work" });
  await refreshServerNovelFromSource(42, "Automatic refresh");
  const automaticKey = mocks.enqueue.mock.calls[0]![0].dedupeKey;
  expect(await refreshServerNovelFromSource(42, "Refresh Book", undefined, { priority: "user", refreshCover: true })).toBe(true);
  expect(mocks.enqueue).toHaveBeenCalledWith(expect.objectContaining({ priority: "user" }));
  expect(mocks.enqueue.mock.calls[1]![0].dedupeKey).not.toBe(automaticKey);
  expect(mocks.sync).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ refreshCover: true }));
});

it.each(["norea-folder:Book-book", "local:book"])("does not guess a source path from %s", async path => {
  mocks.source.mockResolvedValue({ serverUrl: "http://server", workId: "work" });
  mocks.novel.mockResolvedValue({ id: 42, ...local.novel, pluginId: "source", path, isLocal: path.startsWith("local:") });
  expect(await refreshServerNovelFromSource(42, "Refresh Book")).toBe(false);
  expect(mocks.enqueue).not.toHaveBeenCalled();
});

it("does not call a missing plugin or refresh ordinary source works on entry", async () => {
  expect(await refreshServerNovelFromSource(42, "Refresh Book")).toBe(false);
  mocks.source.mockResolvedValue({ serverUrl: "http://server", workId: "work" });
  mocks.plugin.mockReturnValue(undefined);
  expect(await refreshServerNovelFromSource(42, "Refresh Book")).toBe(false);
  expect(mocks.enqueue).not.toHaveBeenCalled();
});

it("leaves server metadata intact when the original site rejects the request", async () => {
  mocks.source.mockResolvedValue({ serverUrl: "http://server", workId: "work" });
  mocks.sync.mockRejectedValueOnce(new Error("Source unavailable"));
  await expect(refreshServerNovelFromSource(42, "Refresh Book")).rejects.toThrow("Source unavailable");
  expect(mocks.install).not.toHaveBeenCalled();
});

it("skips server refresh when the opened work is held for pending migration or renumber reconciliation", async () => {
  vi.mocked(isNovelMigrationSourceHeld).mockResolvedValueOnce(true);
  expect(await syncServerNovelOnOpen(42)).toEqual({ changed: false, metadataInstalled: false, chaptersAffected: 0 });
  expect(contentServerRequest).not.toHaveBeenCalled();
  expect(mocks.cache).not.toHaveBeenCalled();
});
