import { beforeEach, expect, it, vi } from "vitest";
// Load the real reconciliation dependencies before starting timed sync operations.
import "./incoming-chapter-number-reconciliation";
import type { TestSqliteDatabase as Database } from "../../test/sql/types";
vi.mock("./migration-feed-state", () => ({ listIncomingMigrationSummaries: vi.fn(async () => []) }));
import type { NovelMetadataV1 } from "../work-metadata";

vi.mock("../work-metadata", async original => ({
  ...await original<typeof import("../work-metadata")>(),
  listStoredNovelMetadata: vi.fn(), readStoredNovelMetadata: vi.fn(), readStoredNovelCover: vi.fn(),
  installStoredNovelMetadata: vi.fn(),
}));
vi.mock("../../db/queries/content-sync", () => ({
  listNovelMigrations: vi.fn(async () => []),
  isNovelMigrationSourceHeld: vi.fn(async () => false),
  readWorkSyncCache: vi.fn(),
  writeWorkSyncCache: vi.fn(),
  readWorkDeletionExclusionsCache: vi.fn(),
  writeWorkDeletionExclusionsCache: vi.fn(),
}));
vi.mock("../../db/work-metadata", async original => ({ ...await original<typeof import("../../db/work-metadata")>(), readWorkMetadataSyncFile: vi.fn(), readWorkMetadataSyncFiles: vi.fn() }));
vi.mock("@tauri-apps/plugin-http", () => ({ fetch: vi.fn() }));
import { fetch as nativeFetch } from "@tauri-apps/plugin-http";
import { installStoredNovelMetadata, listStoredNovelMetadata, readStoredNovelMetadata, readStoredNovelCover } from "../work-metadata";
import {
  listNovelMigrations,
  readWorkDeletionExclusionsCache,
  readWorkSyncCache,
  writeWorkDeletionExclusionsCache,
  writeWorkSyncCache,
} from "../../db/queries/content-sync";
import { readWorkMetadataSyncFile, readWorkMetadataSyncFiles, storedNovelMetadataFingerprint } from "../../db/work-metadata";
import { readServerWorkDeletionExclusions } from "./deletion-exclusions";
import { syncWorkMetadata, contentWorkId, canPullWorkMetadata, recordInstalledWorkMetadata, recordDeletedWorkMetadata, runWorkMetadataSyncOperation, workMetadataFingerprint, parseWorkSyncCache } from "./works";
import { releaseMigratedTargetMetadataInTestDb } from "../../test/mock-content-sync-ipc";

const metadata = (name = "Book"): NovelMetadataV1 => ({
  schemaVersion: 1, identity: { pluginId: "example", novelId: "book", novelPath: "/book" },
  novel: { name, author: "Author", artist: null, summary: "Summary", status: "Ongoing", rating: 4.5, genres: "Fantasy", isLocal: false },
  cover: { fileName: "cover.png", contentType: "image/png" },
  chapters: {},
});
const memory = new Map<string, string>();
const localCovers = new Map<string, Uint8Array | null>();
const revisions = new Map<string, number>();
let local: { directory: string; metadata: NovelMetadataV1; uploadEligible?: boolean }[];
let remote: NovelMetadataV1 | undefined;
let remoteCover: Uint8Array | undefined;
let sequence: number;
let puts: number;
beforeEach(() => {
  vi.clearAllMocks(); vi.mocked(listNovelMigrations).mockResolvedValue([]); memory.clear(); localCovers.clear(); revisions.clear(); local = []; remote = undefined; remoteCover = undefined; sequence = 0; puts = 0;
  vi.stubGlobal("window", new EventTarget());
  vi.mocked(readWorkSyncCache).mockImplementation(async server => {
    const raw = memory.get(`norea-content-works:${server}`);
    return raw ? JSON.parse(raw) : null;
  });
  vi.mocked(writeWorkSyncCache).mockImplementation(async (server, value) => {
    memory.set(`norea-content-works:${server}`, JSON.stringify(value));
  });
  vi.mocked(readWorkDeletionExclusionsCache).mockImplementation(async server => {
    const raw = memory.get(`norea-content-work-deletions:${server}`);
    return raw ? JSON.parse(raw) : null;
  });
  vi.mocked(writeWorkDeletionExclusionsCache).mockImplementation(async (server, value) => {
    memory.set(`norea-content-work-deletions:${server}`, JSON.stringify(value));
  });
  vi.mocked(listStoredNovelMetadata).mockImplementation(async () => structuredClone(local));
  vi.mocked(readWorkMetadataSyncFiles).mockImplementation(async rescan => {
    if (rescan) {
      await listStoredNovelMetadata();
      for (const entry of local) revisions.set(entry.directory, (revisions.get(entry.directory) ?? 1) + 1);
    }
    return Promise.all(local.map(async entry => ({ pluginId: entry.metadata.identity.pluginId, path: entry.metadata.identity.novelPath,
      directory: entry.directory, fingerprint: await storedNovelMetadataFingerprint(entry.metadata), revision: revisions.get(entry.directory) ?? 1,
      ...(entry.uploadEligible !== undefined ? { uploadEligible: entry.uploadEligible } : {}) })));
  });
  vi.mocked(readWorkMetadataSyncFile).mockImplementation(async identity => {
    const entry = local.find(entry => entry.metadata.identity.pluginId === identity.pluginId && entry.metadata.identity.novelPath === identity.novelPath);
    return entry ? { pluginId: identity.pluginId, path: identity.novelPath, directory: entry.directory,
      fingerprint: await storedNovelMetadataFingerprint(entry.metadata), revision: revisions.get(entry.directory) ?? 1,
      ...(entry.uploadEligible !== undefined ? { uploadEligible: entry.uploadEligible } : {}) } : null;
  });
  vi.mocked(readStoredNovelMetadata).mockImplementation(async directory => structuredClone(local.find(entry => entry.directory === directory) ?? null));
  vi.mocked(readStoredNovelCover).mockImplementation(async directory => localCovers.has(directory) ? localCovers.get(directory)! : new Uint8Array([1, 2, 3]));
  vi.mocked(installStoredNovelMetadata).mockImplementation(async (value, cover, beforeInstall, options) => {
    const lookupPath = options?.migrateFromPath ?? value.identity.novelPath;
    const current = local.find(entry => entry.metadata.identity.pluginId === value.identity.pluginId && entry.metadata.identity.novelPath === lookupPath);
    if (await beforeInstall?.(current ?? null) === false) return null;
    const installed = { directory: current?.directory ?? `contents/${value.identity.pluginId}/${value.identity.novelId}`, metadata: structuredClone(value) };
    const coverBytes = cover ?? (current ? await readStoredNovelCover(current.directory, current.metadata) : null);
    if (!cover) installed.metadata.cover = current?.metadata.cover ?? null;
    revisions.set(installed.directory, (revisions.get(installed.directory) ?? (current ? 1 : 0)) + 1);
    local = [...local.filter(entry => entry !== current), installed];
    localCovers.set(installed.directory, coverBytes);
    return { ...installed, syncFile: (await readWorkMetadataSyncFile(value.identity))!, coverBytes };
  });
  vi.mocked(nativeFetch).mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/capabilities")) return Response.json({});
    if (url.pathname.endsWith("/cover")) {
      if (init?.method === "PUT") { remoteCover = new Uint8Array(await new Response(init.body).arrayBuffer()); sequence++; return Response.json({}); }
      return remoteCover ? new Response(Uint8Array.from(remoteCover).buffer) : new Response(null, { status: 404 });
    }
    if (init?.method === "PUT") { remote = JSON.parse(String(init.body)); sequence++; puts++; return Response.json({ id: await contentWorkId(remote!.identity), sequence, metadata: remote, hasCover: !!remoteCover }); }
    if (url.pathname.endsWith("/works")) return Response.json({ items: remote && Number(url.searchParams.get("after")) < sequence ? [{ id: await contentWorkId(remote.identity), sequence, metadata: remote, hasCover: !!remoteCover }] : [], cursor: sequence, hasMore: false });
    throw new Error(`Unexpected request: ${url.pathname}`);
  });
});

it.each(["metadata", "cover"])("keeps a work deleted during its %s upload excluded while synchronizing another work", async phase => {
  const removed = metadata();
  const kept = { ...metadata("Other work"), identity: { pluginId: "example", novelId: "other", novelPath: "/other" } };
  local = [{ directory: "contents/example/book", metadata: removed }, { directory: "contents/example/other", metadata: kept }];
  const id = await contentWorkId(removed.identity);
  const original = vi.mocked(nativeFetch).getMockImplementation()!;
  let deleted = false;
  vi.mocked(nativeFetch).mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const result = await original(input, init);
    if (!deleted && init?.method === "PUT" && url.pathname === `/api/v1/works/${id}${phase === "cover" ? "/cover" : ""}`) {
      deleted = true;
      await recordDeletedWorkMetadata("http://server", { id, sequence: ++sequence, metadata: removed, hasCover: false, deleted: true });
      remote = undefined; remoteCover = undefined;
      if (phase === "cover") return new Response(null, { status: 410 });
    }
    return result;
  });

  await syncWorkMetadata("http://server", "device", { upload: true, rescan: true });
  expect(remote?.novel.name).toBe("Other work");
  expect(local.map(work => work.metadata.novel.name)).toEqual(["Book", "Other work"]);
  expect(JSON.parse(memory.get("norea-content-works:http://server")!).deleted[id]).toBe(true);
  if (phase === "metadata") expect(vi.mocked(nativeFetch).mock.calls.filter(([url, init]) => String(url).endsWith(`/works/${id}/cover`) && init?.method === "PUT")).toHaveLength(0);
  const before = puts;
  await syncWorkMetadata("http://server", "device", { upload: true, rescan: true });
  expect(puts - before).toBe(1);
});

it("uploads metadata and cover without any downloaded chapter and skips unchanged uploads", async () => {
  const chapters = { "1": "Opening", "2": "Not downloaded", "1000": "Latest chapter" };
  local = [{ directory: "contents/example/book", metadata: { ...metadata(), chapters } }];
  await syncWorkMetadata("http://server", "device", { upload: true });
  expect(remote?.chapters).toEqual(chapters);
  expect(remote).not.toHaveProperty("updatedAt");
  expect(remote?.novel.rating).toBe(4.5);
  expect(remoteCover).toEqual(new Uint8Array([1, 2, 3]));
  expect(remote?.novel.author).toBe("Author");
  const changed = vi.fn();
  window.addEventListener("norea-content-state-changed", changed);
  await syncWorkMetadata("http://server", "device", { upload: true });
  expect(puts).toBe(1);
  expect(installStoredNovelMetadata).not.toHaveBeenCalled();
  expect(changed).not.toHaveBeenCalled();
  local = []; memory.clear(); revisions.clear(); localCovers.clear();
  await syncWorkMetadata("http://server", "device", { upload: false });
  expect(local).toEqual([]);
});

it("does not upload an old file over the last indexed metadata and names it instead of failing the sync", async () => {
  local = [{ directory: "contents/example/book", metadata: metadata("Latest title") }];
  const files = await readWorkMetadataSyncFiles();
  vi.mocked(readWorkMetadataSyncFiles).mockResolvedValue(files);
  vi.mocked(readWorkMetadataSyncFile).mockResolvedValue(files[0]!);
  local[0]!.metadata = metadata("Older title");
  const result = await syncWorkMetadata("http://server", "device", { upload: true });
  expect(result.changedOutsideCache).toEqual(["Older title"]);
  expect(remote).toBeUndefined();
});

it("retains populated local fields during a sparse server catalog update", async () => {
  const saved = metadata();
  saved.novel.artist = "Saved artist";
  saved.chapters = { "1": "Opening" };
  local = [{ directory: "contents/example/book", metadata: saved }];
  await syncWorkMetadata("http://server", "device", { upload: true });
  remote = {
    ...metadata("New title"),
    novel: { ...metadata("New title").novel, author: "", artist: " \t ", summary: null, status: "", genres: null, rating: null },
    chapters: { "2": "Second" },
  };
  sequence++;
  await syncWorkMetadata("http://server", "device", { upload: false });
  expect(local[0].metadata).toEqual({
    ...saved,
    novel: { ...saved.novel, name: "New title" },
    chapters: { "1": "Opening", "2": "Second" },
  });
  expect(saved.novel.name).toBe("Book");
  expect(remote.novel.summary).toBeNull();

  remote = { ...remote, novel: { ...remote.novel, summary: "Updated summary", rating: 0 } };
  sequence++;
  await syncWorkMetadata("http://server", "device", { upload: false });
  expect(local[0].metadata.novel).toEqual({ ...saved.novel, name: "New title", summary: "Updated summary", rating: 0 });
});

it("keeps local metadata after server work deletion and restores only on explicit rescan", async () => {
  local = [{ directory: "contents/example/book", metadata: metadata() }];
  const original = vi.mocked(nativeFetch).getMockImplementation()!;
  const id = await contentWorkId(metadata().identity);
  vi.mocked(nativeFetch).mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/works")) return Response.json({ items: Number(url.searchParams.get("after")) < 1 ? [{ id, sequence: 1, deleted: true, metadata: metadata(), hasCover: false }] : [], cursor: 1, hasMore: false });
    return original(input, init);
  });
  await syncWorkMetadata("http://server", "device", { upload: true });
  expect(puts).toBe(0);
  expect(installStoredNovelMetadata).not.toHaveBeenCalled();
  expect(local).toHaveLength(1);
  await syncWorkMetadata("http://server", "device", { upload: true, rescan: true });
  expect(puts).toBe(1);
  expect(nativeFetch).toHaveBeenCalledWith(`http://server/api/v1/works/${id}?restore=true`, expect.objectContaining({ method: "PUT" }));
});

it("records an app-initiated work deletion without advancing past unseen changes or touching local files", async () => {
  local = [{ directory: "contents/example/book", metadata: metadata() }];
  await syncWorkMetadata("http://server", "device", { upload: true });
  const originalLocal = structuredClone(local);
  const id = await contentWorkId(metadata().identity);
  const key = "norea-content-works:http://server";
  const cursor = JSON.parse(memory.get(key)!).cursor;
  await recordDeletedWorkMetadata("http://server", { id, sequence: sequence + 10, metadata: metadata(), hasCover: false, deleted: true });
  const saved = JSON.parse(memory.get(key)!);
  expect(saved.cursor).toBe(cursor);
  expect(await canPullWorkMetadata("http://server", (await readWorkMetadataSyncFiles())[0], await workMetadataFingerprint(metadata(), new Uint8Array([1, 2, 3])))).toBe(false);
  remote = undefined;
  expect((await syncWorkMetadata("http://server", "device", { upload: true })).deletedWorks).toEqual(new Set([id]));
  expect(puts).toBe(1);
  expect(local).toEqual(originalLocal);
  expect(installStoredNovelMetadata).not.toHaveBeenCalled();
});

it("keeps explicitly deleted work excluded after reloading sync caches and rescanning retained files", async () => {
  local = [{ directory: "contents/example/book", metadata: metadata() }];
  const id = await contentWorkId(metadata().identity);
  await recordDeletedWorkMetadata("http://server/", { id, sequence: 1, metadata: metadata(), hasCover: false, deleted: true });
  memory.delete("norea-content-works:http://server/");
  memory.delete("norea-content-works:http://server");

  expect((await syncWorkMetadata("http://server", "device", { upload: true, rescan: true })).deletedWorks).toEqual(new Set([id]));
  expect((await syncWorkMetadata("http://server", "device", { upload: true, rescan: true })).deletedWorks).toEqual(new Set([id]));
  expect(puts).toBe(0);
  expect(remote).toBeUndefined();
  expect(local).toHaveLength(1);

  await syncWorkMetadata("http://other-server", "device", { upload: true, rescan: true });
  expect(puts).toBe(1);
});

it("excludes an explicitly deleted work by plugin-owned ID across source-path aliases while the server entry is not newer", async () => {
  const original = metadata();
  const aliased = { ...metadata("Local alias"), identity: { ...original.identity, novelPath: "/changed-route" } };
  local = [{ directory: "contents/example/book", metadata: aliased }];
  const id = await contentWorkId(original.identity);
  const aliasId = await contentWorkId(aliased.identity);
  await recordDeletedWorkMetadata("http://server", { id, sequence: 1, metadata: original, hasCover: false, deleted: true });
  remote = original;
  sequence = 1;

  const { deletedWorks: excluded } = await syncWorkMetadata("http://server", "device", { upload: true, rescan: true });

  expect(excluded).toEqual(new Set([id, aliasId]));
  expect(puts).toBe(0);
  expect(installStoredNovelMetadata).not.toHaveBeenCalled();
  expect(local).toEqual([{ directory: "contents/example/book", metadata: aliased }]);
});

it("lifts an explicit deletion exclusion when a newer server restoration arrives without reinstalling removed works", async () => {
  const id = await contentWorkId(metadata().identity);
  await recordDeletedWorkMetadata("http://server", { id, sequence: 1, metadata: metadata(), hasCover: false, deleted: true });
  remote = metadata();
  sequence = 2;

  expect((await syncWorkMetadata("http://server", "device", { upload: false, rescan: true })).deletedWorks).toEqual(new Set());
  expect(await readServerWorkDeletionExclusions("http://server")).toEqual(new Set());
  expect(installStoredNovelMetadata).not.toHaveBeenCalled();
  expect(local).toEqual([]);
});

it("lifts a legacy explicit deletion exclusion when the server restores the work and resumes syncing local files", async () => {
  local = [{ directory: "contents/example/book", metadata: metadata() }];
  const id = await contentWorkId(metadata().identity);
  memory.set("norea-content-work-deletions:http://server", JSON.stringify(["contents/example/book"]));
  remote = metadata("Restored on server");
  sequence = 5;

  const result = await syncWorkMetadata("http://server", "device", { upload: true });

  expect(result.deletedWorks).toEqual(new Set());
  expect(await readServerWorkDeletionExclusions("http://server")).toEqual(new Set());
  expect(JSON.parse(memory.get("norea-content-works:http://server")!).fingerprints[id]).toEqual(expect.any(String));
  expect(puts).toBe(1);
});

it("keeps a migration hold excluded even when a newer non-deleted server revision arrives", async () => {
  local = [{ directory: "contents/example/book", metadata: metadata() }];
  const id = await contentWorkId(metadata().identity);
  await recordDeletedWorkMetadata("http://server", { id, sequence: 1, metadata: metadata(), hasCover: false, deleted: true });
  vi.mocked(listNovelMigrations).mockResolvedValue([{ source: metadata().identity, status: "pending" }] as never);
  remote = metadata("Restored on server");
  sequence = 2;

  const result = await syncWorkMetadata("http://server", "device", { upload: true, rescan: true });

  expect(result.deletedWorks).toEqual(new Set([id]));
  expect(await readServerWorkDeletionExclusions("http://server")).toEqual(new Set(["contents/example/book"]));
  expect(puts).toBe(0);
});

it("records an explicit exclusion without rewriting the active synchronization checkpoint", async () => {
  local = [{ directory: "contents/example/book", metadata: metadata() }];
  const id = await contentWorkId(metadata().identity);
  const save = vi.mocked(writeWorkSyncCache).getMockImplementation()!;
  let failed = false;
  vi.mocked(writeWorkSyncCache).mockImplementation(async (server, value) => {
    if (!failed && server === "http://server") { failed = true; throw new Error("Cache write failed"); }
    return save(server, value);
  });
  await recordDeletedWorkMetadata("http://server", { id, sequence: 1, metadata: metadata(), hasCover: false, deleted: true });
  expect(failed).toBe(false);
  vi.mocked(writeWorkSyncCache).mockImplementation(save);

  expect((await syncWorkMetadata("http://server", "device", { upload: true, rescan: true })).deletedWorks).toEqual(new Set([id]));
  expect(puts).toBe(0);
});

it("rejects invalid work deletion responses without changing the sync cache", async () => {
  const id = await contentWorkId(metadata().identity);
  await expect(recordDeletedWorkMetadata("http://server", { id, sequence: 1, metadata: metadata(), hasCover: false, deleted: false })).rejects.toThrow("deletion");
  await expect(recordDeletedWorkMetadata("http://server", { id: "other-work", sequence: 1, metadata: metadata(), hasCover: false, deleted: true })).rejects.toThrow("deletion");
  expect(writeWorkSyncCache).not.toHaveBeenCalled();
  expect(writeWorkDeletionExclusionsCache).not.toHaveBeenCalled();
});

it("rejects malformed stored work sync caches", () => {
  expect(() => parseWorkSyncCache({ cursor: "bad", fingerprints: {}, fileVersions: {}, deleted: {} })).toThrow("invalid");
  expect(() => parseWorkSyncCache({ cursor: 1, fingerprints: { a: 1 }, fileVersions: {}, deleted: {} })).toThrow("invalid");
  expect(() => parseWorkSyncCache({ cursor: 1, fingerprints: {}, fileVersions: {}, deleted: { a: "yes" } })).toThrow("invalid");
});

it("tracks a remote work without requesting its advertised cover", async () => {
  const id = await contentWorkId(metadata().identity);
  vi.mocked(nativeFetch).mockImplementation(async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/works")) return Response.json({ items: [{ id, sequence: 1, metadata: metadata(), hasCover: true }], cursor: 1, hasMore: false });
    return new Response(null, { status: 404 });
  });
  const { deletedWorks } = await syncWorkMetadata("http://server", "device", { upload: true });
  expect(deletedWorks.has(id)).toBe(false);
  expect(nativeFetch).toHaveBeenCalledOnce();
  expect(installStoredNovelMetadata).not.toHaveBeenCalled();
  expect(JSON.parse([...memory.values()][0])).toMatchObject({ cursor: 1, deleted: {} });
});

it("does not grant restore permission to active works during a rescan", async () => {
  local = [{ directory: "contents/example/book", metadata: metadata() }];
  await syncWorkMetadata("http://server", "device", { upload: true, rescan: true });
  const writes = vi.mocked(nativeFetch).mock.calls.filter(([, init]) => init?.method === "PUT");
  expect(writes.length).toBeGreaterThan(0);
  expect(writes.every(([url]) => !String(url).includes("restore=true"))).toBe(true);
});

it("does not traverse work files or read covers during an unchanged sync", async () => {
  local = [{ directory: "contents/example/book", metadata: metadata() }];
  await syncWorkMetadata("http://server", "device", { upload: true });
  await syncWorkMetadata("http://server", "device", { upload: true });
  vi.mocked(listStoredNovelMetadata).mockClear();
  vi.mocked(readStoredNovelMetadata).mockClear();
  vi.mocked(readStoredNovelCover).mockClear();
  await syncWorkMetadata("http://server", "device", { upload: true });
  expect(listStoredNovelMetadata).not.toHaveBeenCalled();
  expect(readStoredNovelMetadata).not.toHaveBeenCalled();
  expect(readStoredNovelCover).not.toHaveBeenCalled();
  expect(puts).toBe(1);
});

it("does not enumerate an empty local store during a normal sync", async () => {
  await syncWorkMetadata("http://server", "device", { upload: true });
  expect(listStoredNovelMetadata).not.toHaveBeenCalled();
  expect(readStoredNovelMetadata).not.toHaveBeenCalled();
  expect(readStoredNovelCover).not.toHaveBeenCalled();
});

it("reads only the changed work on an incremental upload", async () => {
  const other = metadata("Other"); other.identity.novelPath = "/other"; other.identity.novelId = "other";
  local = [{ directory: "contents/example/book", metadata: metadata() }, { directory: "contents/example/other", metadata: other }];
  await syncWorkMetadata("http://server", "device", { upload: true });
  await syncWorkMetadata("http://server", "device", { upload: true });
  local[0].metadata.novel.name = "Changed locally";
  vi.mocked(listStoredNovelMetadata).mockClear();
  vi.mocked(readStoredNovelMetadata).mockClear();
  vi.mocked(readStoredNovelCover).mockClear();
  await syncWorkMetadata("http://server", "device", { upload: true });
  expect(listStoredNovelMetadata).not.toHaveBeenCalled();
  expect(readStoredNovelMetadata).toHaveBeenCalledExactlyOnceWith("contents/example/book");
  expect(readStoredNovelCover).toHaveBeenCalledExactlyOnceWith("contents/example/book", local[0].metadata);
  expect(remote?.novel.name).toBe("Changed locally");
});

it("retries a cover upload after metadata publication succeeds but cover publication fails", async () => {
  local = [{ directory: "contents/example/book", metadata: metadata() }];
  const request = vi.mocked(nativeFetch).getMockImplementation()!;
  let fail = true;
  vi.mocked(nativeFetch).mockImplementation((input, init) => {
    if (fail && String(input).endsWith("/cover") && init?.method === "PUT") return Promise.resolve(new Response(null, { status: 503 }));
    return request(input, init);
  });
  await expect(syncWorkMetadata("http://server", "device", { upload: true })).rejects.toThrow("503");
  fail = false;
  await syncWorkMetadata("http://server", "device", { upload: true });
  expect(remoteCover).toEqual(new Uint8Array([1, 2, 3]));
  expect(puts).toBe(2);
});

it("uploads changed cover bytes with an unchanged metadata document", async () => {
  const directory = "contents/example/book";
  local = [{ directory, metadata: metadata() }];
  await syncWorkMetadata("http://server", "device", { upload: true });
  await syncWorkMetadata("http://server", "device", { upload: true });
  localCovers.set(directory, new Uint8Array([7, 8]));
  revisions.set(directory, 2);
  await syncWorkMetadata("http://server", "device", { upload: true });
  expect(remoteCover).toEqual(new Uint8Array([7, 8]));
});

it("uploads a successful source refresh even when its metadata and cover are unchanged", async () => {
  const directory = "contents/example/book";
  local = [{ directory, metadata: metadata() }];
  await syncWorkMetadata("http://server", "device", { upload: true });
  revisions.set(directory, 2);
  const fingerprint = await workMetadataFingerprint(local[0].metadata, new Uint8Array([1, 2, 3]));
  expect(await canPullWorkMetadata("http://server", await readWorkMetadataSyncFile(local[0].metadata.identity), fingerprint)).toBe(false);
  await syncWorkMetadata("http://server", "device", { upload: true });
  expect(puts).toBe(2);
  expect(await canPullWorkMetadata("http://server", await readWorkMetadataSyncFile(local[0].metadata.identity), fingerprint)).toBe(true);
  await syncWorkMetadata("http://server", "device", { upload: true });
  expect(puts).toBe(2);
});

it.each(["metadata", "cover"])("keeps an unchanged refresh pending after its %s upload fails", async failedPart => {
  const directory = "contents/example/book";
  local = [{ directory, metadata: metadata() }];
  await syncWorkMetadata("http://server", "device", { upload: true });
  revisions.set(directory, 2);
  const request = vi.mocked(nativeFetch).getMockImplementation()!;
  vi.mocked(nativeFetch).mockImplementation((input, init) => {
    if (init?.method === "PUT" && String(input).endsWith("/cover") === (failedPart === "cover")) return Promise.resolve(new Response(null, { status: 503 }));
    return request(input, init);
  });
  await expect(syncWorkMetadata("http://server", "device", { upload: true })).rejects.toThrow("503");
  const fingerprint = await workMetadataFingerprint(local[0].metadata, new Uint8Array([1, 2, 3]));
  expect(await canPullWorkMetadata("http://server", await readWorkMetadataSyncFile(local[0].metadata.identity), fingerprint)).toBe(false);
  vi.mocked(nativeFetch).mockImplementation(request);
  await syncWorkMetadata("http://server", "device", { upload: true });
  expect(await canPullWorkMetadata("http://server", await readWorkMetadataSyncFile(local[0].metadata.identity), fingerprint)).toBe(true);
  expect(puts).toBe(failedPart === "cover" ? 3 : 2);
});

it("requires another upload for a refresh completed during an unchanged metadata upload", async () => {
  const directory = "contents/example/book";
  local = [{ directory, metadata: metadata() }];
  await syncWorkMetadata("http://server", "device", { upload: true });
  revisions.set(directory, 2);
  const request = vi.mocked(nativeFetch).getMockImplementation()!;
  let refresh = true;
  vi.mocked(nativeFetch).mockImplementation((input, init) => {
    if (refresh && String(input).endsWith("/cover") && init?.method === "PUT") {
      refresh = false;
      revisions.set(directory, 3);
    }
    return request(input, init);
  });
  await syncWorkMetadata("http://server", "device", { upload: true });
  const fingerprint = await workMetadataFingerprint(local[0].metadata, new Uint8Array([1, 2, 3]));
  expect(await canPullWorkMetadata("http://server", await readWorkMetadataSyncFile(local[0].metadata.identity), fingerprint)).toBe(false);
  await syncWorkMetadata("http://server", "device", { upload: true });
  expect(puts).toBe(3);
  expect(await canPullWorkMetadata("http://server", await readWorkMetadataSyncFile(local[0].metadata.identity), fingerprint)).toBe(true);
});

it("retains a local change made while an upload is in flight for the next sync", async () => {
  local = [{ directory: "contents/example/book", metadata: metadata() }];
  const request = vi.mocked(nativeFetch).getMockImplementation()!;
  let edit = true;
  vi.mocked(nativeFetch).mockImplementation(async (input, init) => {
    if (edit && String(input).endsWith("/cover") && init?.method === "PUT") {
      edit = false;
      local[0].metadata.novel.name = "Edited during upload";
      localCovers.set(local[0].directory, new Uint8Array([9]));
      revisions.set(local[0].directory, 2);
    }
    return request(input, init);
  });
  await syncWorkMetadata("http://server", "device", { upload: true });
  await syncWorkMetadata("http://server", "device", { upload: true });
  expect(remote?.novel.name).toBe("Edited during upload");
  expect(remoteCover).toEqual(new Uint8Array([9]));
  expect(puts).toBe(2);
});

it("reads authoritative files and covers on an explicit rescan", async () => {
  local = [{ directory: "contents/example/book", metadata: metadata() }];
  await syncWorkMetadata("http://server", "device", { upload: true });
  await syncWorkMetadata("http://server", "device", { upload: true });
  localCovers.set(local[0].directory, new Uint8Array([9]));
  vi.mocked(listStoredNovelMetadata).mockClear();
  await syncWorkMetadata("http://server", "device", { upload: true, rescan: true });
  expect(listStoredNovelMetadata).toHaveBeenCalledOnce();
  expect(remoteCover).toEqual(new Uint8Array([9]));
});

it("does not read local files or upload a server-only work in the next unchanged sync", async () => {
  remote = metadata(); remoteCover = new Uint8Array([4, 5, 6]); sequence = 2;
  await syncWorkMetadata("http://server", "device", { upload: false });
  vi.mocked(readStoredNovelMetadata).mockClear();
  vi.mocked(readStoredNovelCover).mockClear();
  await syncWorkMetadata("http://server", "device", { upload: true });
  expect(listStoredNovelMetadata).not.toHaveBeenCalled();
  expect(readStoredNovelMetadata).not.toHaveBeenCalled();
  expect(readStoredNovelCover).not.toHaveBeenCalled();
  expect(puts).toBe(0);
});

it("keeps a removed work absent even when its old sync journal remains", async () => {
  remote = metadata(); remoteCover = new Uint8Array([4]); sequence = 2;
  revisions.set("contents/example/book", 40);
  await syncWorkMetadata("http://server", "device", { upload: false });
  expect(revisions.get("contents/example/book")).toBe(40);
  await syncWorkMetadata("http://server", "device", { upload: true });
  expect(puts).toBe(0);
});

it("accepts a later server revision after an opened work records its remote installation", async () => {
  local = [{ directory: "contents/example/book", metadata: metadata() }];
  await syncWorkMetadata("http://server", "device", { upload: true });
  const opened = metadata("Opened server revision");
  await runWorkMetadataSyncOperation("http://server", async () => {
    const stored = await installStoredNovelMetadata(opened, new Uint8Array([1, 2, 3]));
    await recordInstalledWorkMetadata("http://server", stored!, true);
  });
  remote = metadata("Newest server revision"); sequence++;
  await syncWorkMetadata("http://server", "device", { upload: true });
  expect(local[0].metadata.novel.name).toBe("Newest server revision");
  expect(remote.novel.name).toBe("Newest server revision");
  expect(puts).toBe(1);
});

it("cancels a queued work lookup before the active metadata transfer finishes", async () => {
  let release!: () => void;
  const active = runWorkMetadataSyncOperation("http://server", () => new Promise<void>(resolve => { release = resolve; }));
  await vi.waitFor(() => expect(release).toBeTypeOf("function"));
  const controller = new AbortController();
  const lookup = vi.fn(async () => true);
  const waiting = runWorkMetadataSyncOperation("http://server/", lookup, controller.signal);
  controller.abort();
  try {
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    expect(lookup).not.toHaveBeenCalled();
  } finally { release(); await active; }
  await runWorkMetadataSyncOperation("http://server", async () => undefined);
  expect(lookup).not.toHaveBeenCalled();
});

it("retains a cover-only local edit immediately after remote installation", async () => {
  remote = metadata(); remoteCover = new Uint8Array([4]); sequence = 2;
  const stored = (await installStoredNovelMetadata(remote, remoteCover))!;
  await recordInstalledWorkMetadata("http://server", stored, true);
  localCovers.set(stored.directory, new Uint8Array([9]));
  revisions.set(stored.directory, stored.syncFile.revision + 1);
  await syncWorkMetadata("http://server", "device", { upload: true });
  expect(localCovers.get(local[0].directory)).toEqual(new Uint8Array([9]));
  expect(remoteCover).toEqual(new Uint8Array([9]));
  expect(puts).toBe(1);
});

it.each([true, false])("keeps server-only works and covers off the device during sync (upload: %s)", async upload => {
  remote = metadata(); remoteCover = new Uint8Array([4, 5, 6]); sequence = 2;
  const changed = vi.fn(); window.addEventListener("norea-content-state-changed", changed);
  await syncWorkMetadata("http://server", "device", { upload });
  expect(local).toEqual([]);
  expect(localCovers.size).toBe(0);
  expect(installStoredNovelMetadata).not.toHaveBeenCalled();
  expect(vi.mocked(nativeFetch).mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(["/api/v1/works"]);
  expect(changed).not.toHaveBeenCalled();
});

it("rejects inferred work identities instead of merging folder-name aliases", async () => {
  remote = { ...metadata(), identity: { pluginId: "example", novelId: "book", novelPath: "norea-folder:Book-book" } };
  sequence = 1;
  await expect(syncWorkMetadata("http://server", "device", { upload: false })).rejects.toThrow();
  expect(installStoredNovelMetadata).not.toHaveBeenCalled();
});

it("preserves a local metadata edit when an older remote update arrives", async () => {
  local = [{ directory: "contents/example/book", metadata: metadata() }];
  remote = metadata(); sequence = 1;
  await syncWorkMetadata("http://server", "device", { upload: true });
  local[0].metadata.novel.name = "Locally edited";
  remote = metadata("Remote older edit"); sequence++;
  await syncWorkMetadata("http://server", "device", { upload: true });
  expect(local[0].metadata.novel.name).toBe("Locally edited");
  expect(remote?.novel.name).toBe("Locally edited");
});

it("protects a refreshed local document until its newer metadata is uploaded", async () => {
  const directory = "contents/example/book";
  local = [{ directory, metadata: metadata() }];
  await syncWorkMetadata("http://server", "device", { upload: true });
  local[0].metadata.novel.summary = "Refreshed source summary";
  revisions.set(directory, 2);
  const fingerprint = await workMetadataFingerprint(local[0].metadata, new Uint8Array([1, 2, 3]));
  expect(await canPullWorkMetadata("http://server", await readWorkMetadataSyncFile(local[0].metadata.identity), fingerprint)).toBe(false);
  await syncWorkMetadata("http://server", "device", { upload: true });
  expect(installStoredNovelMetadata).not.toHaveBeenCalled();
  expect(remote?.novel.summary).toBe("Refreshed source summary");
  expect(await canPullWorkMetadata("http://server", await readWorkMetadataSyncFile(local[0].metadata.identity), fingerprint)).toBe(true);
});

it("continues past an unavailable remote cover without installing a work or acknowledging a local upload", async () => {
  remote = metadata(); remoteCover = new Uint8Array([4]); sequence = 1;
  const request = vi.mocked(nativeFetch).getMockImplementation()!;
  vi.mocked(nativeFetch).mockImplementation((input, init) => String(input).endsWith("/cover") ? Promise.resolve(new Response(null, { status: 503 })) : request(input, init));
  await syncWorkMetadata("http://server", "device", { upload: false });
  expect(local).toEqual([]);
  expect(JSON.parse([...memory.values()][0])).toMatchObject({ cursor: 1, fingerprints: {}, fileVersions: {} });
});

it("uses the local file index and checkpoints a work page without installing remote works", async () => {
  const entries = await Promise.all(Array.from({ length: 100 }, async (_, index) => {
    const value = metadata(`Book ${index}`); value.identity.novelPath = `/book-${index}`; value.identity.novelId = `book-${index}`;
    return { id: await contentWorkId(value.identity), sequence: index + 1, metadata: value, hasCover: false };
  }));
  vi.mocked(nativeFetch).mockResolvedValue(Response.json({ items: entries, cursor: 100, hasMore: false }));
  await syncWorkMetadata("http://server", "device", { upload: false });
  expect(listStoredNovelMetadata).not.toHaveBeenCalled();
  expect(installStoredNovelMetadata).not.toHaveBeenCalled();
  expect(writeWorkSyncCache).toHaveBeenCalledTimes(1);
  const saved = JSON.parse([...memory.values()][0]);
  expect(Object.keys(saved).sort()).toEqual(["cursor", "deleted", "fileVersions", "fingerprints"]);
  expect(saved.fingerprints).toEqual({});
});

it.each([false, true])("advances past repeated remote revisions without installing files (separate pages: %s)", async (separatePages) => {
  const first = metadata();
  const latest = metadata("Latest revision");
  const id = await contentWorkId(first.identity);
  const entries = [
    { id, sequence: 1, metadata: first, hasCover: false },
    { id, sequence: 2, metadata: first, hasCover: true },
    { id, sequence: 3, metadata: latest, hasCover: true },
  ];
  const cover = new Uint8Array([8, 9]);
  vi.mocked(nativeFetch).mockImplementation(async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/cover")) return new Response(cover);
    const after = Number(url.searchParams.get("after"));
    const items = entries.filter(entry => entry.sequence > after).slice(0, separatePages ? 1 : 3);
    const cursor = items.at(-1)?.sequence ?? after;
    return Response.json({ items, cursor, hasMore: cursor < 3 });
  });
  await syncWorkMetadata("http://server", "device", { upload: false });
  expect(local).toEqual([]);
  expect(installStoredNovelMetadata).not.toHaveBeenCalled();
  expect(vi.mocked(nativeFetch).mock.calls.some(([input]) => String(input).endsWith("/cover"))).toBe(false);
  expect(listStoredNovelMetadata).not.toHaveBeenCalled();
  expect(JSON.parse([...memory.values()][0]).cursor).toBe(3);
  await syncWorkMetadata("http://server", "device", { upload: true });
  expect(vi.mocked(nativeFetch).mock.calls.some(([, init]) => init?.method === "PUT")).toBe(false);
});

it.each([false, true])("does not replay an old missing-cover revision over an acknowledged upload (separate pages: %s)", async separatePages => {
  const directory = "contents/example/book";
  local = [{ directory, metadata: metadata() }];
  await syncWorkMetadata("http://server", "device", { upload: true });
  const id = await contentWorkId(metadata().identity);
  const latest = metadata("Latest server title");
  const entries = [
    { id, sequence: 1, metadata: metadata("Obsolete title"), hasCover: false },
    { id, sequence: 2, metadata: metadata(), hasCover: true },
    { id, sequence: 3, metadata: latest, hasCover: true },
  ];
  vi.mocked(nativeFetch).mockClear().mockImplementation(async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/cover")) return new Response(new Uint8Array([1, 2, 3]));
    const after = Number(url.searchParams.get("after"));
    const items = entries.filter(entry => entry.sequence > after).slice(0, separatePages ? 1 : entries.length);
    const cursor = items.at(-1)?.sequence ?? after;
    return Response.json({ items, cursor, hasMore: cursor < 3 });
  });
  await syncWorkMetadata("http://server", "device", { upload: false });
  expect(local[0].metadata).toEqual(latest);
  expect(installStoredNovelMetadata).toHaveBeenCalledOnce();
  expect(vi.mocked(nativeFetch).mock.calls.filter(([input]) => String(input).endsWith("/cover"))).toHaveLength(1);
  expect(await canPullWorkMetadata("http://server", await readWorkMetadataSyncFile(latest.identity),
    await workMetadataFingerprint(latest, new Uint8Array([1, 2, 3])))).toBe(true);
  await syncWorkMetadata("http://server", "device", { upload: true });
  expect(vi.mocked(nativeFetch).mock.calls.some(([, init]) => init?.method === "PUT")).toBe(false);
});

it("retains a source refresh completed while later history pages are loading", async () => {
  const directory = "contents/example/book";
  local = [{ directory, metadata: metadata() }];
  await syncWorkMetadata("http://server", "device", { upload: true });
  const id = await contentWorkId(metadata().identity);
  vi.mocked(nativeFetch).mockClear().mockImplementation(async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/cover")) return new Response(new Uint8Array([1, 2, 3]));
    const after = Number(url.searchParams.get("after"));
    if (after === 0) return Response.json({ items: [{ id, sequence: 1, metadata: metadata("Obsolete"), hasCover: false }], cursor: 1, hasMore: true });
    revisions.set(directory, 2);
    return Response.json({ items: [{ id, sequence: 2, metadata: metadata("Server title"), hasCover: true }], cursor: 2, hasMore: false });
  });
  await syncWorkMetadata("http://server", "device", { upload: false });
  expect(local[0].metadata.novel.name).toBe("Book");
  expect(await canPullWorkMetadata("http://server", await readWorkMetadataSyncFile(metadata().identity),
    await workMetadataFingerprint(metadata(), new Uint8Array([1, 2, 3])))).toBe(false);
  expect(JSON.parse([...memory.values()][0]).cursor).toBe(2);
});

it("retries a failed second catalog page without advancing the cursor or installing the first page", async () => {
  const first = metadata();
  const id = await contentWorkId(first.identity);
  let fail = true;
  vi.mocked(nativeFetch).mockImplementation(async input => {
    const after = Number(new URL(String(input)).searchParams.get("after"));
    if (!after) return Response.json({ items: [{ id, sequence: 1, metadata: first, hasCover: true }], cursor: 1, hasMore: true });
    return fail ? new Response(null, { status: 503 }) : Response.json({ items: [], cursor: 2, hasMore: false });
  });
  await expect(syncWorkMetadata("http://server", "device", { upload: false })).rejects.toThrow("503");
  expect(writeWorkSyncCache).not.toHaveBeenCalled();
  fail = false;
  await syncWorkMetadata("http://server", "device", { upload: false });
  expect(JSON.parse([...memory.values()][0]).cursor).toBe(2);
  expect(installStoredNovelMetadata).not.toHaveBeenCalled();
});

it("does not install gathered history or advance the cursor after cancellation between pages", async () => {
  const id = await contentWorkId(metadata().identity);
  let cancelled = false;
  vi.mocked(nativeFetch).mockImplementation(async input => {
    const after = Number(new URL(String(input)).searchParams.get("after"));
    if (after === 0) return Response.json({ items: [{ id, sequence: 1, metadata: metadata("Obsolete"), hasCover: false }], cursor: 1, hasMore: true });
    cancelled = true;
    return Response.json({ items: [{ id, sequence: 2, metadata: metadata(), hasCover: true }], cursor: 2, hasMore: false });
  });
  await expect(syncWorkMetadata("http://server", "device", {
    upload: false,
    assertCurrent: () => {
      if (cancelled) throw new Error("Content sync cancelled");
    },
  })).rejects.toThrow("Content sync cancelled");
  expect(installStoredNovelMetadata).not.toHaveBeenCalled();
  expect(writeWorkSyncCache).not.toHaveBeenCalled();
});

it("does not reimport a merged source whose original server copy is still pending", async () => {
  remote = metadata(); sequence = 1;
  vi.mocked(listNovelMigrations).mockResolvedValue([{ source: remote.identity, status: "pending" }] as never);
  await syncWorkMetadata("http://server", "device-key", { upload: false });
  expect(installStoredNovelMetadata).not.toHaveBeenCalled();
  expect(local).toEqual([]);
});

it("releases a committed migration target in the caller transaction without losing other cache entries", async () => {
  const identity = metadata().identity;
  const id = await contentWorkId(identity);
  const cache = { cursor: 42, deleted: { [id]: true, other: true }, fingerprints: { [id]: "old", other: "kept" }, fileVersions: { [JSON.stringify([identity.pluginId, identity.novelPath])]: "old", unrelated: "kept" } };
  const execute = vi.fn(async (_query: string, _values: unknown[]) => ({ rowsAffected: 1 }));
  const raw = { select: vi.fn(async () => [{ payload: JSON.stringify(cache) }]), execute } as unknown as Database;
  await releaseMigratedTargetMetadataInTestDb(raw, "http://server/", identity);
  expect(raw.select).toHaveBeenCalledWith(expect.any(String), ["norea-content-works:http://server"]);
  const stored = JSON.parse(vi.mocked(execute).mock.calls[0]![1]![0] as string);
  expect(stored).toEqual({ cursor: 42, deleted: { other: true }, fingerprints: { other: "kept" }, fileVersions: { unrelated: "kept" } });
  expect(writeWorkSyncCache).not.toHaveBeenCalled();
});

it("shares the work metadata cache across trailing-slash server URLs and preserves server chapters and cover during local upload", async () => {
  const directory = "contents/example/book";
  remote = { ...metadata("Server title"), chapters: { "1": "Server one", "2": "Server two" } };
  remoteCover = new Uint8Array([9, 9]);
  sequence = 1;
  local = [{
    directory,
    metadata: { ...metadata("Edited locally"), cover: null, chapters: { "1": "Local one" } },
  }];
  localCovers.set(directory, null);
  revisions.set(directory, 2);

  await syncWorkMetadata("http://server/", "device", { upload: true });

  expect([...memory.keys()]).toEqual(["norea-content-works:http://server"]);
  expect(remote?.novel.name).toBe("Edited locally");
  expect(remote?.chapters).toEqual({ "1": "Local one", "2": "Server two" });
  expect(local[0]!.metadata.chapters).toEqual({ "1": "Local one" });
  expect(localCovers.get(directory)).toBeNull();
  expect(remote?.cover).toEqual(metadata().cover);
  expect(remoteCover).toEqual(new Uint8Array([9, 9]));
});

it.each([
  ["\uC5F0\uC7AC\uC911", "Ongoing"],
  ["Unknown", "Ongoing"],
  ["   ", "Ongoing"],
  [" Completed ", "Completed"],
  [null, null],
] as const)("normalizes legacy local status %j to %j on upload without rewriting the local file", async (localStatus, expectedStatus) => {
  const stored = metadata();
  stored.novel.status = localStatus;
  local = [{ directory: "contents/example/book", metadata: stored }];

  await syncWorkMetadata("http://server", "device", { upload: true });

  expect(remote?.novel.status).toBe(expectedStatus);
  expect(local[0]!.metadata.novel.status).toBe(localStatus);
  expect(installStoredNovelMetadata).not.toHaveBeenCalled();
});

it("keeps a canonical server status when merging a legacy local status from the current delta", async () => {
  remote = { ...metadata(), novel: { ...metadata().novel, status: "Completed" } };
  sequence = 1;
  const stored = metadata();
  stored.novel.status = "\uC5F0\uC7AC\uC911";
  local = [{ directory: "contents/example/book", metadata: stored }];

  await syncWorkMetadata("http://server", "device", { upload: true });

  expect(remote?.novel.status).toBe("Completed");
});

it("skips uploading non-library browse-only works until they become upload-eligible", async () => {
  const stored = { ...metadata(), cover: null };
  local = [{ directory: "contents/example/book", metadata: stored, uploadEligible: false }];
  localCovers.set("contents/example/book", null);

  await syncWorkMetadata("http://server", "device", { upload: true });

  expect(puts).toBe(0);
  expect(remote).toBeUndefined();

  local[0]!.uploadEligible = true;
  await syncWorkMetadata("http://server", "device", { upload: true });

  expect(puts).toBe(1);
  expect(remote?.novel.name).toBe("Book");
});

it.each([false, true])("pulls server work metadata, new chapters, status, and cover updates for a synced local work (upload: %s)", async upload => {
  const directory = "contents/example/book";
  local = [{ directory, metadata: { ...metadata(), chapters: { "1": "Ch 1", "52": "Ch 52" } } }];
  await syncWorkMetadata("http://server", "device", { upload: true });
  await syncWorkMetadata("http://server", "device", { upload: true });
  expect(puts).toBe(1);

  remote = {
    ...remote!,
    novel: { ...remote!.novel, status: "Completed", genres: "Fantasy, Action", summary: "Updated summary" },
    chapters: { "1": "Ch 1", "52": "Ch 52", "53": "Ch 53" },
  };
  remoteCover = new Uint8Array([7, 8, 9]);
  sequence++;

  const changed = vi.fn();
  window.addEventListener("norea-content-state-changed", changed);
  await syncWorkMetadata("http://server", "device", { upload });

  expect(local[0]!.metadata.novel).toMatchObject({
    status: "Completed",
    genres: "Fantasy, Action",
    summary: "Updated summary",
  });
  expect(local[0]!.metadata.chapters).toEqual({ "1": "Ch 1", "52": "Ch 52", "53": "Ch 53" });
  expect(localCovers.get(directory)).toEqual(new Uint8Array([7, 8, 9]));
  expect(changed).toHaveBeenCalledTimes(1);
  expect(puts).toBe(1);

  // A cover-only update with unchanged novel.json also pulls onto the local work.
  remoteCover = new Uint8Array([4, 5, 6]);
  sequence++;
  await syncWorkMetadata("http://server", "device", { upload });
  expect(localCovers.get(directory)).toEqual(new Uint8Array([4, 5, 6]));
  expect(puts).toBe(1);

  // Subsequent unchanged upload sync does not re-upload pulled state.
  await syncWorkMetadata("http://server", "device", { upload: true });
  expect(puts).toBe(1);
});

it("keeps an unchanged source refresh or local edit completed during a remote cover download", async () => {
  const directory = "contents/example/book";
  local = [{ directory, metadata: metadata() }];
  await syncWorkMetadata("http://server", "device", { upload: true });
  remote = metadata("Remote edit");
  sequence++;
  const request = vi.mocked(nativeFetch).getMockImplementation()!;
  vi.mocked(nativeFetch).mockImplementation(async (input, init) => {
    if (String(input).endsWith("/cover") && init?.method === "GET") revisions.set(directory, 2);
    return request(input, init);
  });
  await syncWorkMetadata("http://server", "device", { upload: false });
  expect(local[0]!.metadata.novel.name).toBe("Book");

  vi.mocked(nativeFetch).mockImplementation(request);
  await syncWorkMetadata("http://server", "device", { upload: true });
  expect(remote?.novel.name).toBe("Book");
  expect(puts).toBe(2);
});

it("does not advance the cursor when downloading a cover for an existing local work fails", async () => {
  const directory = "contents/example/book";
  local = [{ directory, metadata: metadata() }];
  await syncWorkMetadata("http://server", "device", { upload: true });
  await syncWorkMetadata("http://server", "device", { upload: true });
  const baselineCursor = JSON.parse(memory.get("norea-content-works:http://server")!).cursor;

  remote = { ...remote!, chapters: { "1": "New chapter" } };
  remoteCover = new Uint8Array([9, 8, 7]);
  sequence++;
  const request = vi.mocked(nativeFetch).getMockImplementation()!;
  let failCover = true;
  vi.mocked(nativeFetch).mockImplementation((input, init) =>
    failCover && String(input).endsWith("/cover") && init?.method === "GET"
      ? Promise.resolve(new Response(null, { status: 503 }))
      : request(input, init));

  await expect(syncWorkMetadata("http://server", "device", { upload: false })).rejects.toThrow("503");
  expect(JSON.parse(memory.get("norea-content-works:http://server")!).cursor).toBe(baselineCursor);
  expect(local[0]!.metadata.chapters).toEqual({});

  failCover = false;
  await syncWorkMetadata("http://server", "device", { upload: false });
  expect(JSON.parse(memory.get("norea-content-works:http://server")!).cursor).toBe(sequence);
  expect(local[0]!.metadata.chapters).toEqual({ "1": "New chapter" });
  expect(localCovers.get(directory)).toEqual(new Uint8Array([9, 8, 7]));
});

it("marks a local work deleted when its remote cover and work both return 404 during pull", async () => {
  const directory = "contents/example/book";
  local = [{ directory, metadata: metadata() }];
  await syncWorkMetadata("http://server", "device", { upload: true });
  await syncWorkMetadata("http://server", "device", { upload: true });
  const id = await contentWorkId(metadata().identity);
  const nextSeq = sequence + 1;
  vi.mocked(nativeFetch).mockImplementation(async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/works")) {
      return Response.json({ items: [{ id, sequence: nextSeq, metadata: metadata("Removed remotely"), hasCover: true }], cursor: nextSeq, hasMore: false });
    }
    return new Response(null, { status: 404 });
  });

  const { deletedWorks } = await syncWorkMetadata("http://server", "device", { upload: false });

  expect(deletedWorks.has(id)).toBe(true);
  expect(local[0]!.metadata.novel.name).toBe("Book");
  expect(JSON.parse(memory.get("norea-content-works:http://server")!)).toMatchObject({ cursor: nextSeq, deleted: { [id]: true } });
});

it("migrates an unchanged local work when the server changed novelPath for the same novelId without pushing the old path back", async () => {
  const directory = "contents/example/book";
  const initial = { ...metadata("Original Title"), chapters: { "1": "Episode 1" } };
  local = [{ directory, metadata: initial }];
  await syncWorkMetadata("http://server", "device", { upload: true });
  expect(puts).toBe(1);

  const migratedRemote: NovelMetadataV1 = {
    ...initial,
    identity: { ...initial.identity, novelPath: "/book-renamed" },
    novel: { ...initial.novel, name: "Merged Title" },
    chapters: { "1": "Episode 1", "2": "Episode 2" },
  };
  remote = migratedRemote;
  sequence++;

  await syncWorkMetadata("http://server", "device", { upload: true });

  expect(puts).toBe(1);
  expect(installStoredNovelMetadata).toHaveBeenCalledWith(
    expect.objectContaining({
      identity: { pluginId: "example", novelId: "book", novelPath: "/book-renamed" },
      novel: expect.objectContaining({ name: "Merged Title" }),
      chapters: { "1": "Episode 1", "2": "Episode 2" },
    }),
    new Uint8Array([1, 2, 3]),
    expect.any(Function),
    { migrateFromPath: "/book" },
  );
  expect(local).toHaveLength(1);
  expect(local[0]!.metadata.identity.novelPath).toBe("/book-renamed");
  expect(local[0]!.metadata.novel.name).toBe("Merged Title");
  expect(local[0]!.metadata.chapters).toEqual({ "1": "Episode 1", "2": "Episode 2" });

  const oldIdentityKey = JSON.stringify(["example", "/book"]);
  const newIdentityKey = JSON.stringify(["example", "/book-renamed"]);
  const oldWorkId = await contentWorkId({ pluginId: "example", novelPath: "/book" });
  const newWorkId = await contentWorkId({ pluginId: "example", novelPath: "/book-renamed" });
  const savedCache = JSON.parse(memory.get("norea-content-works:http://server")!);
  expect(savedCache.fileVersions[oldIdentityKey]).toBeUndefined();
  expect(savedCache.fileVersions[newIdentityKey]).toBeDefined();
  expect(savedCache.fingerprints[oldWorkId]).toBeUndefined();
  expect(savedCache.fingerprints[newWorkId]).toBeDefined();
});
