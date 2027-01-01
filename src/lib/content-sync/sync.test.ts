import { beforeEach, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
const native = vi.hoisted(() => ({ download: vi.fn(), install: vi.fn(), stage: vi.fn() }));

vi.mock("../../db/queries/content-sync", () => ({
  CONTENT_SYNC_CHAPTER_PAGE_SIZE: 250,
  listNovelMigrations: vi.fn(async () => []),
  isNovelMigrationSourceHeld: vi.fn(async () => false),
  listContentSyncChapters: vi.fn(),
  listContentSyncChaptersPage: vi.fn(),
  listContentSyncWorkChapters: vi.fn(),
  listUntrackedContentSyncChapters: vi.fn(),
  listUntrackedContentSyncChaptersPage: vi.fn(),
  importContentMetadata: vi.fn(),
  markContentInstalled: vi.fn(),
  readContentCatalogCache: vi.fn(),
  writeContentCatalogCache: vi.fn(),
  readWorkDeletionExclusionsCache: vi.fn(),
  writeWorkDeletionExclusionsCache: vi.fn(),
  readChapterDeletionExclusionsCache: vi.fn(),
  writeChapterDeletionExclusionsCache: vi.fn(),
  readWorkOverrideSyncCache: vi.fn(async () => null),
  writeWorkOverrideSyncCache: vi.fn(),
  contentJournalHead: vi.fn(),
  readContentJournal: vi.fn(),
  canUploadContentChapter: vi.fn(),
  clearServerChapterDownloadProof: vi.fn(),
  rememberServerChapterDownload: vi.fn(),
  contentIdentity: (plugin: string, novel: string, chapter = "") => JSON.stringify([plugin, novel, chapter]),
}));
vi.mock("./completed-novel-migration", () => ({ reconcileCompletedNovelMigrations: vi.fn(async () => 0) }));
vi.mock("./novel-migration", () => ({ finalizePendingNovelMigrations: vi.fn(async () => false) }));
vi.mock("./migration-feed", async (original) => ({
  ...await original<typeof import("./migration-feed")>(),
  syncIncomingNovelMigrations: vi.fn(async () => ({ applied: 0, pending: 0 })),
}));
vi.mock("./migration-feed-state", () => ({ listIncomingMigrationSummaries: vi.fn(async () => []) }));
vi.mock("./chapter-number-reconciliation", () => ({ reconcilePendingChapterNumbers: vi.fn(async () => undefined) }));
vi.mock("./native", () => ({
  uploadContentChapter: vi.fn(), fingerprintContentChapter: vi.fn(),
  withDownloadedContentChapter: async (input: unknown, apply: (sizes: { contentBytes: number; mediaBytes: number; mediaComplete: boolean }, install: (storageDir: string) => Promise<void>) => Promise<unknown>) => apply(await native.download(input), native.install),
  withContentChapterStage: (input: unknown, run: (stagePath: string) => Promise<unknown>) => { native.stage(input); return run("snapshot"); },
}));
vi.mock("../chapter-content/storage-platform", async (importOriginal) => ({
  ...await importOriginal<typeof import("../chapter-content/storage-platform")>(),
  inspectChapterPayloadInventory: vi.fn(),
}));
vi.mock("./works", () => ({ WorkMetadataChangedOutsideCacheError: class extends Error { constructor(readonly works: readonly string[]) { super(`changed outside the cache: ${works.join(", ")}`); } }, recordDeletedWorkMetadata: vi.fn(async (server, entry) => recordServerWorkDeletionExclusion(server, entry.metadata.identity)), syncWorkMetadata: vi.fn(), getWorkSyncCursor: vi.fn(async () => 0), contentWorkId: vi.fn(async () => "work-id") }));
vi.mock("@tauri-apps/plugin-http", () => ({ fetch: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => "Test device") }));
import { fetch as appFetch } from "@tauri-apps/plugin-http";
import {
  contentJournalHead,
  readContentJournal,
  listContentSyncChapters,
  listContentSyncChaptersPage,
  listContentSyncWorkChapters,
  listUntrackedContentSyncChapters,
  listUntrackedContentSyncChaptersPage,
  importContentMetadata,
  readContentCatalogCache,
  writeContentCatalogCache,
  readWorkDeletionExclusionsCache,
  writeWorkDeletionExclusionsCache,
  readChapterDeletionExclusionsCache,
  writeChapterDeletionExclusionsCache,
  markContentInstalled,
  canUploadContentChapter,
  clearServerChapterDownloadProof,
  rememberServerChapterDownload,
} from "../../db/queries/content-sync";
import { uploadContentChapter, fingerprintContentChapter, type CatalogEntry } from "./native";
import { useContentSyncStore } from "../../store/content-sync";
import { hasPendingReplaceServerUpload, parseContentCatalogCache, runContentSyncOperation, syncContentServer, syncReceivedWorkMigrations, downloadServerChapter, downloadServerChapterFromServer, deleteServerChapter, restoreServerChapter } from "./sync";
import { readServerChapterDeletionExclusions, recordServerWorkDeletionExclusion, setServerChapterDeletionExclusion } from "./deletion-exclusions";
import { syncWorkMetadata } from "./works";
import { finalizePendingNovelMigrations } from "./novel-migration";
import { syncIncomingNovelMigrations } from "./migration-feed";
import { reconcilePendingChapterNumbers } from "./chapter-number-reconciliation";
import { runWorkContentStorageOperation } from "./storage-operation";
import { withChapterDownloadDeletion, waitForChapterDownloadWrites } from "../chapter-download-writes";
import { ContentServerError } from "./client";
import { inspectChapterPayloadInventory } from "../chapter-content/storage-platform";
import { deleteServerWork } from "./management";
import { beginChapterDownloadQueueWrite } from "../tasks/chapter-download-activity";

const memory = new Map<string, string>();
let journal: { sequence: number; key: string; value: null }[];
function changed(key: string, value: null) { journal.push({ sequence: journal.length + 1, key, value }); }
beforeEach(() => {
  vi.clearAllMocks(); memory.clear(); journal = [];
  vi.mocked(finalizePendingNovelMigrations).mockResolvedValue(false);
  vi.mocked(syncIncomingNovelMigrations).mockReset().mockResolvedValue({ applied: 0, pending: 0 });
  vi.mocked(reconcilePendingChapterNumbers).mockResolvedValue(undefined);
  vi.mocked(contentJournalHead).mockImplementation(async () => journal.length);
  vi.mocked(readContentJournal).mockImplementation(async (after, through) => journal.filter((entry) => entry.sequence > after && entry.sequence <= through));
  vi.stubGlobal("localStorage", { getItem: (key: string) => memory.get(key) ?? null, setItem: (key: string, value: string) => memory.set(key, value), removeItem: (key: string) => memory.delete(key) });
  vi.stubGlobal("window", new EventTarget());
  vi.mocked(readContentCatalogCache).mockImplementation(async (server) => {
    const raw = memory.get(`norea-content-catalog:${server}`);
    return raw ? JSON.parse(raw) : null;
  });
  vi.mocked(writeContentCatalogCache).mockImplementation(async (server, payload) => {
    memory.set(`norea-content-catalog:${server}`, JSON.stringify(payload));
  });
  vi.mocked(readWorkDeletionExclusionsCache).mockImplementation(async (server) => {
    const raw = memory.get(`norea-content-work-deletions:${server}`);
    return raw ? JSON.parse(raw) : null;
  });
  vi.mocked(writeWorkDeletionExclusionsCache).mockImplementation(async (server, payload) => {
    memory.set(`norea-content-work-deletions:${server}`, JSON.stringify(payload));
  });
  vi.mocked(readChapterDeletionExclusionsCache).mockImplementation(async (server) => {
    const raw = memory.get(`norea-content-deletions:${server}`);
    return raw ? JSON.parse(raw) : null;
  });
  vi.mocked(writeChapterDeletionExclusionsCache).mockImplementation(async (server, payload) => {
    memory.set(`norea-content-deletions:${server}`, JSON.stringify(payload));
  });
  useContentSyncStore.setState({ ...useContentSyncStore.getInitialState(), serverUrl: "http://localhost:7788" });
  vi.mocked(listContentSyncChapters).mockResolvedValue([]);
  vi.mocked(listContentSyncWorkChapters).mockReset().mockResolvedValue([]);
  vi.mocked(listUntrackedContentSyncChapters).mockReset().mockResolvedValue([]);
  const paginateRows = (
    rows: Awaited<ReturnType<typeof listContentSyncChapters>>,
    options?: { after?: { novelId: number; position: number; chapterId: number } | null; limit?: number; excludeLocal?: boolean },
  ) => {
    const filtered = rows
      .filter(row => !options?.excludeLocal || (!row.isLocal && row.pluginId !== "local"))
      .slice()
      .sort((a, b) => (a.novelId - b.novelId) || (a.position - b.position) || (a.chapterId - b.chapterId));
    const after = options?.after ?? null;
    const limit = options?.limit ?? 250;
    const remaining = after
      ? filtered.filter(
          row =>
            row.novelId > after.novelId ||
            (row.novelId === after.novelId &&
              (row.position > after.position ||
                (row.position === after.position && row.chapterId > after.chapterId))),
        )
      : filtered;
    const hasMore = remaining.length > limit;
    const pageRows = hasMore ? remaining.slice(0, limit) : remaining;
    const last = pageRows.at(-1);
    return {
      rows: pageRows,
      nextCursor: hasMore && last ? { novelId: last.novelId, position: last.position, chapterId: last.chapterId } : null,
      hasMore,
      totalCount: after === null ? filtered.length : null,
    };
  };
  vi.mocked(listContentSyncChaptersPage).mockReset().mockImplementation(async (options = {}) => {
    const all = await listContentSyncChapters(undefined, options.downloadedOnly ?? false);
    return paginateRows(all, options);
  });
  vi.mocked(listUntrackedContentSyncChaptersPage).mockReset().mockImplementation(async (serverUrl, options = {}) => {
    const all = await listUntrackedContentSyncChapters(serverUrl);
    return paginateRows(all, options);
  });
  vi.mocked(canUploadContentChapter).mockReset().mockResolvedValue(true);
  vi.mocked(syncWorkMetadata).mockResolvedValue({ deletedWorks: new Set(), changedOutsideCache: [] });
  vi.mocked(uploadContentChapter).mockReset();
  native.download.mockReset();
  native.install.mockReset();
  vi.mocked(importContentMetadata).mockResolvedValue({ novelId: 90, chapterId: 91 });
  vi.mocked(fingerprintContentChapter).mockResolvedValue("fingerprint-a");
  vi.mocked(appFetch).mockImplementation(async (input) => {
    const url = String(input);
    if (url.endsWith("/capabilities")) return Response.json({ apiVersion: 1, packageVersion: 1, authentication: "device-key", personalStateSync: false });
    if (url.endsWith("/devices/register")) return Response.json({ id: "one", deviceName: "Norea" });
    if (url.includes("/catalog/changes?")) return Response.json({ items: [], cursor: 0, hasMore: false });
    if (url.includes("/catalog/chapter?")) return new Response(null, { status: 404 });
    if (/\/chapters\//.test(url)) return new Response(null, { status: 204 });
    throw new Error(`Unexpected endpoint: ${url}`);
  });
});

/** The server still lists a chapter whose folder vanished outside the API, marked deleted. */
function serveMissingFileChapter(chapterPath = "c"): void {
  const original = vi.mocked(appFetch).getMockImplementation()!;
  vi.mocked(appFetch).mockImplementation((url, init) => String(url).includes("/catalog/chapter?") && new URL(String(url)).searchParams.get("includeUnavailable") === "true"
    ? Promise.resolve(Response.json({ id: "missing-files", deleted: true, complete: true, manifest: { identity: { pluginId: "p", novelId: "n", novelPath: "n", chapterPath }, chapter: {} } }))
    : original(url, init));
}

it("uploads the plugin novel ID in the manifest and numeric directory without deriving it from the source route", async () => {
  vi.mocked(listContentSyncChapters).mockResolvedValue([{
    chapterId: 811, novelId: 91, pluginId: "p", sourceNovelId: "literal-42", novelPath: "/source-route?book=42",
    chapterPath: "/chapter/side-story", novelName: "A title unrelated to the ID", chapterName: "Side story",
    chapterNumber: "1.5", position: 1, page: "1", contentType: "html", isDownloaded: true, mediaRepairNeeded: false,
  }] as never);
  await syncContentServer(true, true);
  expect(uploadContentChapter).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    storageDir: "contents/p/literal-42/1.5",
    manifest: expect.objectContaining({ identity: {
      pluginId: "p", novelId: "literal-42", novelPath: "/source-route?book=42", chapterPath: "/chapter/side-story",
    } }),
  }));
});

it("still uploads chapters when some work metadata changed outside the cache, then fails naming those works", async () => {
  vi.mocked(syncWorkMetadata).mockResolvedValue({ deletedWorks: new Set(), changedOutsideCache: ["Changed work"] });
  vi.mocked(listContentSyncChapters).mockResolvedValue([{
    chapterId: 811, novelId: 91, pluginId: "p", sourceNovelId: "42", novelPath: "/book/42",
    chapterPath: "/chapter/1", novelName: "Another work", chapterName: "One",
    chapterNumber: "1", position: 1, page: "1", contentType: "html", isDownloaded: true, mediaRepairNeeded: false,
  }] as never);
  await expect(syncContentServer(true, true)).rejects.toThrow("Changed work");
  expect(uploadContentChapter).toHaveBeenCalledOnce();
  expect(useContentSyncStore.getState()).toMatchObject({ status: "error" });
  expect(useContentSyncStore.getState().error).toContain("Changed work");
});

it("reconciles an upload rejected before the concurrent DELETE response arrives", async () => {
  const row = { chapterId: 1, novelId: 1, pluginId: "p", sourceNovelId: "n", novelPath: "/work", chapterPath: "/chapter/1",
    chapterNumber: "1", position: 1, novelName: "Novel", chapterName: "Chapter", isDownloaded: true, mediaRepairNeeded: false };
  vi.mocked(listContentSyncChapters).mockResolvedValue([row] as never);
  let release!: () => void;
  let started!: () => void;
  const requestStarted = new Promise<void>(resolve => { started = resolve; });
  const response = new Promise<void>(resolve => { release = resolve; });
  const original = vi.mocked(appFetch).getMockImplementation()!;
  vi.mocked(appFetch).mockImplementation(async (url, init) => {
    if (init?.method === "DELETE") {
      started(); await response;
      return Response.json({ id: "work-id", deleted: true, metadata: { identity: { pluginId: "p", novelId: "n", novelPath: "/work" } } });
    }
    return original(url, init);
  });
  let deletion: Promise<unknown> | undefined;
  vi.mocked(uploadContentChapter).mockImplementationOnce(async () => {
    deletion = deleteServerWork({ serverUrl: "http://localhost:7788", workId: "work-id" });
    await requestStarted;
    throw new ContentServerError(409);
  });
  const syncing = syncContentServer(true, true).catch(error => error);
  await requestStarted;
  await new Promise(resolve => setTimeout(resolve, 0));
  release(); await deletion;
  expect(await syncing).toBeUndefined();
  expect(useContentSyncStore.getState()).toMatchObject({ status: "idle", error: null });
  expect(JSON.parse(memory.get("norea-content-catalog:http://localhost:7788")!).pendingUploads).toEqual([]);
});

it.each(["lookup", "snapshot", "upload"])("removes a work deleted during %s from the active upload queue and continues other works", async phase => {
  const rows = [1, 2, 3].map(chapterId => ({ chapterId, novelId: chapterId === 3 ? 2 : 1, pluginId: "p", sourceNovelId: chapterId === 3 ? "other" : "n",
    novelPath: chapterId === 3 ? "/other" : "/work", chapterPath: `/chapter/${chapterId}`, chapterNumber: String(chapterId), position: chapterId,
    novelName: "Novel", chapterName: `Chapter ${chapterId}`, isDownloaded: true, mediaRepairNeeded: false }));
  vi.mocked(listContentSyncChapters).mockResolvedValue(rows as never);
  const remove = () => recordServerWorkDeletionExclusion("http://localhost:7788", { pluginId: "p", novelId: "n" });
  if (phase === "lookup") {
    const original = vi.mocked(appFetch).getMockImplementation()!;
    vi.mocked(appFetch).mockImplementation(async (url, init) => {
      if (String(url).includes("/catalog/chapter?") && new URL(String(url)).searchParams.get("chapterPath") === "/chapter/1") await remove();
      return original(url, init);
    });
  } else if (phase === "snapshot") {
    vi.mocked(fingerprintContentChapter).mockImplementationOnce(async () => { await remove(); return "snapshot"; });
  } else {
    vi.mocked(uploadContentChapter).mockImplementationOnce(async () => { await remove(); throw new Error("content sync: server returned 409: Work deleted"); });
  }
  await syncContentServer(true, true);
  expect(vi.mocked(uploadContentChapter).mock.calls.map(([input]) => input.chapterId)).toEqual(phase === "upload" ? [1, 3] : [3]);
  const saved = JSON.parse(memory.get("norea-content-catalog:http://localhost:7788")!);
  expect(saved.pendingUploads).toEqual([]);
  expect(saved.downloads['["p","/work","/chapter/1"]']).toBeUndefined();
  expect(useContentSyncStore.getState()).toMatchObject({ status: "idle", error: null, progress: { failed: 0 } });
  await syncContentServer(true, true);
  expect(vi.mocked(uploadContentChapter).mock.calls.filter(([input]) => input.chapterId === 2)).toHaveLength(0);
});

it("skips local snapshots and uploads when a complete server chapter exists", async () => {
  const row = { chapterId: 1, pluginId: "p", sourceNovelId: "n", position: 1, novelPath: "n", chapterPath: "c", chapterNumber: null, isDownloaded: true, mediaRepairNeeded: false };
  vi.mocked(listContentSyncChapters).mockResolvedValue([row] as never);
  const original = vi.mocked(appFetch).getMockImplementation()!;
  vi.mocked(appFetch).mockImplementation((url, init) => String(url).includes("/catalog/chapter?")
    ? Promise.resolve(Response.json({ id: "existing", deleted: false, complete: true, manifest: { identity: { pluginId: "p", novelId: "n", novelPath: "n", chapterPath: "c" }, chapter: {} } })) : original(url, init));
  await syncContentServer(true, true);
  expect(native.stage).not.toHaveBeenCalled();
  expect(fingerprintContentChapter).not.toHaveBeenCalled();
  expect(uploadContentChapter).not.toHaveBeenCalled();
});

it("rechecks unchanged local chapters after switching from keeping server data to replacing it", async () => {
  const row = { chapterId: 1, pluginId: "p", sourceNovelId: "n", position: 1, novelPath: "n", chapterPath: "c", isDownloaded: true, mediaRepairNeeded: false };
  vi.mocked(listContentSyncChapters).mockImplementation(async ids => !ids || ids.length ? [row] as never : []);
  const original = vi.mocked(appFetch).getMockImplementation()!;
  vi.mocked(appFetch).mockImplementation((url, init) => String(url).includes("/catalog/chapter?")
    ? Promise.resolve(Response.json({ id: "existing", complete: true, deleted: false, manifest: { identity: { pluginId: "p", novelId: "n", novelPath: "n", chapterPath: "c" }, chapter: {} } })) : original(url, init));
  useContentSyncStore.setState({ uploadConflictPolicy: "keep-server" });
  await syncContentServer();
  expect(uploadContentChapter).not.toHaveBeenCalled();
  useContentSyncStore.setState({ uploadConflictPolicy: "replace-server" });
  await syncContentServer();
  expect(uploadContentChapter).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ conflictPolicy: "replace-server" }));
});

it.each(["prefer-complete", "keep-server", "replace-server"] as const)("uploads an incomplete stored chapter to an empty server (%s)", async (uploadConflictPolicy) => {
  useContentSyncStore.setState({ uploadConflictPolicy });
  vi.mocked(listContentSyncChapters).mockResolvedValue([{
    chapterId: 1, novelId: 1, pluginId: "p", sourceNovelId: "n", novelPath: "n", chapterPath: "c",
    novelName: "Novel", chapterName: "Chapter", position: 1, chapterNumber: "1", contentType: "html", isDownloaded: false, mediaRepairNeeded: true, contentBytes: 12,
  }] as never);
  await syncContentServer(true, true);
  expect(uploadContentChapter).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ conflictPolicy: uploadConflictPolicy }));
});

it.each([
  "content sync: partial chapter media has not been archived",
  "content sync: partial chapter media archive is missing",
])("skips unready partial chapter snapshots (%s) without failing content sync", async (snapshotError) => {
  const row = {
    chapterId: 1, novelId: 1, pluginId: "p", sourceNovelId: "n", novelPath: "n", chapterPath: "c",
    novelName: "Novel", chapterName: "Chapter", position: 1, chapterNumber: "1", contentType: "html",
    isDownloaded: false, mediaRepairNeeded: true, contentBytes: 12,
  };
  vi.mocked(listContentSyncChapters).mockResolvedValue([row] as never);
  native.stage.mockImplementationOnce(() => {
    throw new Error(snapshotError);
  });

  await syncContentServer(true, true);
  expect(uploadContentChapter).not.toHaveBeenCalled();
  expect(useContentSyncStore.getState()).toMatchObject({ status: "idle", error: null });
  const savedCatalog = JSON.parse(memory.get("norea-content-catalog:http://localhost:7788")!);
  expect(savedCatalog.pendingUploads).toEqual([]);
  expect(savedCatalog.downloads).toEqual({});
});

it("discovers previously skipped incomplete chapters once when upgrading a saved upload cursor", async () => {
  const row = { chapterId: 1, novelId: 1, pluginId: "p", sourceNovelId: "n", novelPath: "n", chapterPath: "c",
    position: 1, chapterNumber: "1", contentType: "html", isDownloaded: false, mediaRepairNeeded: true, contentBytes: 12 };
  memory.set("norea-content-catalog:http://localhost:7788", JSON.stringify({ cursor: 0, localCursor: 0,
    uploadConflictPolicy: "prefer-complete", tombstones: {}, uploaded: {}, downloads: {}, excluded: [], pendingUploads: [] }));
  vi.mocked(listContentSyncChapters).mockImplementation(async (requested) => requested === undefined ? [row] as never : []);
  await syncContentServer();
  expect(uploadContentChapter).toHaveBeenCalledOnce();
  expect(listContentSyncChaptersPage).toHaveBeenLastCalledWith({
    downloadedOnly: true,
    excludeLocal: true,
    after: null,
    limit: 250,
  });
  vi.mocked(listContentSyncChapters).mockClear();
  await syncContentServer();
  expect(listContentSyncChapters).not.toHaveBeenCalled();
  expect(uploadContentChapter).toHaveBeenCalledOnce();
});

it("discovers an unjournaled stored chapter once when upgrading the local discovery version", async () => {
  const key = "norea-content-catalog:http://localhost:7788";
  const row = {
    chapterId: 404, novelId: 40, pluginId: "bookkor-novel", sourceNovelId: "2743",
    novelPath: "/book/2743", chapterPath: "/chapter/340", chapterNumber: "340", position: 340,
    novelName: "Recovered work", chapterName: "340", contentType: "html", isDownloaded: true,
    mediaRepairNeeded: false, contentBytes: 12,
  };
  // This is the broken-device state: the delta cursor already reached the journal
  // head, but the durable downloaded chapter predates (or bypassed) that journal.
  memory.set(key, JSON.stringify({
    cursor: 0, localCursor: 0, uploadConflictPolicy: "prefer-complete",
    includesIncompleteChapters: true, tombstones: {}, uploaded: {}, downloads: {},
    excluded: [], pendingUploads: [],
  }));
  vi.mocked(listUntrackedContentSyncChapters).mockResolvedValue([row] as never);
  vi.mocked(contentJournalHead).mockResolvedValue(0);

  await syncContentServer();

  expect(listUntrackedContentSyncChaptersPage).toHaveBeenCalledExactlyOnceWith("http://localhost:7788", {
    after: null,
    limit: 250,
  });
  expect(listContentSyncChapters).not.toHaveBeenCalled();
  expect(uploadContentChapter).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ chapterId: 404 }));
  expect(JSON.parse(memory.get(key)!)).toMatchObject({
    localCursor: 0, localDiscoveryVersion: 1, pendingUploads: [],
  });

  vi.mocked(listContentSyncChapters).mockClear();
  vi.mocked(listUntrackedContentSyncChaptersPage).mockClear();
  await syncContentServer();

  expect(listUntrackedContentSyncChaptersPage).not.toHaveBeenCalled();
  expect(listContentSyncChapters).not.toHaveBeenCalled();
  expect(uploadContentChapter).toHaveBeenCalledTimes(1);
});

it("reconciles only untracked chapters during a discovery upgrade without dropping retries", async () => {
  const key = "norea-content-catalog:http://localhost:7788";
  const known = '["p","n","known"]';
  const retry = '["p","n","retry"]';
  memory.set(key, JSON.stringify({
    cursor: 0, localCursor: 0, uploadConflictPolicy: "prefer-complete",
    includesIncompleteChapters: true, tombstones: {}, uploaded: {},
    downloads: { [known]: true, [retry]: true }, excluded: [], pendingUploads: [retry],
  }));
  const rows = ["known", "untracked", "retry"].map((chapterPath, index) => ({
    chapterId: index + 1, novelId: 1, pluginId: "p", sourceNovelId: "n",
    novelPath: "n", chapterPath, chapterNumber: String(index + 1), position: index + 1,
    novelName: "Novel", chapterName: chapterPath, contentType: "html",
    isDownloaded: true, mediaRepairNeeded: false, contentBytes: 12,
  }));
  vi.mocked(listUntrackedContentSyncChapters).mockResolvedValue([rows[1]!] as never);
  vi.mocked(listContentSyncChapters).mockImplementation(async requested =>
    requested?.includes(retry) ? [rows[2]!] as never : []);

  await syncContentServer();

  expect(listUntrackedContentSyncChapters).toHaveBeenCalledExactlyOnceWith("http://localhost:7788");
  expect(listContentSyncChapters).toHaveBeenCalledExactlyOnceWith([retry]);
  expect(uploadContentChapter).toHaveBeenCalledTimes(2);
  expect(vi.mocked(uploadContentChapter).mock.calls.map(call => call[0].chapterId).sort()).toEqual([2, 3]);
  expect(JSON.parse(memory.get(key)!)).toMatchObject({ localDiscoveryVersion: 1, pendingUploads: [] });
  vi.mocked(uploadContentChapter).mockClear();
  await syncContentServer();
  expect(uploadContentChapter).not.toHaveBeenCalled();
});

it("persists a discovery upgrade with no untracked chapters so subsequent syncs stay incremental", async () => {
  const key = "norea-content-catalog:http://localhost:7788";
  const known = '["p","n","known"]';
  memory.set(key, JSON.stringify({
    cursor: 0, localCursor: 0, uploadConflictPolicy: "prefer-complete",
    includesIncompleteChapters: true, tombstones: {}, uploaded: {},
    downloads: { [known]: true }, excluded: [], pendingUploads: [],
  }));
  vi.mocked(listUntrackedContentSyncChapters).mockResolvedValue([]);

  await syncContentServer();

  expect(listUntrackedContentSyncChaptersPage).toHaveBeenCalledExactlyOnceWith("http://localhost:7788", {
    after: null,
    limit: 250,
  });
  expect(listContentSyncChapters).not.toHaveBeenCalled();
  expect(uploadContentChapter).not.toHaveBeenCalled();
  expect(JSON.parse(memory.get(key)!)).toMatchObject({ localDiscoveryVersion: 1, pendingUploads: [] });
  vi.mocked(listContentSyncChapters).mockClear();
  await syncContentServer();
  expect(listContentSyncChapters).not.toHaveBeenCalled();
});

it("keeps explicit full rescans independent from discovery caching", async () => {
  const key = "norea-content-catalog:http://localhost:7788";
  memory.set(key, JSON.stringify({
    cursor: 0, localCursor: 0, uploadConflictPolicy: "prefer-complete", includesIncompleteChapters: true,
    localDiscoveryVersion: 1, tombstones: {}, uploaded: {}, downloads: { '["p","n","known"]': true },
    excluded: [], pendingUploads: [],
  }));
  vi.mocked(listContentSyncChapters).mockResolvedValue([{
    chapterId: 1, novelId: 1, pluginId: "p", sourceNovelId: "n", novelPath: "n",
    chapterPath: "known", chapterNumber: "1", position: 1, novelName: "Novel", chapterName: "Known",
    contentType: "html", isDownloaded: true, mediaRepairNeeded: false, contentBytes: 12,
  }] as never);

  await syncContentServer(true, true);

  expect(uploadContentChapter).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ chapterId: 1 }));
});

it("uploads a complete local chapter over an incomplete server copy when preferring complete chapters", async () => {
  vi.mocked(listContentSyncChapters).mockResolvedValue([{ chapterId: 1, pluginId: "p", sourceNovelId: "n", position: 1, novelPath: "n", chapterPath: "c", isDownloaded: true, mediaRepairNeeded: false }] as never);
  const original = vi.mocked(appFetch).getMockImplementation()!;
  vi.mocked(appFetch).mockImplementation((url, init) => String(url).includes("/catalog/chapter?")
    ? Promise.resolve(Response.json({ id: "existing", complete: false, deleted: false, manifest: { identity: { pluginId: "p", novelId: "n", novelPath: "n", chapterPath: "c" }, chapter: {} } })) : original(url, init));
  await syncContentServer();
  expect(uploadContentChapter).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ conflictPolicy: "prefer-complete" }));
});

it.each([
  ["prefer-complete", false, false], ["keep-server", false, false], ["replace-server", false, false],
  ["prefer-complete", true, false], ["prefer-complete", true, true],
] as const)("reconciles an unavailable recovered server chapter without retrying it on every sync (%s, cached completeness: %s, catalog deleted: %s)", async (conflictPolicy, complete, catalogDeleted) => {
  const row = {
    chapterId: 1879, novelId: 27, pluginId: "naver-webtoon", sourceNovelId: "650305",
    novelPath: "/webtoon/list?titleId=650305", chapterPath: "/webtoon/detail?titleId=650305&no=179",
    novelName: "Tiger Brother", author: null, summary: null, isLocal: false, chapterName: "Part 2, episode 96",
    chapterNumber: "179", position: 179, page: "1", contentType: "html" as const,
    isDownloaded: true, mediaRepairNeeded: false, isDownloadQueued: false, contentBytes: 13, mediaBytes: 0,
  };
  const existing: CatalogEntry = {
    id: "recovered-server-chapter", revision: "a".repeat(64), fileBytes: 13, complete, deleted: catalogDeleted, sequence: 1,
    manifest: {
      packageVersion: 1, layout: "chapter-files",
      identity: { pluginId: "naver-webtoon", novelId: "650305", novelPath: row.novelPath, chapterPath: "norea-folder:179" },
      novel: { name: "Tiger Brother", author: null, summary: null, isLocal: false },
      chapter: { name: "Part 2, episode 96", chapterNumber: "179", position: 179, page: "1", contentType: "html" },
      bodyPath: "content.html", files: [{ path: "content.html", size: 13, modifiedAt: 1 }],
    },
  };
  vi.mocked(listContentSyncChapters).mockImplementation(async ids => ids?.length === 0 ? [] : [row]);
  const original = vi.mocked(appFetch).getMockImplementation()!;
  vi.mocked(appFetch).mockImplementation((url, init) => {
    if (!String(url).includes("/catalog/chapter?")) return original(url, init);
    return Promise.resolve(new URL(String(url)).searchParams.get("includeUnavailable") === "true"
      ? Response.json(existing) : new Response(null, { status: 404 }));
  });
  vi.mocked(uploadContentChapter).mockImplementation(async input => {
    if (input.manifest.identity.chapterPath !== "norea-folder:179") {
      throw new ContentServerError(409, "Chapter directory already belongs to another identity");
    }
    return { ...existing, complete: conflictPolicy !== "keep-server" };
  });
  useContentSyncStore.setState({ uploadConflictPolicy: conflictPolicy });

  await syncContentServer();
  expect(useContentSyncStore.getState()).toMatchObject({ status: "idle", error: null, progress: { completed: 1, failed: 0 } });
  expect(JSON.parse(memory.get("norea-content-catalog:http://localhost:7788")!).pendingUploads).toEqual([]);
  expect(uploadContentChapter).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    chapterId: 1879, storageDir: "contents/naver-webtoon/650305/179", conflictPolicy,
    manifest: expect.objectContaining({ identity: existing.manifest.identity }),
  }));

  vi.mocked(appFetch).mockClear();
  native.stage.mockClear();
  await syncContentServer();
  expect(native.stage).not.toHaveBeenCalled();
  expect(vi.mocked(appFetch).mock.calls.some(([url]) => String(url).includes("/catalog/chapter?"))).toBe(false);
  expect(uploadContentChapter).toHaveBeenCalledTimes(1);
});

it("keeps the conflict policy captured at sync start when settings change during metadata transfer", async () => {
  vi.mocked(listContentSyncChapters).mockResolvedValue([{ chapterId: 1, pluginId: "p", sourceNovelId: "n", position: 1, novelPath: "n", chapterPath: "c", isDownloaded: true, mediaRepairNeeded: false }] as never);
  const original = vi.mocked(appFetch).getMockImplementation()!;
  vi.mocked(appFetch).mockImplementation((url, init) => String(url).includes("/catalog/chapter?")
    ? Promise.resolve(Response.json({ id: "existing", complete: true, deleted: false, manifest: { identity: { pluginId: "p", novelId: "n", novelPath: "n", chapterPath: "c" }, chapter: {} } })) : original(url, init));
  vi.mocked(syncWorkMetadata).mockImplementationOnce(async () => {
    useContentSyncStore.getState().setUploadConflictPolicy("replace-server");
    return { deletedWorks: new Set(), changedOutsideCache: [] };
  });
  await syncContentServer();
  expect(uploadContentChapter).not.toHaveBeenCalled();
  await syncContentServer();
  expect(uploadContentChapter).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ conflictPolicy: "replace-server" }));
});

it("downloads incomplete server chapters and persists the inspected repair state", async () => {
  const entry = { id: "partial", deleted: false, complete: false,
    manifest: { identity: { pluginId: "source", novelId: "work", novelPath: "/work", chapterPath: "/chapter" }, chapter: { contentType: "html" } } } as never;
  vi.mocked(listContentSyncChapters).mockResolvedValue([{ chapterId: 91, novelId: 90, pluginId: "source", sourceNovelId: "work", novelPath: "/work", chapterPath: "/chapter", position: 1 }] as never);
  native.download.mockResolvedValue({ contentBytes: 10, mediaBytes: 22, mediaComplete: false });
  await expect(downloadServerChapter(entry)).resolves.toEqual({ novelId: 90, chapterId: 91 });
  expect(native.install).toHaveBeenCalledOnce();
  expect(markContentInstalled).toHaveBeenCalledWith(91, "html", 10, 22, false);
});

it("defers queued chapters without delaying completed chapters, then retries them after the queue clears", async () => {
  const chapters = [1, 2].map(chapterId => ({ chapterId, novelId: 1, pluginId: "p", sourceNovelId: "n", position: chapterId, novelPath: "n",
    chapterPath: `c${chapterId}`, novelName: "Novel", chapterName: `Chapter ${chapterId}`,
    isDownloaded: true, mediaRepairNeeded: false, isDownloadQueued: chapterId === 1 }));
  vi.mocked(listContentSyncChapters).mockResolvedValue(chapters as never);
  await syncContentServer(true, true);
  expect(vi.mocked(uploadContentChapter).mock.calls.map(([input]) => input.chapterId)).toEqual([2]);
  expect(JSON.parse(memory.get("norea-content-catalog:http://localhost:7788")!).pendingUploads).toEqual(['["p","n","c1"]']);
  expect(useContentSyncStore.getState()).toMatchObject({ status: "idle", error: null });

  chapters[0]!.isDownloadQueued = false;
  await syncContentServer();
  expect(vi.mocked(uploadContentChapter).mock.calls.map(([input]) => input.chapterId)).toEqual([2, 1]);
  expect(JSON.parse(memory.get("norea-content-catalog:http://localhost:7788")!).pendingUploads).toEqual([]);
});

it.each(["lookup", "snapshot"])("invalidates an upload when a download enters and leaves the queue during %s", async phase => {
  vi.mocked(listContentSyncChapters).mockResolvedValue([{ chapterId: 1, pluginId: "p", sourceNovelId: "n", position: 1, novelPath: "n", chapterPath: "c",
    isDownloaded: true, mediaRepairNeeded: false }] as never);
  const interrupt = () => beginChapterDownloadQueueWrite([1])();
  if (phase === "lookup") {
    const original = vi.mocked(appFetch).getMockImplementation()!;
    vi.mocked(appFetch).mockImplementation(async (url, init) => {
      if (String(url).includes("/catalog/chapter?")) interrupt();
      return original(url, init);
    });
  } else {
    vi.mocked(fingerprintContentChapter).mockImplementationOnce(async () => { interrupt(); return "changed"; });
  }
  await syncContentServer(true, true);
  expect(uploadContentChapter).not.toHaveBeenCalled();
  expect(useContentSyncStore.getState()).toMatchObject({ status: "idle", error: null, progress: { failed: 0 } });
  expect(JSON.parse(memory.get("norea-content-catalog:http://localhost:7788")!).pendingUploads).toEqual(['["p","n","c"]']);
});

it("rechecks persisted completion and queue state after preparing the upload snapshot", async () => {
  vi.mocked(listContentSyncChapters).mockResolvedValue([{ chapterId: 1, pluginId: "p", sourceNovelId: "n", position: 1, novelPath: "n", chapterPath: "c",
    isDownloaded: true, mediaRepairNeeded: false }] as never);
  vi.mocked(canUploadContentChapter).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  await syncContentServer();
  expect(fingerprintContentChapter).toHaveBeenCalledOnce();
  expect(uploadContentChapter).not.toHaveBeenCalled();
  await syncContentServer();
  expect(uploadContentChapter).toHaveBeenCalledOnce();
});

it("rechecks a persisted server deletion without a rescan or a new local journal entry", async () => {
  serveMissingFileChapter();
  vi.mocked(listContentSyncWorkChapters).mockResolvedValue([{ chapterId: 1, pluginId: "p", sourceNovelId: "n", position: 1, novelPath: "n", chapterPath: "c", isDownloaded: true, mediaRepairNeeded: false }] as never);
  memory.set("norea-content-catalog:http://localhost:7788", JSON.stringify({ cursor: 0, localCursor: 0, uploadConflictPolicy: "prefer-complete", includesIncompleteChapters: true, localDiscoveryVersion: 1, tombstones: { '["p","n","c"]': true }, uploaded: { '["p","n","c"]': "old" }, downloads: {}, excluded: [], pendingUploads: [] }));
  await syncContentServer();
  expect(listContentSyncChapters).not.toHaveBeenCalled();
  expect(listContentSyncWorkChapters).toHaveBeenCalledExactlyOnceWith(['["p","n"]']);
  expect(uploadContentChapter).toHaveBeenCalledTimes(1);
  expect(JSON.parse(memory.get("norea-content-catalog:http://localhost:7788")!)).toMatchObject({ tombstones: {}, pendingUploads: [] });
  await syncContentServer();
  expect(listContentSyncWorkChapters).toHaveBeenCalledOnce();
  expect(uploadContentChapter).toHaveBeenCalledOnce();
});

it("uploads a source download journaled before the server deletion reaches this device", async () => {
  vi.mocked(listContentSyncChapters).mockResolvedValue([{ chapterId: 1, pluginId: "p", sourceNovelId: "n", position: 1, novelPath: "n", chapterPath: "c", isDownloaded: true, mediaRepairNeeded: false }] as never);
  memory.set("norea-content-catalog:http://localhost:7788", JSON.stringify({ cursor: 0, localCursor: 0, uploadConflictPolicy: "prefer-complete", includesIncompleteChapters: true, tombstones: { '["p","n","c"]': true }, uploaded: {}, downloads: {}, excluded: [], pendingUploads: [] }));
  changed('content:["p","n","c"]', null);
  changed('source-download:["p","n","c"]', null);
  await syncContentServer();
  expect(uploadContentChapter).toHaveBeenCalledOnce();
  expect(await readServerChapterDeletionExclusions("http://localhost:7788")).toEqual(new Set());
});

it("keeps an API-deleted chapter off the server when only its local metadata changed", async () => {
  vi.mocked(listContentSyncChapters).mockResolvedValue([{ chapterId: 1, pluginId: "p", sourceNovelId: "n", position: 1, novelPath: "n", chapterPath: "c", isDownloaded: true, mediaRepairNeeded: false }] as never);
  memory.set("norea-content-catalog:http://localhost:7788", JSON.stringify({ cursor: 0, localCursor: 0, uploadConflictPolicy: "prefer-complete", includesIncompleteChapters: true, tombstones: { '["p","n","c"]': true }, uploaded: {}, downloads: {}, excluded: [], pendingUploads: [] }));
  changed('content:["p","n","c"]', null);
  await syncContentServer();
  expect(uploadContentChapter).not.toHaveBeenCalled();
  expect(await readServerChapterDeletionExclusions("http://localhost:7788")).toEqual(new Set(['["p","n",["path","c"]]']));
});

it("keeps every stored copy of an API-deleted chapter off the server until a new source download", async () => {
  const key = "norea-content-catalog:http://localhost:7788";
  const row = { chapterId: 1, pluginId: "p", sourceNovelId: "n", position: 1, novelPath: "n", chapterPath: "c", chapterNumber: "1", isDownloaded: true, mediaRepairNeeded: false };
  memory.set(key, JSON.stringify({ cursor: 1, localCursor: 0, uploadConflictPolicy: "prefer-complete", includesIncompleteChapters: true, localDiscoveryVersion: 1, tombstones: { '["p","n","c"]': true }, uploaded: { '["p","n","c"]': "old" }, downloads: { '["p","n","c"]': true }, excluded: [], pendingUploads: [] }));
  vi.mocked(listContentSyncWorkChapters).mockResolvedValue([row] as never);
  await syncContentServer();
  expect(native.stage).not.toHaveBeenCalled();
  expect(uploadContentChapter).not.toHaveBeenCalled();
  expect(JSON.parse(memory.get(key)!)).toMatchObject({ tombstones: {}, pendingUploads: [] });
  expect(await readServerChapterDeletionExclusions("http://localhost:7788")).toEqual(new Set(['["p","n",["number",1]]']));

  vi.mocked(listContentSyncChapters).mockResolvedValue([row] as never);
  changed('content:["p","n","c"]', null);
  await syncContentServer();
  expect(uploadContentChapter).not.toHaveBeenCalled();

  await setServerChapterDeletionExclusion("http://localhost:7788", { pluginId: "p", novelId: "n", novelPath: "n", chapterPath: "c" }, "1", false);
  changed('source-download:["p","n","c"]', null);
  changed('content:["p","n","c"]', null);
  await syncContentServer();
  expect(uploadContentChapter).toHaveBeenCalledOnce();
});

it("does not upload a chapter whose server deletion lands while the pass runs", async () => {
  const key = "norea-content-catalog:http://localhost:7788";
  const row = { chapterId: 1, pluginId: "p", sourceNovelId: "n", position: 1, novelPath: "n", chapterPath: "c", isDownloaded: true, mediaRepairNeeded: false };
  memory.set(key, JSON.stringify({ cursor: 0, localCursor: 0, uploadConflictPolicy: "prefer-complete", includesIncompleteChapters: true, localDiscoveryVersion: 1, tombstones: {}, uploaded: {}, downloads: {}, excluded: [], pendingUploads: [] }));
  vi.mocked(listContentSyncChapters).mockResolvedValue([row] as never);
  vi.mocked(listContentSyncWorkChapters).mockResolvedValue([row] as never);
  changed('content:["p","n","c"]', null);
  let catalogRequests = 0;
  const original = vi.mocked(appFetch).getMockImplementation()!;
  vi.mocked(appFetch).mockImplementation((url, init) => {
    if (!String(url).includes("/catalog/changes?")) return original(url, init);
    catalogRequests++;
    return Promise.resolve(Response.json(catalogRequests === 2
      ? { items: [{ deleted: true, sequence: 1, identity: { pluginId: "p", novelId: "n", novelPath: "n", chapterPath: "c" } }], cursor: 1, hasMore: false }
      : { items: [], cursor: catalogRequests < 2 ? 0 : 1, hasMore: false }));
  });
  await syncContentServer();
  expect(uploadContentChapter).not.toHaveBeenCalled();
  expect(await readServerChapterDeletionExclusions("http://localhost:7788")).toEqual(new Set(['["p","n",["path","c"]]']));
  expect(JSON.parse(memory.get(key)!)).toMatchObject({ cursor: 1, tombstones: {}, pendingUploads: [] });
});

it("keeps a deletion signal for the next pass when its server lookup fails", async () => {
  const key = "norea-content-catalog:http://localhost:7788";
  memory.set(key, JSON.stringify({ cursor: 1, localCursor: 0, uploadConflictPolicy: "prefer-complete", includesIncompleteChapters: true, localDiscoveryVersion: 1, tombstones: { '["p","n","c"]': true }, uploaded: {}, downloads: {}, excluded: [], pendingUploads: [] }));
  vi.mocked(listContentSyncWorkChapters).mockResolvedValue([{ chapterId: 1, pluginId: "p", sourceNovelId: "n", position: 1, novelPath: "n", chapterPath: "c", isDownloaded: true, mediaRepairNeeded: false }] as never);
  const original = vi.mocked(appFetch).getMockImplementation()!;
  vi.mocked(appFetch).mockImplementation((url, init) => String(url).includes("/catalog/chapter?")
    ? Promise.resolve(new Response(null, { status: 503 })) : original(url, init));
  await expect(syncContentServer()).rejects.toThrow();
  expect(uploadContentChapter).not.toHaveBeenCalled();
  expect(JSON.parse(memory.get(key)!).tombstones).toEqual({ '["p","n","c"]': true });
  expect(await readServerChapterDeletionExclusions("http://localhost:7788")).toEqual(new Set());
});

it("skips every local chapter belonging to a deleted server work", async () => {
  vi.mocked(listContentSyncChapters).mockResolvedValue([{ chapterId: 1, pluginId: "p", sourceNovelId: "n", position: 1, novelPath: "n", chapterPath: "not-yet-uploaded", isDownloaded: true, mediaRepairNeeded: false }] as never);
  vi.mocked(syncWorkMetadata).mockResolvedValue({ deletedWorks: new Set(["work-id"]), changedOutsideCache: [] });
  await syncContentServer();
  expect(fingerprintContentChapter).not.toHaveBeenCalled();
  expect(uploadContentChapter).not.toHaveBeenCalled();
  expect(useContentSyncStore.getState().status).toBe("idle");
});

it("queues a remote deletion before advancing the catalog checkpoint without local changes", async () => {
  serveMissingFileChapter();
  const key = "norea-content-catalog:http://localhost:7788";
  const row = { chapterId: 1, pluginId: "p", sourceNovelId: "n", position: 1, novelPath: "n", chapterPath: "c", isDownloaded: true, mediaRepairNeeded: false, contentBytes: 10, mediaBytes: 0 };
  memory.set(key, JSON.stringify({ cursor: 0, localCursor: 0, uploadConflictPolicy: "prefer-complete", includesIncompleteChapters: true, tombstones: {}, uploaded: {}, downloads: {}, excluded: [], pendingUploads: [] }));
  vi.mocked(listContentSyncWorkChapters).mockResolvedValue([row] as never);
  const original = vi.mocked(appFetch).getMockImplementation()!;
  vi.mocked(appFetch).mockImplementation((url, init) => String(url).includes("/catalog/changes?") ? Promise.resolve(Response.json({
    items: new URL(String(url)).searchParams.get("after") === "0" ? [{ deleted: true, sequence: 1, identity: { pluginId: "p", novelId: "n", novelPath: "n", chapterPath: "c" } }] : [],
    cursor: 1, hasMore: false,
  })) : original(url, init));
  vi.mocked(uploadContentChapter).mockImplementationOnce(async () => {
    expect(JSON.parse(memory.get(key)!)).toMatchObject({ cursor: 1, localCursor: 0, uploadConflictPolicy: "prefer-complete", includesIncompleteChapters: true, tombstones: {}, pendingUploads: ['["p","n","c"]'] });
    return {} as never;
  });
  await syncContentServer();
  expect(uploadContentChapter).toHaveBeenCalledOnce();
  expect(JSON.parse(memory.get(key)!)).toMatchObject({ cursor: 1, tombstones: {}, pendingUploads: [] });
});

it.each([false, true])("handles a deletion discovered only in the final catalog pull with one bounded upload phase (failure: %s)", async failUpload => {
  serveMissingFileChapter();
  const key = "norea-content-catalog:http://localhost:7788";
  const row = { chapterId: 1, novelId: 1, pluginId: "p", sourceNovelId: "n", position: 1, novelPath: "n", chapterPath: "c",
    novelName: "Novel", chapterName: "One", isDownloaded: true, mediaRepairNeeded: false };
  memory.set(key, JSON.stringify({ cursor: 0, localCursor: 0, uploadConflictPolicy: "prefer-complete", includesIncompleteChapters: true, localDiscoveryVersion: 1, tombstones: {}, uploaded: {}, downloads: {}, excluded: [], pendingUploads: [] }));
  vi.mocked(listContentSyncWorkChapters).mockResolvedValue([row] as never);
  let catalogRequests = 0;
  const original = vi.mocked(appFetch).getMockImplementation()!;
  vi.mocked(appFetch).mockImplementation((url, init) => {
    if (!String(url).includes("/catalog/changes?")) return original(url, init);
    catalogRequests++;
    return Promise.resolve(Response.json(catalogRequests === 1 ? { items: [], cursor: 0, hasMore: false } : {
      items: [{ deleted: true, sequence: catalogRequests - 1, identity: { pluginId: "p", novelId: "n", novelPath: "n", chapterPath: "c" } }],
      cursor: catalogRequests - 1, hasMore: false,
    }));
  });
  if (failUpload) vi.mocked(uploadContentChapter).mockRejectedValueOnce(new Error("offline"));
  const syncing = syncContentServer();
  if (failUpload) await expect(syncing).rejects.toThrow("offline");
  else await syncing;
  expect(catalogRequests).toBe(2);
  expect(readContentJournal).toHaveBeenCalledTimes(2);
  expect(uploadContentChapter).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ chapterId: 1 }));
  expect(listContentSyncWorkChapters).toHaveBeenCalledExactlyOnceWith(['["p","n"]']);
  expect(JSON.parse(memory.get(key)!)).toMatchObject({
    cursor: 1, localCursor: 0, uploadConflictPolicy: "prefer-complete", includesIncompleteChapters: true, tombstones: {}, pendingUploads: failUpload ? ['["p","n","c"]'] : [],
  });
});

it.each([
  { localPath: "norea-folder:1", remotePath: "/chapter/1" },
  { localPath: "/chapter/1", remotePath: "norea-folder:1" },
])("rechecks deleted chapter $remotePath against local $localPath and skips existing sibling files", async ({ localPath, remotePath }) => {
  const key = "norea-content-catalog:http://localhost:7788";
  const chapters = [1, 2].map(chapterId => ({ chapterId, novelId: 1, pluginId: "p", sourceNovelId: "n", position: chapterId, novelPath: "/work",
    chapterPath: chapterId === 1 ? localPath : "/chapter/2", chapterNumber: String(chapterId),
    novelName: "Novel", chapterName: `Chapter ${chapterId}`, isDownloaded: true, mediaRepairNeeded: false }));
  memory.set(key, JSON.stringify({ cursor: 1, localCursor: 0, uploadConflictPolicy: "prefer-complete", includesIncompleteChapters: true, tombstones: { [JSON.stringify(["p", "/work", remotePath])]: true }, uploaded: {}, downloads: {}, excluded: [], pendingUploads: [] }));
  vi.mocked(listContentSyncWorkChapters).mockResolvedValue(chapters as never);
  const original = vi.mocked(appFetch).getMockImplementation()!;
  vi.mocked(appFetch).mockImplementation((url, init) => String(url).includes("/catalog/chapter?") && new URL(String(url)).searchParams.get("chapterPath") === "/chapter/2"
    ? Promise.resolve(Response.json({ id: "existing", deleted: false, complete: true, manifest: { identity: { pluginId: "p", novelId: "n", novelPath: "/work", chapterPath: "/chapter/2" }, chapter: { chapterNumber: "2" } } })) : original(url, init));
  await syncContentServer();
  expect(listContentSyncWorkChapters).toHaveBeenCalledExactlyOnceWith(['["p","/work"]']);
  expect(native.stage).toHaveBeenCalledOnce();
  expect(uploadContentChapter).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    chapterId: 1, manifest: expect.objectContaining({ identity: { pluginId: "p", novelId: "n", novelPath: "/work", chapterPath: localPath } }),
  }));
  expect(JSON.parse(memory.get(key)!)).toMatchObject({ tombstones: {}, pendingUploads: [] });
});

it("retains the resolved local identity after a deleted chapter upload fails", async () => {
  const key = "norea-content-catalog:http://localhost:7788";
  const row = { chapterId: 1, novelId: 1, pluginId: "p", sourceNovelId: "n", position: 1, novelPath: "/work", chapterPath: "norea-folder:1", chapterNumber: "1",
    novelName: "Novel", chapterName: "One", isDownloaded: true, mediaRepairNeeded: false };
  memory.set(key, JSON.stringify({ cursor: 1, localCursor: 0, uploadConflictPolicy: "prefer-complete", includesIncompleteChapters: true, tombstones: { '["p","/work","/chapter/1"]': true }, uploaded: {}, downloads: {}, excluded: [], pendingUploads: [] }));
  vi.mocked(listContentSyncWorkChapters).mockResolvedValue([row] as never);
  vi.mocked(uploadContentChapter).mockRejectedValueOnce(new Error("offline"));
  await expect(syncContentServer()).rejects.toThrow("offline");
  expect(JSON.parse(memory.get(key)!)).toMatchObject({ tombstones: {}, pendingUploads: ['["p","/work","norea-folder:1"]'] });

  vi.mocked(listContentSyncChapters).mockResolvedValue([row] as never);
  await syncContentServer();
  expect(listContentSyncChapters).toHaveBeenLastCalledWith(['["p","/work","norea-folder:1"]'], false);
  expect(listContentSyncWorkChapters).toHaveBeenCalledOnce();
  expect(uploadContentChapter).toHaveBeenCalledTimes(2);
  expect(JSON.parse(memory.get(key)!)).toMatchObject({ tombstones: {}, pendingUploads: [] });
});

it("does not restore a whole work while processing its deleted chapter signals", async () => {
  const key = "norea-content-catalog:http://localhost:7788";
  memory.set(key, JSON.stringify({ cursor: 1, localCursor: 0, uploadConflictPolicy: "prefer-complete", includesIncompleteChapters: true, tombstones: { '["p","n","c"]': true }, uploaded: {}, downloads: {}, excluded: [], pendingUploads: [] }));
  vi.mocked(listContentSyncWorkChapters).mockResolvedValue([{ chapterId: 1, pluginId: "p", sourceNovelId: "n", position: 1, novelPath: "n", chapterPath: "c", isDownloaded: true, mediaRepairNeeded: false }] as never);
  vi.mocked(syncWorkMetadata).mockResolvedValue({ deletedWorks: new Set(["work-id"]), changedOutsideCache: [] });
  await syncContentServer();
  expect(native.stage).not.toHaveBeenCalled();
  expect(uploadContentChapter).not.toHaveBeenCalled();
  expect(JSON.parse(memory.get(key)!)).toMatchObject({ tombstones: {}, pendingUploads: [] });
});

it("keeps chapter catalogs from replacing full work metadata with per-chapter files", async () => {
  const original = vi.mocked(appFetch).getMockImplementation()!;
  const entry = { deleted: false, sequence: 1, identity: { pluginId: "p", novelId: "n", novelPath: "n", chapterPath: "c" } };
  vi.mocked(appFetch).mockImplementation((url, init) => String(url).includes("/catalog/changes?")
    ? Promise.resolve(Response.json({ items: [entry], cursor: 1, hasMore: false })) : original(url, init));
  await syncContentServer();
  expect(JSON.parse(memory.get("norea-content-catalog:http://localhost:7788")!)).toMatchObject({ cursor: 1, tombstones: {} });
  expect(importContentMetadata).not.toHaveBeenCalled();
});

it("detects equal-size content changes without uploading unchanged content again", async () => {
  vi.mocked(listContentSyncChapters).mockResolvedValue([{ chapterId: 1, novelId: 1, pluginId: "p", sourceNovelId: "n", novelPath: "n", chapterPath: "c", novelName: "Novel", chapterName: "Chapter", contentType: "html", position: 1, page: "1", isDownloaded: true, mediaRepairNeeded: false, contentBytes: 10, mediaBytes: 0 }] as never);
  await syncContentServer();
  await syncContentServer();
  expect(uploadContentChapter).toHaveBeenCalledTimes(1);
  useContentSyncStore.setState({ deviceKey: null });
  await syncContentServer();
  expect(uploadContentChapter).toHaveBeenCalledTimes(1);
  vi.mocked(fingerprintContentChapter).mockResolvedValue("fingerprint-b");
  changed('content:["p","n","c"]', null);
  await syncContentServer();
  expect(uploadContentChapter).toHaveBeenCalledTimes(2);
});

it("uploads later chapters after a local package failure and retries only the failed chapter", async () => {
  const chapters = [1, 2].map(id => ({ chapterId: id, novelId: 1, pluginId: "p", sourceNovelId: "n", novelPath: "n",
    chapterPath: `c${id}`, novelName: "Novel", chapterName: `Chapter ${id}`, contentType: "html",
    position: id, page: "1", isDownloaded: true, mediaRepairNeeded: false }));
  vi.mocked(listContentSyncChapters).mockResolvedValue(chapters as never);
  vi.mocked(uploadContentChapter).mockImplementation(async input => {
    if (input.chapterId === 1) throw new Error("content sync: body references missing media: image.png");
    return {} as never;
  });
  await expect(syncContentServer()).rejects.toThrow("Novel / Chapter 1");
  expect(vi.mocked(uploadContentChapter).mock.calls.map(([input]) => input.chapterId)).toEqual([1, 2]);
  const saved = JSON.parse(memory.get("norea-content-catalog:http://localhost:7788")!);
  expect(saved.pendingUploads).toEqual(['["p","n","c1"]']);
  expect(Object.keys(saved.uploaded)).toEqual(['["p","n","c2"]']);
  vi.mocked(uploadContentChapter).mockClear();
  vi.mocked(uploadContentChapter).mockResolvedValue({} as never);
  await syncContentServer();
  expect(vi.mocked(uploadContentChapter).mock.calls.map(([input]) => input.chapterId)).toEqual([1]);
  expect(JSON.parse(memory.get("norea-content-catalog:http://localhost:7788")!).pendingUploads).toEqual([]);
});

it("preserves the upload rejection when an expired device registration is forgotten", async () => {
  vi.mocked(listContentSyncChapters).mockResolvedValue([{ chapterId: 1, novelId: 1, pluginId: "p", sourceNovelId: "n", novelPath: "n", chapterPath: "c", novelName: "Novel", chapterName: "Chapter", contentType: "html", position: 1, page: "1", isDownloaded: true, mediaRepairNeeded: false }] as never);
  vi.mocked(uploadContentChapter).mockImplementation(async () => {
    useContentSyncStore.setState({ deviceKey: null });
    throw new ContentServerError(401, "Device registration expired");
  });
  await expect(syncContentServer()).rejects.toMatchObject({ status: 401, message: "Device registration expired" });
  expect(useContentSyncStore.getState()).toMatchObject({ status: "error", error: "Device registration expired" });
  expect(JSON.parse(memory.get("norea-content-catalog:http://localhost:7788")!).pendingUploads).toEqual(['["p","n","c"]']);
});

it("shows and saves upload progress before a large batch finishes", async () => {
  const chapters = Array.from({ length: 30 }, (_, index) => ({ chapterId: index + 1, novelId: 1, pluginId: "p", sourceNovelId: "n", novelPath: "n",
    chapterPath: `c${index + 1}`, novelName: "Novel", chapterName: `Chapter ${index + 1}`, contentType: "html",
    position: index + 1, page: "1", isDownloaded: true, mediaRepairNeeded: false }));
  vi.mocked(listContentSyncChapters).mockResolvedValue(chapters as never);
  let resume!: () => void;
  vi.mocked(uploadContentChapter).mockImplementation(async input => {
    if (input.chapterId === 26) await new Promise<void>(resolve => { resume = resolve; });
    return {} as never;
  });
  const running = syncContentServer();
  await vi.waitFor(() => expect(resume).toEqual(expect.any(Function)));
  try {
    const saved = JSON.parse(memory.get("norea-content-catalog:http://localhost:7788")!);
    expect(Object.keys(saved.uploaded)).toHaveLength(25);
    expect(useContentSyncStore.getState()).toMatchObject({ status: "syncing", progress: { completed: 25, total: 30, uploaded: 25, failed: 0 } });
  } finally { resume(); await running; }
  expect(useContentSyncStore.getState()).toMatchObject({ status: "idle", progress: { completed: 30, total: 30, uploaded: 30, failed: 0 } });
});

it("does not mark a failed native import downloaded and preserves readable directory names", async () => {
  vi.mocked(listContentSyncChapters).mockResolvedValue([{ chapterId: 91, novelId: 90, pluginId: "source", sourceNovelId: "work", novelPath: "/work", chapterPath: "/chapter", novelName: "A work", chapterName: "Opening", position: 1, page: "1" }] as never);
  vi.mocked(native.download).mockRejectedValueOnce(new Error("invalid checksum"));
  await expect(downloadServerChapter({ id: "server-id", deleted: false, complete: true, manifest: { identity: { pluginId: "source", novelId: "work", novelPath: "/work", chapterPath: "/chapter" } } } as never)).rejects.toThrow("invalid checksum");
  expect(markContentInstalled).not.toHaveBeenCalled();
  expect(vi.mocked(native.download).mock.calls[0]![0]).toMatchObject({ chapterId: 91, storageDir: "contents/source/work/1" });
});

it("skips a recovered chapter already stored under the exact-work server identity", async () => {
  vi.mocked(listContentSyncChapters).mockResolvedValue([{ chapterId: 1, novelId: 1, pluginId: "p", sourceNovelId: "n", novelPath: "/work", chapterPath: "norea-folder:1", chapterNumber: "1", novelName: "Novel", chapterName: "One", contentType: "html", position: 1, page: "1", isDownloaded: true, mediaRepairNeeded: false }] as never);
  const original = vi.mocked(appFetch).getMockImplementation()!;
  vi.mocked(appFetch).mockImplementation((url, init) => String(url).includes("/catalog/chapter?")
    ? Promise.resolve(Response.json({ deleted: false, complete: true, manifest: { identity: { pluginId: "p", novelId: "n", novelPath: "/work", chapterPath: "/chapter/1" }, chapter: { chapterNumber: "1" } } })) : original(url, init));
  await syncContentServer();
  expect(uploadContentChapter).not.toHaveBeenCalled();
  const lookup = vi.mocked(appFetch).mock.calls.find(([url]) => String(url).includes("/catalog/chapter?"));
  expect(new URL(String(lookup?.[0])).searchParams.get("chapterNumber")).toBe("1");
});

it.each(["norea-folder:1", "/chapter/1"])("resolves a source upload against same-ordinal complete server chapter %s under prefer-complete", async remotePath => {
  vi.mocked(listContentSyncChapters).mockResolvedValue([{ chapterId: 1, novelId: 1, pluginId: "p", sourceNovelId: "n", novelPath: "/work", chapterPath: "/chapter/1", chapterNumber: "1", novelName: "Novel", chapterName: "One", contentType: "html", position: 1, page: "1", isDownloaded: true, mediaRepairNeeded: false }] as never);
  const original = vi.mocked(appFetch).getMockImplementation()!;
  vi.mocked(appFetch).mockImplementation((url, init) => String(url).includes("/catalog/chapter?")
    ? Promise.resolve(Response.json({ deleted: false, complete: true, manifest: { identity: { pluginId: "p", novelId: "n", novelPath: "/work", chapterPath: remotePath }, chapter: { chapterNumber: remotePath === "/chapter/1" ? null : "1" } } })) : original(url, init));
  await syncContentServer();
  expect(uploadContentChapter).not.toHaveBeenCalled();
});

it.each([true, false])("uploads under its own identity when another source chapter holds the same ordinal (server copy complete: %s)", async complete => {
  vi.mocked(listContentSyncChapters).mockResolvedValue([{
    chapterId: 1, novelId: 1, pluginId: "p", sourceNovelId: "n", novelPath: "/work", chapterPath: "/chapter/1",
    chapterNumber: "1", novelName: "Novel", chapterName: "One", contentType: "html", position: 1, page: "1",
    isDownloaded: true, mediaRepairNeeded: false, contentBytes: 12,
  }] as never);
  const original = vi.mocked(appFetch).getMockImplementation()!;
  vi.mocked(appFetch).mockImplementation((url, init) => String(url).includes("/catalog/chapter?")
    ? Promise.resolve(Response.json({
      id: "existing-id", deleted: false, complete,
      manifest: { identity: { pluginId: "p", novelId: "n", novelPath: "/work", chapterPath: "/other-chapter/1" }, chapter: { chapterNumber: "1" } },
    })) : original(url, init));
  await syncContentServer();
  expect(uploadContentChapter).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    chapterId: 1,
    manifest: expect.objectContaining({
      identity: { pluginId: "p", novelId: "n", novelPath: "/work", chapterPath: "/chapter/1" },
    }),
  }));
});

it.each([404, 409])("handles recovered chapter lookup status %s without replacing ambiguous content", async status => {
  vi.mocked(listContentSyncChapters).mockResolvedValue([{ chapterId: 1, novelId: 1, pluginId: "p", sourceNovelId: "n", novelPath: "/work", chapterPath: "norea-folder:1", chapterNumber: "1", novelName: "Novel", chapterName: "One", contentType: "html", position: 1, page: "1", isDownloaded: true, mediaRepairNeeded: false }] as never);
  const original = vi.mocked(appFetch).getMockImplementation()!;
  vi.mocked(appFetch).mockImplementation((url, init) => String(url).includes("/catalog/chapter?")
    ? Promise.resolve(new Response(null, { status })) : original(url, init));
  if (status === 404) {
    await syncContentServer();
    expect(uploadContentChapter).toHaveBeenCalledWith(expect.objectContaining({ manifest: expect.objectContaining({ identity: { pluginId: "p", novelId: "n", novelPath: "/work", chapterPath: "norea-folder:1" } }) }));
  } else {
    await expect(syncContentServer()).rejects.toThrow("409");
    expect(uploadContentChapter).not.toHaveBeenCalled();
    expect(JSON.parse(memory.get("norea-content-catalog:http://localhost:7788")!).pendingUploads).toEqual(['["p","/work","norea-folder:1"]']);
  }
});

it.each([
  { pluginId: "other", novelPath: "/work", chapterPath: "/chapter/1", number: "1", deleted: false },
  { pluginId: "p", novelId: "n", novelPath: "/other", chapterPath: "/chapter/1", number: "1", deleted: false },
  { pluginId: "p", novelId: "n", novelPath: "/work", chapterPath: "/chapter/2", number: "2", deleted: false },
  { pluginId: "p", novelId: "n", novelPath: "/work", chapterPath: "/chapter/1", number: "1", deleted: true },
])("rejects a recovered upload lookup outside its requested chapter: %j", async match => {
  vi.mocked(listContentSyncChapters).mockResolvedValue([{ chapterId: 1, novelId: 1, pluginId: "p", sourceNovelId: "n", position: 1, novelPath: "/work", chapterPath: "norea-folder:1", chapterNumber: "1", novelName: "Novel", chapterName: "One", isDownloaded: true, mediaRepairNeeded: false }] as never);
  const original = vi.mocked(appFetch).getMockImplementation()!;
  vi.mocked(appFetch).mockImplementation((url, init) => String(url).includes("/catalog/chapter?")
    ? Promise.resolve(Response.json({ deleted: match.deleted, manifest: { identity: { pluginId: match.pluginId, novelPath: match.novelPath, chapterPath: match.chapterPath }, chapter: { chapterNumber: match.number } } })) : original(url, init));
  await expect(syncContentServer()).rejects.toThrow("identity does not match");
  expect(uploadContentChapter).not.toHaveBeenCalled();
});

it("keeps the saved device key when registration is blocked and retries it after unblocking", async () => {
  const original = vi.mocked(appFetch).getMockImplementation()!;
  let blocked = true;
  vi.mocked(appFetch).mockImplementation((url, init) => blocked && String(url).endsWith("/devices/register")
    ? Promise.resolve(new Response(null, { status: 403 })) : original(url, init));
  await expect(syncContentServer()).rejects.toThrow("403");
  const saved = memory.get("norea-content-device:http://localhost:7788");
  expect(saved).toMatch(/^[a-f0-9]{64}$/);
  expect(useContentSyncStore.getState().blocked).toBe(true);
  await expect(syncContentServer()).rejects.toThrow("403");
  expect(memory.get("norea-content-device:http://localhost:7788")).toBe(saved);
  expect(uploadContentChapter).not.toHaveBeenCalled();
  blocked = false;
  await syncContentServer();
  expect(useContentSyncStore.getState()).toMatchObject({ blocked: false, deviceKey: saved });
});

it("uses the device credential for delete and restore without changing local downloads", async () => {
  const entry = { id: "chapter-1", manifest: { identity: { pluginId: "p", novelId: "n", novelPath: "n", chapterPath: "c" }, chapter: { chapterNumber: "1" } } } as never;
  await deleteServerChapter(entry);
  await restoreServerChapter(entry);
  const calls = vi.mocked(appFetch).mock.calls.filter(([url]) => String(url).includes("/chapters/chapter-1"));
  expect(calls.map(([, init]) => init?.method)).toEqual(["DELETE", "POST"]);
  expect(calls[0]?.[1]?.headers).toMatchObject({ Authorization: `Bearer ${memory.get("norea-content-device:http://localhost:7788")}` });
  expect(markContentInstalled).not.toHaveBeenCalled();
});

it("does not transfer to a newly selected server when registration completes for the previous server", async () => {
  const original = vi.mocked(appFetch).getMockImplementation()!;
  vi.mocked(appFetch).mockImplementation(async (url, init) => {
    if (String(url).endsWith("/devices/register")) useContentSyncStore.getState().setServerUrl("http://other-server");
    return original(url, init);
  });
  await expect(syncContentServer()).rejects.toThrow("changed during device registration");
  expect(vi.mocked(appFetch).mock.calls.some(([url]) => String(url).includes("/chapters"))).toBe(false);
  expect(useContentSyncStore.getState().deviceKey).toBeNull();
});

it("downloads a selected origin chapter without full catalogs or foreground sync state changes", async () => {
  useContentSyncStore.setState({ status: "syncing" });
  vi.mocked(listContentSyncChapters).mockResolvedValue([{ chapterId: 91, novelId: 90, pluginId: "source", sourceNovelId: "work", novelPath: "/work", chapterPath: "/chapter", novelName: "A work", chapterName: "Opening", position: 1, page: "1" }] as never);
  vi.mocked(native.download).mockResolvedValue({ contentBytes: 10, mediaBytes: 0, mediaComplete: true });
  const entry = { id: "one", deleted: false, complete: true, manifest: { identity: { pluginId: "source", novelId: "work", novelPath: "/work", chapterPath: "/chapter" }, chapter: { contentType: "html" } } } as never;
  await expect(downloadServerChapterFromServer(entry, "http://origin-server")).resolves.toEqual({ novelId: 90, chapterId: 91 });
  expect(native.download).toHaveBeenCalledWith(expect.objectContaining({ serverUrl: "http://origin-server" }));
  expect(syncWorkMetadata).not.toHaveBeenCalled();
  expect(readContentCatalogCache).not.toHaveBeenCalled();
  expect(writeContentCatalogCache).not.toHaveBeenCalled();
  expect(useContentSyncStore.getState().status).toBe("syncing");
  expect(useContentSyncStore.getState().deviceKey).toBeNull();
});

it.each(["before transfer", "before installation"])("rejects a different source novel ID %s", async phase => {
  const target = { pluginId: "source", novelId: "work", novelPath: "/work", chapterPath: "/chapter" };
  const row = { chapterId: 7, novelId: 3, pluginId: "source", sourceNovelId: "work", novelPath: "/work", chapterPath: "/chapter",
    novelName: "Book", chapterName: "One", chapterNumber: "1", position: 1, page: "1" };
  const other = { ...row, sourceNovelId: "different-work" };
  if (phase === "before transfer") vi.mocked(listContentSyncChapters).mockResolvedValue([other] as never);
  else vi.mocked(listContentSyncChapters).mockResolvedValueOnce([row] as never).mockResolvedValue([other] as never);
  native.download.mockResolvedValue({ contentBytes: 10, mediaBytes: 0, mediaComplete: true });
  const entry = { id: "one", deleted: false, complete: true, manifest: { identity: target, chapter: { contentType: "html" } } } as never;
  await expect(downloadServerChapterFromServer(entry, "http://server", { token: "registered", target })).rejects.toThrow("novel ID");
  expect(native.install).not.toHaveBeenCalled();
  expect(markContentInstalled).not.toHaveBeenCalled();
});

it("does not install a server response that arrived after local deletion", async () => {
  const target = { pluginId: "source", novelId: "work", novelPath: "/work", chapterPath: "/chapter" };
  const row = { chapterId: 7001, novelId: 3, pluginId: "source", sourceNovelId: "work", novelPath: "/work", chapterPath: "/chapter", novelName: "Book", chapterName: "One", position: 1, page: "1" };
  vi.mocked(listContentSyncChapters).mockResolvedValue([row] as never);
  let release!: (value: { contentBytes: number; mediaBytes: number; mediaComplete: boolean }) => void;
  native.download.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const entry = { id: "one", deleted: false, complete: true, manifest: { identity: target, chapter: { contentType: "html" } } } as never;
  const downloading = downloadServerChapterFromServer(entry, "http://server", { token: "registered", target });
  await vi.waitFor(() => expect(release).toBeTypeOf("function"));
  await withChapterDownloadDeletion([row.chapterId], async () => {});
  release({ contentBytes: 10, mediaBytes: 0, mediaComplete: true });
  await expect(downloading).rejects.toThrow("changed");
  expect(native.install).not.toHaveBeenCalled();
});

it("rejects an in-flight server response blocked by an active deletion", async () => {
  const target = { pluginId: "source", novelId: "work", novelPath: "/active-delete", chapterPath: "/chapter" };
  const row = { chapterId: 7003, novelId: 3, pluginId: "source", sourceNovelId: "work", novelPath: target.novelPath, chapterPath: target.chapterPath, novelName: "Book", chapterName: "One", position: 1, page: "1" };
  vi.mocked(listContentSyncChapters).mockResolvedValue([row] as never);
  let releaseDownload!: (value: { contentBytes: number; mediaBytes: number; mediaComplete: boolean }) => void;
  native.download.mockImplementationOnce(() => new Promise(resolve => { releaseDownload = resolve; }));
  const entry = { id: "one", deleted: false, complete: true, manifest: { identity: target, chapter: { contentType: "html" } } } as never;
  const downloading = downloadServerChapterFromServer(entry, "http://server", { token: "registered", target });
  await vi.waitFor(() => expect(releaseDownload).toBeTypeOf("function"));
  let releaseDeletion!: () => void;
  const gate = new Promise<void>(resolve => { releaseDeletion = resolve; });
  const deletion = withChapterDownloadDeletion([row.chapterId], () => gate);
  releaseDownload({ contentBytes: 10, mediaBytes: 0, mediaComplete: true });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(native.install).not.toHaveBeenCalled();
  releaseDeletion();
  await deletion;
  await expect(downloading).rejects.toThrow("changed");
  expect(native.install).not.toHaveBeenCalled();
});

it("allows a server installation already holding the work queue to finish before cleanup", async () => {
  const target = { pluginId: "source", novelId: "work", novelPath: "/work-lock-test", chapterPath: "/chapter" };
  const row = { chapterId: 7002, novelId: 3, pluginId: "source", sourceNovelId: "work", novelPath: target.novelPath, chapterPath: target.chapterPath, novelName: "Book", chapterName: "One", position: 1, page: "1" };
  let release!: () => void;
  let secondLookup!: () => void;
  const lookupStarted = new Promise<void>(resolve => { secondLookup = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  let lookups = 0;
  vi.mocked(listContentSyncChapters).mockImplementation(async () => {
    if (++lookups === 2) { secondLookup(); await gate; }
    return [row] as never;
  });
  native.download.mockResolvedValue({ contentBytes: 10, mediaBytes: 0, mediaComplete: true });
  const entry = { id: "one", deleted: false, complete: true, manifest: { identity: target, chapter: { contentType: "html" } } } as never;
  const downloading = downloadServerChapterFromServer(entry, "http://server", { token: "registered", target });
  await lookupStarted;
  const events: string[] = [];
  const cleanup = withChapterDownloadDeletion([row.chapterId], async () => {
    await waitForChapterDownloadWrites([row.chapterId]);
    await runWorkContentStorageOperation(target.pluginId, target.novelPath, async () => { events.push("cleanup"); });
  });
  release();
  await Promise.race([
    Promise.all([downloading, cleanup]),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("cleanup deadlocked")), 500)),
  ]);
  expect(native.install).toHaveBeenCalledOnce();
  expect(events).toEqual(["cleanup"]);
});

it("records local chapter download proof only after successful installation and inspection", async () => {
  const target = { pluginId: "local", novelId: "local", novelPath: "local", chapterPath: "/chapter" };
  const row = { chapterId: 7004, novelId: 3, pluginId: "local", sourceNovelId: "local", novelPath: "local", chapterPath: "/chapter", novelName: "Book", chapterName: "One", chapterNumber: "1", position: 1, contentType: "html", page: "1", isLocal: true };
  vi.mocked(listContentSyncChapters).mockResolvedValue([row] as never);
  vi.mocked(inspectChapterPayloadInventory).mockResolvedValue({ fingerprint: "f".repeat(64) } as never);
  native.download.mockResolvedValue({ contentBytes: 10, mediaBytes: 0, mediaComplete: true });
  const entry = { id: "one", deleted: false, complete: true, manifest: { identity: target, chapter: { contentType: "html" } } } as never;
  await downloadServerChapterFromServer(entry, "http://server", { token: "registered", target });
  expect(clearServerChapterDownloadProof).toHaveBeenCalledWith(row.chapterId);
  expect(rememberServerChapterDownload).toHaveBeenCalledWith(row, "http://server", "f".repeat(64));
  expect(vi.mocked(clearServerChapterDownloadProof).mock.invocationCallOrder[0]).toBeLessThan(native.install.mock.invocationCallOrder[0]!);
  expect(vi.mocked(rememberServerChapterDownload).mock.invocationCallOrder[0]).toBeGreaterThan(native.install.mock.invocationCallOrder[0]!);
});

it("does not record local chapter download proof after installation fails", async () => {
  const target = { pluginId: "local", novelId: "local", novelPath: "local", chapterPath: "/chapter" };
  const row = { chapterId: 7005, novelId: 3, pluginId: "local", sourceNovelId: "local", novelPath: "local", chapterPath: "/chapter", novelName: "Book", chapterName: "One", position: 1, isLocal: true };
  vi.mocked(listContentSyncChapters).mockResolvedValue([row] as never);
  native.download.mockResolvedValue({ contentBytes: 10, mediaBytes: 0, mediaComplete: true });
  native.install.mockRejectedValue(new Error("install failed"));
  const entry = { id: "one", deleted: false, complete: true, manifest: { identity: target, chapter: { contentType: "html" } } } as never;
  await expect(downloadServerChapterFromServer(entry, "http://server", { token: "registered", target })).rejects.toThrow("install failed");
  expect(clearServerChapterDownloadProof).toHaveBeenCalledWith(row.chapterId);
  expect(rememberServerChapterDownload).not.toHaveBeenCalled();
});

it("installs a scanned chapter into the existing source chapter of the same work", async () => {
  const target = { pluginId: "source", novelId: "work", novelPath: "/work", chapterPath: "/chapter" };
  vi.mocked(listContentSyncChapters).mockResolvedValue([{ chapterId: 7, novelId: 3, pluginId: target.pluginId, sourceNovelId: target.novelId, novelPath: target.novelPath, chapterPath: target.chapterPath, novelName: "Book", chapterName: "One", position: 1, page: "1" }] as never);
  vi.mocked(native.download).mockResolvedValue({ contentBytes: 10, mediaBytes: 20, mediaComplete: true });
  const entry = { id: "scanned", deleted: false, complete: true, manifest: { identity: { pluginId: "source", novelId: "work", novelPath: "/work", chapterPath: "norea-folder:1" }, chapter: { contentType: "html" } } } as never;
  expect(await downloadServerChapterFromServer(entry, "http://origin", { token: "registered", target })).toEqual({ novelId: 3, chapterId: 7 });
  expect(importContentMetadata).not.toHaveBeenCalled();
  expect(appFetch).not.toHaveBeenCalled();
  expect(native.download).toHaveBeenCalledWith({ serverUrl: "http://origin", token: "registered", entry, storageDir: "contents/source/work/1", chapterId: 7 });
  expect(markContentInstalled).toHaveBeenCalledWith(7, "html", 10, 20, true);
});

it("checkpoints a large catalog instead of persisting its growing snapshot on every page", async () => {
  const original = vi.mocked(appFetch).getMockImplementation()!;
  vi.mocked(appFetch).mockImplementation((url, init) => {
    if (!String(url).includes("/catalog/changes?")) return original(url, init);
    const cursor = Number(new URL(String(url)).searchParams.get("after"));
    return Promise.resolve(Response.json({ items: Array.from({ length: 100 }, (_, index) => ({ identity: { pluginId: "source", novelId: "book", novelPath: "/book", chapterPath: `/chapter-${cursor + index}` }, deleted: false, sequence: cursor + index + 1 })), cursor: cursor + 100, hasMore: cursor < 900 }));
  });
  await syncContentServer(false);
  expect(writeContentCatalogCache).toHaveBeenCalledTimes(1);
  const saved = memory.get("norea-content-catalog:http://localhost:7788")!;
  expect(JSON.parse(saved)).toMatchObject({ cursor: 1000, tombstones: {} });
  expect(saved).not.toContain("entries");
  expect(saved.length).toBeLessThan(200);
  expect(useContentSyncStore.getState()).not.toHaveProperty("catalog");
  expect(useContentSyncStore.getState()).not.toHaveProperty("works");
});

it("keeps selected downloads usable while the background work catalog is still transferring", async () => {
  const changed = vi.fn();
  window.addEventListener("norea-content-state-changed", changed);
  let release!: () => void;
  vi.mocked(syncWorkMetadata).mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ deletedWorks: new Set(), changedOutsideCache: [] }); }));
  const background = syncContentServer(false);
  await vi.waitFor(() => expect(release).toEqual(expect.any(Function)));
  vi.mocked(listContentSyncChapters).mockResolvedValue([{ chapterId: 91, novelId: 90, pluginId: "source", sourceNovelId: "work", novelPath: "/work", chapterPath: "/chapter", novelName: "A work", chapterName: "Opening", position: 1, page: "1" }] as never);
  vi.mocked(native.download).mockResolvedValue({ contentBytes: 10, mediaBytes: 0, mediaComplete: true });
  const entry = { id: "one", deleted: false, complete: true, manifest: { identity: { pluginId: "source", novelId: "work", novelPath: "/work", chapterPath: "/chapter" }, chapter: { contentType: "html" } } } as never;
  try {
    await downloadServerChapter(entry);
    expect(markContentInstalled).toHaveBeenCalledWith(91, "html", 10, 0, true);
    expect(changed).not.toHaveBeenCalled();
    expect(useContentSyncStore.getState().status).toBe("syncing");
  } finally {
    release();
    await background;
  }
});

it("does not rewrite unchanged catalog snapshots on subsequent background polls", async () => {
  await syncContentServer();
  vi.mocked(writeContentCatalogCache).mockClear();
  await syncContentServer();
  expect(writeContentCatalogCache).not.toHaveBeenCalled();
});

it("runs a fresh metadata pass when another request arrives during chapter upload", async () => {
  vi.mocked(listContentSyncChapters).mockResolvedValue([{ chapterId: 1, novelId: 1, pluginId: "p", sourceNovelId: "n", position: 1, novelPath: "n", chapterPath: "c",
    novelName: "Novel", chapterName: "One", isDownloaded: true, mediaRepairNeeded: false }] as never);
  let release!: () => void;
  vi.mocked(uploadContentChapter).mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({} as never); }));
  const manual = syncContentServer();
  await vi.waitFor(() => expect(release).toEqual(expect.any(Function)));
  expect(syncWorkMetadata).toHaveBeenCalledOnce();
  const afterMetadataRefresh = syncContentServer();
  expect(afterMetadataRefresh).not.toBe(manual);
  try {
    expect(syncWorkMetadata).toHaveBeenCalledOnce();
  } finally {
    release();
    await Promise.all([manual, afterMetadataRefresh]);
  }
  expect(syncWorkMetadata).toHaveBeenCalledTimes(2);
  expect(uploadContentChapter).toHaveBeenCalledOnce();
});

it("coalesces waiting sync requests while preserving upload and rescan options", async () => {
  let release!: () => void;
  vi.mocked(syncWorkMetadata).mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ deletedWorks: new Set(), changedOutsideCache: [] }); }));
  const active = syncContentServer(false);
  await vi.waitFor(() => expect(release).toEqual(expect.any(Function)));
  const waiting = syncContentServer(false);
  expect(syncContentServer(true)).toBe(waiting);
  expect(syncContentServer(false, true)).toBe(waiting);
  expect(waiting).not.toBe(active);
  release();
  await Promise.all([active, waiting]);
  expect(vi.mocked(syncWorkMetadata).mock.calls.map(([, , options]) => ({ upload: options.upload, rescan: options.rescan }))).toEqual([
    { upload: false, rescan: false }, { upload: true, rescan: true },
  ]);
  expect(listContentSyncChapters).toHaveBeenCalledExactlyOnceWith(undefined, true);
});

it("runs a queued sync after the active pass fails", async () => {
  let reject!: (error: Error) => void;
  vi.mocked(syncWorkMetadata).mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
  const active = syncContentServer();
  await vi.waitFor(() => expect(reject).toEqual(expect.any(Function)));
  const waiting = syncContentServer();
  const results = Promise.allSettled([active, waiting]);
  reject(new Error("first pass failed"));
  expect(await results).toEqual([
    { status: "rejected", reason: new Error("first pass failed") }, { status: "fulfilled", value: undefined },
  ]);
  expect(syncWorkMetadata).toHaveBeenCalledTimes(2);
  expect(useContentSyncStore.getState().status).toBe("idle");
});

it("allows a work operation to finish while its background upload waits for the server", async () => {
  vi.mocked(listContentSyncChapters).mockResolvedValue([{ chapterId: 1, novelId: 1, pluginId: "p", sourceNovelId: "n", novelPath: "n", chapterPath: "c", novelName: "Novel", chapterName: "Chapter", contentType: "html", position: 1, page: "1", isDownloaded: true, mediaRepairNeeded: false }] as never);
  let release!: () => void;
  vi.mocked(uploadContentChapter).mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({} as never); }));
  const background = syncContentServer();
  await vi.waitFor(() => expect(release).toEqual(expect.any(Function)));
  let completed = false;
  const foreground = runWorkContentStorageOperation("p", "n", async () => { completed = true; });
  try {
    await vi.waitFor(() => expect(completed).toBe(true), { timeout: 100 });
    expect(useContentSyncStore.getState().status).toBe("syncing");
  } finally {
    release();
    await Promise.all([background, foreground]);
  }
});

it("keeps work metadata usable while a selected package download waits for the server", async () => {
  const target = { pluginId: "source", novelId: "work", novelPath: "/work", chapterPath: "/chapter" };
  vi.mocked(listContentSyncChapters).mockResolvedValue([{ chapterId: 7, novelId: 3, pluginId: target.pluginId, sourceNovelId: target.novelId, novelPath: target.novelPath, chapterPath: target.chapterPath, novelName: "Book", chapterName: "One", position: 1, page: "1" }] as never);
  let release!: () => void;
  vi.mocked(native.download).mockImplementationOnce(() => new Promise(resolve => {
    release = () => resolve({ contentBytes: 10, mediaBytes: 0, mediaComplete: true });
  }));
  const entry = { id: "one", deleted: false, complete: true, manifest: { identity: target, chapter: { contentType: "html" } } } as never;
  const downloading = downloadServerChapterFromServer(entry, "http://server", { token: "registered", target });
  await vi.waitFor(() => expect(release).toEqual(expect.any(Function)));
  let completed = false;
  const foreground = runWorkContentStorageOperation("source", "/work", async () => { completed = true; });
  try {
    await vi.waitFor(() => expect(completed).toBe(true), { timeout: 100 });
    expect(markContentInstalled).not.toHaveBeenCalled();
  } finally {
    release();
    await Promise.all([downloading, foreground]);
  }
});

it("uses the current chapter folder when metadata changes during the transfer", async () => {
  const target = { pluginId: "source", novelId: "work", novelPath: "/work", chapterPath: "/chapter" };
  const row = { chapterId: 7, novelId: 3, pluginId: target.pluginId, sourceNovelId: target.novelId, novelPath: target.novelPath, chapterPath: target.chapterPath, novelName: "Before", chapterName: "One", position: 1, page: "1" };
  vi.mocked(listContentSyncChapters).mockResolvedValueOnce([row] as never)
    .mockResolvedValue([{ ...row, novelName: "After" }] as never);
  native.download.mockResolvedValue({ contentBytes: 10, mediaBytes: 0, mediaComplete: true });
  const entry = { id: "one", deleted: false, complete: true, manifest: { identity: target, chapter: { contentType: "html" } } } as never;
  await downloadServerChapterFromServer(entry, "http://server", { token: "registered", target });
  expect(native.install).toHaveBeenCalledExactlyOnceWith("contents/source/work/1");
  expect(markContentInstalled).toHaveBeenCalledWith(7, "html", 10, 0, true);
});

it("does not publish a cancelled package after its transfer finishes", async () => {
  const target = { pluginId: "source", novelId: "work", novelPath: "/work", chapterPath: "/chapter" };
  const controller = new AbortController();
  const reason = new DOMException("Deleted", "AbortError");
  vi.mocked(listContentSyncChapters).mockResolvedValue([{ chapterId: 7, novelId: 3, pluginId: target.pluginId, sourceNovelId: target.novelId, novelPath: target.novelPath, chapterPath: target.chapterPath, novelName: "Book", chapterName: "One", position: 1, page: "1" }] as never);
  native.download.mockImplementationOnce(async () => {
    controller.abort(reason);
    return { contentBytes: 10, mediaBytes: 0, mediaComplete: true };
  });
  const entry = { id: "one", deleted: false, complete: true, manifest: { identity: target, chapter: { contentType: "html" } } } as never;
  await expect(downloadServerChapterFromServer(entry, "http://server", { token: "registered", target, signal: controller.signal })).rejects.toBe(reason);
  expect(native.install).not.toHaveBeenCalled();
  expect(markContentInstalled).not.toHaveBeenCalled();
});

it("removes a compact tombstone on restore and only scans downloaded content initially", async () => {
  const key = "norea-content-catalog:http://localhost:7788";
  memory.set(key, JSON.stringify({ cursor: 1, tombstones: { '["p","n","c"]': true }, uploaded: {}, downloads: {}, excluded: [], pendingUploads: [] }));
  vi.mocked(listContentSyncChapters).mockResolvedValue([{ chapterId: 1, novelId: 1, pluginId: "p", sourceNovelId: "n", novelPath: "n", chapterPath: "c", novelName: "Novel", chapterName: "Chapter", contentType: "html", position: 1, page: "1", isDownloaded: true, mediaRepairNeeded: false }] as never);
  const original = vi.mocked(appFetch).getMockImplementation()!;
  vi.mocked(appFetch).mockImplementation((url, init) => String(url).includes("/catalog/changes?")
    ? Promise.resolve(Response.json({ items: [{ identity: { pluginId: "p", novelId: "n", novelPath: "n", chapterPath: "c" }, deleted: false, sequence: 2 }], cursor: 2, hasMore: false })) : original(url, init));
  await syncContentServer();
  expect(listContentSyncChapters).toHaveBeenCalledWith(undefined, true);
  expect(uploadContentChapter).toHaveBeenCalledOnce();
  expect(JSON.parse(memory.get(key)!).tombstones).toEqual({});
});


it("serializes deletion between an ongoing sync and a sync requested during deletion", async () => {
  let releaseSync!: () => void;
  let releaseDeletion!: () => void;
  const order: string[] = [];
  vi.mocked(syncWorkMetadata).mockImplementationOnce(async () => {
    order.push("first-sync");
    await new Promise<void>(resolve => { releaseSync = resolve; });
    return { deletedWorks: new Set(), changedOutsideCache: [] };
  }).mockImplementationOnce(async () => { order.push("next-sync"); return { deletedWorks: new Set(), changedOutsideCache: [] }; });
  const first = syncContentServer();
  await vi.waitFor(() => expect(order).toEqual(["first-sync"]));
  const deletion = runContentSyncOperation(async () => {
    order.push("delete-start");
    await new Promise<void>(resolve => { releaseDeletion = resolve; });
    order.push("delete-end");
  });
  releaseSync();
  await first;
  await vi.waitFor(() => expect(order).toEqual(["first-sync", "delete-start"]));
  const next = syncContentServer();
  await Promise.resolve();
  expect(order).toEqual(["first-sync", "delete-start"]);
  releaseDeletion();
  await Promise.all([deletion, next]);
  expect(order).toEqual(["first-sync", "delete-start", "delete-end", "next-sync"]);
});


it("preserves explicit server-only deletions across queued sync, reloads, and rescans", async () => {
  const row = { chapterId: 1, pluginId: "p", sourceNovelId: "n", novelPath: "n", chapterPath: "norea-folder:1", chapterNumber: "1.0", position: 1, isDownloaded: true, mediaRepairNeeded: false };
  vi.mocked(listContentSyncChapters).mockResolvedValue([row] as never);
  await setServerChapterDeletionExclusion("http://localhost:7788", { pluginId: "p", novelId: "n", novelPath: "n", chapterPath: "/original/chapter" }, "1", true);
  await syncContentServer(true, true);
  await syncContentServer(true, true);
  expect(uploadContentChapter).not.toHaveBeenCalled();
  expect(native.stage).not.toHaveBeenCalled();
  await setServerChapterDeletionExclusion("http://localhost:7788", { pluginId: "p", novelId: "n", novelPath: "n", chapterPath: "/original/chapter" }, "1", false);
  await syncContentServer(true, true);
  expect(uploadContentChapter).toHaveBeenCalledOnce();
});

it("times out queued deletion and never runs the expired destructive callback later", async () => {
  vi.useFakeTimers();
  try {
    let release!: () => void;
    const first = runContentSyncOperation(() => new Promise<void>(resolve => { release = resolve; }));
    await vi.advanceTimersByTimeAsync(0);
    const remove = vi.fn(async () => undefined);
    const rejected = expect(runContentSyncOperation(remove)).rejects.toThrow("Timed out waiting");
    await vi.advanceTimersByTimeAsync(30_000);
    await rejected;
    release();
    await first;
    await runContentSyncOperation(async () => undefined);
    expect(remove).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it("stores a SHA-256 digest of each uploaded chapter fingerprint instead of the expanded fingerprint", async () => {
  vi.mocked(listContentSyncChapters).mockResolvedValue([{ chapterId: 1, novelId: 1, pluginId: "p", sourceNovelId: "n", novelPath: "n", chapterPath: "c",
    novelName: "Novel", summary: "A long summary", chapterName: "Chapter", contentType: "html", position: 1, page: "1", isDownloaded: true, mediaRepairNeeded: false }] as never);
  await syncContentServer();
  const saved = JSON.parse(memory.get("norea-content-catalog:http://localhost:7788")!);
  const expanded = JSON.stringify(["fingerprint-a", "Novel", undefined, "A long summary", "Chapter", undefined, 1, "1", "html"]);
  expect(saved.uploaded).toEqual({ '["p","n","c"]': createHash("sha256").update(expanded).digest("hex") });
});

it("compacts expanded fingerprints left by earlier catalogs before they are rewritten again", async () => {
  const key = "norea-content-catalog:http://localhost:7788";
  const summary = "A summary repeated in every chapter fingerprint. ".repeat(20);
  const uploaded: Record<string, string> = {};
  const downloads: Record<string, boolean> = {};
  for (let index = 0; index < 2000; index += 1) {
    const id = JSON.stringify(["p", "n", `c${index}`]);
    uploaded[id] = JSON.stringify([JSON.stringify([["index.html", 4096, 1], ["media/1.jpg", 90_000, 1]]), "Novel", null, summary, `Chapter ${index}`, String(index), index, "1", "html"]);
    downloads[id] = true;
  }
  const legacy = JSON.stringify({ cursor: 0, localCursor: 0, uploadConflictPolicy: "prefer-complete", includesIncompleteChapters: true,
    tombstones: {}, uploaded, downloads, excluded: [], pendingUploads: [] });
  memory.set(key, legacy);

  await syncContentServer();

  const compacted = memory.get(key)!;
  const saved = JSON.parse(compacted);
  expect(Object.keys(saved.uploaded)).toEqual(Object.keys(uploaded));
  expect(saved.uploaded['["p","n","c7"]']).toBe(createHash("sha256").update(uploaded['["p","n","c7"]']!).digest("hex"));
  expect(Object.values(saved.uploaded).every((value) => /^[0-9a-f]{64}$/.test(value as string))).toBe(true);
  expect(saved.downloads).toEqual(downloads);
  expect(compacted.length).toBeLessThan(legacy.length / 5);
  expect(uploadContentChapter).not.toHaveBeenCalled();
});

it("finalizes a migration only after its ordinary chapter upload has completed", async () => {
  vi.mocked(listContentSyncChapters).mockResolvedValue([{
    chapterId: 811, novelId: 91, pluginId: "p", sourceNovelId: "42", novelPath: "/book/42",
    chapterPath: "/chapter/1", novelName: "Target work", chapterName: "One",
    chapterNumber: "1", position: 1, page: "1", contentType: "html", isDownloaded: true, mediaRepairNeeded: false,
  }] as never);
  vi.mocked(finalizePendingNovelMigrations).mockImplementation(async () => {
    expect(uploadContentChapter).toHaveBeenCalledOnce();
    return true;
  });
  await syncContentServer(true, true);
  expect(finalizePendingNovelMigrations).toHaveBeenCalledOnce();
  expect(vi.mocked(uploadContentChapter).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(finalizePendingNovelMigrations).mock.invocationCallOrder[0]!);
});

it("does not finalize a migration when upload failed or only metadata was requested", async () => {
  vi.mocked(listContentSyncChapters).mockResolvedValue([{
    chapterId: 811, novelId: 91, pluginId: "p", sourceNovelId: "42", novelPath: "/book/42",
    chapterPath: "/chapter/1", novelName: "Target work", chapterName: "One",
    chapterNumber: "1", position: 1, page: "1", contentType: "html", isDownloaded: true, mediaRepairNeeded: false,
  }] as never);
  vi.mocked(uploadContentChapter).mockRejectedValue(new Error("Upload did not finish"));
  await expect(syncContentServer(true, true)).rejects.toThrow("Upload did not finish");
  expect(finalizePendingNovelMigrations).not.toHaveBeenCalled();
  await syncContentServer(false);
  expect(finalizePendingNovelMigrations).not.toHaveBeenCalled();
});

it("holds ordinary metadata and chapter uploads until number reconciliation succeeds", async () => {
  vi.mocked(reconcilePendingChapterNumbers).mockRejectedValueOnce(new Error("Number reconciliation pending"));
  await expect(syncContentServer()).rejects.toThrow("Number reconciliation pending");
  expect(syncWorkMetadata).not.toHaveBeenCalled();
  expect(uploadContentChapter).not.toHaveBeenCalled();
});

it("receives migrations before chapter reconciliation and any local metadata upload", async () => {
  await syncContentServer();
  expect(vi.mocked(syncIncomingNovelMigrations).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(reconcilePendingChapterNumbers).mock.invocationCallOrder[0]!);
  expect(vi.mocked(syncIncomingNovelMigrations).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(syncWorkMetadata).mock.invocationCallOrder[0]!);
});

it("surfaces a received conflict after synchronizing unrelated work", async () => {
  vi.mocked(syncIncomingNovelMigrations).mockResolvedValue({ applied: 0, pending: 1, error: "Unmapped local chapter" });
  vi.mocked(listContentSyncChapters).mockResolvedValue([{
    chapterId: 1, novelId: 1, pluginId: "other", sourceNovelId: "work", novelPath: "/work", chapterPath: "/chapter/1",
    chapterNumber: "1", position: 1, novelName: "Unrelated work", chapterName: "One", isDownloaded: true, mediaRepairNeeded: false,
  }] as never);
  await expect(syncContentServer(true, true)).rejects.toThrow("Unmapped local chapter");
  expect(uploadContentChapter).toHaveBeenCalledOnce();
  expect(useContentSyncStore.getState().status).toBe("error");
});

it("receives its own published migration immediately after server finalization", async () => {
  vi.mocked(finalizePendingNovelMigrations).mockResolvedValue(true);
  await syncContentServer();
  expect(syncIncomingNovelMigrations).toHaveBeenCalledTimes(2);
  expect(vi.mocked(syncIncomingNovelMigrations).mock.invocationCallOrder[1]).toBeGreaterThan(vi.mocked(finalizePendingNovelMigrations).mock.invocationCallOrder[0]!);
});

it("receives approved migrations without running ordinary manual content uploads", async () => {
  const controller = new AbortController();
  expect(await syncReceivedWorkMigrations(controller.signal)).toEqual({ applied: 0, pending: 0 });
  expect(syncIncomingNovelMigrations).toHaveBeenCalledWith("http://localhost:7788", expect.any(String), expect.any(Function), false, controller.signal);
  expect(syncWorkMetadata).not.toHaveBeenCalled();
  expect(reconcilePendingChapterNumbers).not.toHaveBeenCalled();
  expect(uploadContentChapter).not.toHaveBeenCalled();
  expect(finalizePendingNovelMigrations).not.toHaveBeenCalled();
});

it("does not begin migration-only reception after the caller was cancelled", async () => {
  const controller = new AbortController(); controller.abort();
  await expect(syncReceivedWorkMigrations(controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  expect(syncIncomingNovelMigrations).not.toHaveBeenCalled();
  expect(syncWorkMetadata).not.toHaveBeenCalled();
});

it("propagates a queued sync failure to coalesced callers even when an operation joins the queue", async () => {
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
  let calls = 0;
  vi.mocked(syncWorkMetadata).mockImplementation(async () => {
    calls++;
    if (calls === 1) {
      await firstGate;
      return { deletedWorks: new Set(), changedOutsideCache: [] };
    }
    throw new Error("Coalesced sync failed");
  });

  const first = syncContentServer();
  await vi.waitFor(() => expect(calls).toBe(1));
  const queuedSync = syncContentServer(true);
  const sideOperation = runContentSyncOperation(async () => "ok");
  const joinedSync = syncContentServer();

  releaseFirst();
  await first;
  await expect(sideOperation).resolves.toBe("ok");
  await expect(queuedSync).rejects.toThrow("Coalesced sync failed");
  await expect(joinedSync).rejects.toThrow("Coalesced sync failed");
});

it("does not recreate retired source work after server-side migration recovery and simulated app restart", async () => {
  const retiredSource = { pluginId: "newtoki-novel", novelId: "58656", novelPath: "/novel/58656" };
  const recoveredTarget = { pluginId: "bookkor-novel", novelId: "6951", novelPath: "/bookkor/6951" };
  await recordServerWorkDeletionExclusion("http://localhost:7788", retiredSource);

  // Simulate app restart by resetting in-memory store while keeping persisted cache in `memory`
  useContentSyncStore.setState({ ...useContentSyncStore.getInitialState(), serverUrl: "http://localhost:7788" });

  // Even if stale local rows or catalog changes arrive after recovery, retired source is never uploaded or recreated
  vi.mocked(listContentSyncChapters).mockResolvedValue([{
    chapterId: 501, novelId: 50, pluginId: retiredSource.pluginId, sourceNovelId: retiredSource.novelId,
    novelPath: retiredSource.novelPath, chapterPath: "/novel/58656/1", chapterNumber: "1", position: 1,
    novelName: "A-Rank Hunter", chapterName: "Chapter 1", contentType: "html", isDownloaded: true, mediaRepairNeeded: false,
  }] as never);

  const original = vi.mocked(appFetch).getMockImplementation()!;
  vi.mocked(appFetch).mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.includes("/catalog/changes?")) {
      const after = new URL(url).searchParams.get("after");
      const entryIdentity = { ...recoveredTarget, chapterPath: "/bookkor/6951-ep-5856724" };
      return Response.json({
        items: after === "0" ? [{
          sequence: 1, id: "recovered-ch-1", revision: "rev-1", deleted: false, complete: true,
          identity: entryIdentity,
          manifest: {
            version: 1,
            identity: entryIdentity,
            novel: { name: "A-Rank Hunter" },
            chapter: { name: "Episode 1 - [Prologue]", chapterNumber: "1", position: 0, contentType: "html" },
          },
        }] : [],
        cursor: 1,
        hasMore: false,
      });
    }
    return original(input, init);
  });

  await syncContentServer(true, true);

  expect(uploadContentChapter).not.toHaveBeenCalled();
  const savedCatalog = JSON.parse(memory.get("norea-content-catalog:http://localhost:7788")!);
  expect(savedCatalog.cursor).toBe(1);
  expect(savedCatalog.tombstones[JSON.stringify(["bookkor-novel", recoveredTarget.novelPath, "/bookkor/6951-ep-5856724"])]).toBeUndefined();
});

it("preserves a device body edited since the chapter difference comparison", async () => {
  const target = { pluginId: "source", novelId: "work", novelPath: "/work", chapterPath: "/chapter" };
  const row = { chapterId: 7091, novelId: 3, pluginId: "source", sourceNovelId: "work", novelPath: "/work", chapterPath: "/chapter",
    novelName: "Book", chapterName: "One", chapterNumber: "1", position: 1, page: "1", contentType: "html" };
  vi.mocked(listContentSyncChapters).mockResolvedValue([row] as never);
  vi.mocked(inspectChapterPayloadInventory).mockResolvedValue({ fingerprint: "edited" } as never);
  native.download.mockResolvedValue({ contentBytes: 10, mediaBytes: 0, mediaComplete: true });
  const entry = { id: "one", deleted: false, manifest: { identity: target, chapter: { contentType: "html" } } } as never;
  await expect(downloadServerChapterFromServer(entry, "http://server", {
    token: "registered", target, expectedLocalFingerprint: "compared",
  })).rejects.toThrow("Device chapter changed");
  expect(native.install).not.toHaveBeenCalled();
  expect(markContentInstalled).not.toHaveBeenCalled();
});

it("keeps missing chapter metadata during server install out of ChapterStorageError while still wrapping DB failures", async () => {
  const target = { pluginId: "source", novelId: "work", novelPath: "/work", chapterPath: "/chapter" };
  const row = { chapterId: 7092, novelId: 3, pluginId: "source", sourceNovelId: "work", novelPath: "/work", chapterPath: "/chapter",
    novelName: "Book", chapterName: "Two", chapterNumber: "2", position: 2, page: "1", contentType: "html" };
  vi.mocked(listContentSyncChapters)
    .mockResolvedValueOnce([row] as never)
    .mockResolvedValueOnce([] as never);
  native.download.mockResolvedValue({ contentBytes: 10, mediaBytes: 0, mediaComplete: true });
  const entry = { id: "two", deleted: false, manifest: { identity: target, chapter: { contentType: "html" } } } as never;
  const missingError = await downloadServerChapterFromServer(entry, "http://server", {
    token: "registered", target,
  }).catch((error: unknown) => error);
  expect(missingError).toBeInstanceOf(Error);
  expect((missingError as Error).message).toBe("Downloaded chapter metadata is missing.");
  expect((missingError as { code?: unknown }).code).toBeUndefined();

  const dbFailure = new Error("SQLITE_IOERR");
  vi.mocked(listContentSyncChapters)
    .mockResolvedValueOnce([row] as never)
    .mockResolvedValueOnce([row] as never);
  vi.mocked(markContentInstalled).mockRejectedValueOnce(dbFailure);
  await expect(downloadServerChapterFromServer(entry, "http://server", {
    token: "registered", target,
  })).rejects.toMatchObject({ code: "chapter-storage-failed", cause: dbFailure });
});

it("never uploads local works or chapters during server synchronization", async () => {
  vi.mocked(listContentSyncChapters).mockResolvedValue([{
    chapterId: 901, novelId: 90, pluginId: "local", sourceNovelId: "local-book",
    novelPath: "local:book", chapterPath: "local:book/1", chapterNumber: "1", position: 1,
    novelName: "Local Book", chapterName: "Local Ch 1", contentType: "html",
    isLocal: true, isDownloaded: true, mediaRepairNeeded: false,
  }] as never);
  await syncContentServer(true, true);
  expect(uploadContentChapter).not.toHaveBeenCalled();
});

it("defers auto-cleanup under replace-server only while local chapter changes remain un-uploaded", async () => {
  const serverUrl = "http://localhost:7788";
  const cacheKey = `norea-content-catalog:${serverUrl}`;
  const identity = { pluginId: "p", novelPath: "/book", chapterPath: "/ch/1" };

  // Non-replace-server policy never defers auto-cleanup.
  useContentSyncStore.setState({ uploadConflictPolicy: "prefer-complete" });
  expect(await hasPendingReplaceServerUpload(serverUrl, identity)).toBe(false);

  // Under replace-server, missing cache / cursor / policy mismatch all defer conservatively.
  useContentSyncStore.setState({ uploadConflictPolicy: "replace-server" });
  expect(await hasPendingReplaceServerUpload(serverUrl, identity)).toBe(true);

  memory.set(cacheKey, JSON.stringify({
    cursor: 1,
    tombstones: {},
    uploaded: {},
    pendingUploads: [],
    uploadConflictPolicy: "prefer-complete",
    localCursor: 2,
  }));
  expect(await hasPendingReplaceServerUpload(serverUrl, identity)).toBe(true);

  memory.set(cacheKey, JSON.stringify({
    cursor: 1,
    tombstones: {},
    uploaded: {},
    pendingUploads: [],
    uploadConflictPolicy: "replace-server",
  }));
  expect(await hasPendingReplaceServerUpload(serverUrl, identity)).toBe(true);

  // Pending upload for this chapter defers, while unrelated pending upload does not.
  memory.set(cacheKey, JSON.stringify({
    cursor: 1,
    tombstones: {},
    uploaded: {},
    pendingUploads: [JSON.stringify(["p", "/book", "/ch/1"])],
    uploadConflictPolicy: "replace-server",
    localCursor: 0,
  }));
  expect(await hasPendingReplaceServerUpload(serverUrl, identity)).toBe(true);
  expect(await hasPendingReplaceServerUpload(serverUrl, { ...identity, chapterPath: "/ch/2" })).toBe(false);

  // Unsynced content_sync_journal entry after localCursor defers only the changed chapter.
  memory.set(cacheKey, JSON.stringify({
    cursor: 1,
    tombstones: {},
    uploaded: {},
    pendingUploads: [],
    uploadConflictPolicy: "replace-server",
    localCursor: 0,
  }));
  changed(`content:${JSON.stringify(["p", "/book", "/ch/1"])}`, null);
  expect(await hasPendingReplaceServerUpload(serverUrl, identity)).toBe(true);
  expect(await hasPendingReplaceServerUpload(serverUrl, { ...identity, chapterPath: "/ch/2" })).toBe(false);

  // Once localCursor catches up to journal head, chapter is safe to clean up.
  memory.set(cacheKey, JSON.stringify({
    cursor: 1,
    tombstones: {},
    uploaded: {},
    pendingUploads: [],
    uploadConflictPolicy: "replace-server",
    localCursor: 1,
  }));
  expect(await hasPendingReplaceServerUpload(serverUrl, identity)).toBe(false);

  // Malformed stored catalog caches fail safe (defer cleanup) and are rejected by parseContentCatalogCache.
  memory.set(cacheKey, JSON.stringify({
    cursor: "bad",
    tombstones: {},
    uploaded: {},
    pendingUploads: [],
    uploadConflictPolicy: "replace-server",
    localCursor: 1,
  }));
  expect(await hasPendingReplaceServerUpload(serverUrl, identity)).toBe(true);
  expect(() => parseContentCatalogCache({ cursor: "bad", tombstones: {}, uploaded: {}, pendingUploads: [] })).toThrow("invalid");
  expect(() => parseContentCatalogCache({ cursor: 1, tombstones: { a: "yes" }, uploaded: {}, pendingUploads: [] })).toThrow("invalid");
  expect(() => parseContentCatalogCache({ cursor: 1, tombstones: {}, uploaded: {}, pendingUploads: [1] })).toThrow("invalid");
  expect(() => parseContentCatalogCache({ cursor: 1, tombstones: {}, uploaded: {}, pendingUploads: [], uploadConflictPolicy: "unknown" })).toThrow("invalid");
});

it("streams multi-page full rescans without bloating pendingUploads and advances localCursor only after the final page", async () => {
  const key = "norea-content-catalog:http://localhost:7788";
  const allRows = [1, 2, 3, 4, 5].map(id => ({
    chapterId: id, novelId: id <= 3 ? 1 : 2, pluginId: "p", sourceNovelId: id <= 3 ? "n1" : "n2",
    novelPath: id <= 3 ? "/n1" : "/n2", chapterPath: `/c/${id}`, chapterNumber: String(id),
    position: id, page: "1", novelName: `Novel ${id <= 3 ? 1 : 2}`, author: null, summary: null,
    isLocal: false, chapterName: `Chapter ${id}`, contentType: "html" as const,
    isDownloaded: true, mediaRepairNeeded: false, isDownloadQueued: false, contentBytes: 12, mediaBytes: 0,
  }));
  const pageRequests: unknown[] = [];
  vi.mocked(listContentSyncChaptersPage).mockImplementation(async (options = {}) => {
    pageRequests.push(options.after ?? null);
    const after = options.after ?? null;
    const remaining = after
      ? allRows.filter(
          row =>
            row.novelId > after.novelId ||
            (row.novelId === after.novelId &&
              (row.position > after.position ||
                (row.position === after.position && row.chapterId > after.chapterId))),
        )
      : allRows;
    const pageRows = remaining.slice(0, 2);
    const hasMore = remaining.length > 2;
    const last = pageRows.at(-1);
    return {
      rows: pageRows,
      nextCursor: hasMore && last ? { novelId: last.novelId, position: last.position, chapterId: last.chapterId } : null,
      hasMore,
      totalCount: after === null ? allRows.length : null,
    };
  });
  vi.mocked(contentJournalHead).mockResolvedValue(42);

  await syncContentServer(true, true);

  expect(pageRequests).toEqual([
    null,
    { novelId: 1, position: 2, chapterId: 2 },
    { novelId: 2, position: 4, chapterId: 4 },
  ]);
  expect(vi.mocked(uploadContentChapter).mock.calls.map(([input]) => input.chapterId)).toEqual([1, 2, 3, 4, 5]);
  expect(JSON.parse(memory.get(key)!)).toMatchObject({
    localCursor: 42,
    pendingUploads: [],
    localDiscoveryVersion: 1,
  });
});

it("does not advance localCursor when a multi-page initial scan stops with 401 mid-pagination", async () => {
  const key = "norea-content-catalog:http://localhost:7788";
  const allRows = [1, 2, 3, 4].map(id => ({
    chapterId: id, novelId: 1, pluginId: "p", sourceNovelId: "n1",
    novelPath: "/n1", chapterPath: `/c/${id}`, chapterNumber: String(id),
    position: id, page: "1", novelName: "Novel 1", author: null, summary: null,
    isLocal: false, chapterName: `Chapter ${id}`, contentType: "html" as const,
    isDownloaded: true, mediaRepairNeeded: false, isDownloadQueued: false, contentBytes: 12, mediaBytes: 0,
  }));
  vi.mocked(listContentSyncChaptersPage).mockImplementation(async (options = {}) => {
    const after = options.after ?? null;
    const start = after ? allRows.findIndex(r => r.chapterId === after.chapterId) + 1 : 0;
    const pageRows = allRows.slice(start, start + 2);
    const hasMore = start + 2 < allRows.length;
    const last = pageRows.at(-1);
    return {
      rows: pageRows,
      nextCursor: hasMore && last ? { novelId: last.novelId, position: last.position, chapterId: last.chapterId } : null,
      hasMore,
      totalCount: after === null ? allRows.length : null,
    };
  });
  vi.mocked(contentJournalHead).mockResolvedValue(99);
  vi.mocked(uploadContentChapter).mockImplementation(async input => {
    if (input.chapterId === 3) {
      throw new ContentServerError(401, "Expired");
    }
    return {} as never;
  });

  await expect(syncContentServer()).rejects.toMatchObject({ status: 401 });

  const saved = JSON.parse(memory.get(key)!);
  expect(saved.localCursor).toBeUndefined();
  expect(saved.pendingUploads).toEqual(['["p","/n1","/c/3"]']);
  expect(Object.keys(saved.uploaded)).toEqual(['["p","/n1","/c/1"]', '["p","/n1","/c/2"]']);
});
