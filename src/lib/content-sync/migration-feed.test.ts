import { isApplyingSharedReaderResume, useReaderStore } from "../../store/reader";
import type { TestSqliteDatabase as Database } from "../../test/sql/types";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb, runDatabaseTransaction } from "../../test/sql/client";
import { contentServerRequest, ContentServerError, ContentServerTransportError } from "./client";
import { publishNovelMigrationSourceHold } from "./deletion-exclusions";
import { applyIncomingNovelMigration, repairCompletedIncomingMigrationCovers } from "./incoming-novel-migration";
import {
  getIncomingMigrationCursor,
  incomingMigrationFromLineage,
  listIncomingMigrations,
  saveIncomingMigration,
  workMigrationSummaryFromLineage,
  type WorkMigrationLineage,
} from "./migration-feed-state";
import { resolveIncomingNovelMigration, syncIncomingNovelMigrations } from "./migration-feed";
import { commitIncomingMigrationInDb } from "../../test/mock-novel-merge-ipc";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (command: string, args: Record<string, unknown> = {}) => {
    const { createContentSyncIpcHandler } = await import("../../test/mock-content-sync-ipc");
    const contentSyncIpc = createContentSyncIpcHandler({
      getDb: () => vi.mocked(getDb)(),
      runTransaction: (run, remote) => vi.mocked(runDatabaseTransaction)(run, remote),
    });
    const handled = await contentSyncIpc.handle(command, args);
    if (handled.handled) return handled.result;
    throw new Error(`Unexpected command: ${command}`);
  }),
}));
vi.mock("./client", async original => ({ ...await original<typeof import("./client")>(), contentServerRequest: vi.fn() }));
vi.mock("./deletion-exclusions", () => ({ publishNovelMigrationSourceHold: vi.fn() }));
vi.mock("./incoming-novel-migration", () => ({
  applyIncomingNovelMigration: vi.fn(),
  IncomingNovelMigrationRetryableError: class extends Error {},
  repairCompletedIncomingMigrationCovers: vi.fn(async () => 0),
}));
vi.mock("./works", () => ({ recordInstalledWorkMetadata: vi.fn() }));

const server = "https://content.test";
const hash = (value: string) => value.repeat(64);
const ids: Record<string, string> = { a: "1", b: "2", c: "3", d: "4" };
const bodyIds: Record<string, string> = { a: "5", b: "6", c: "7", d: "8" };
function edge(from = "a", to = "b", sequence = 1): WorkMigrationLineage {
  const identity = (pluginId: string) => ({ pluginId, novelId: "work", novelPath: "/work" });
  const metadata = (pluginId: string) => ({ schemaVersion: 1 as const, identity: identity(pluginId),
    novel: { name: "Work", author: "Writer", artist: null, summary: null, status: null, genres: null, rating: null, isLocal: false },
    cover: null, chapters: { "1": "Chapter one" } });
  const work = (pluginId: string) => ({ id: hash(ids[pluginId]!), revision: hash("a"), identity: identity(pluginId), metadata: metadata(pluginId), coverSha256: null });
  const chapter = (pluginId: string) => ({ id: hash(bodyIds[pluginId]!), revision: hash("b"), chapterPath: `/${pluginId}/1`, chapterNumber: "1", position: 1, name: "Chapter one", complete: true, available: true });
  return { sequence, operationId: `11111111-2222-3333-4444-${String(sequence).padStart(12, "0")}`,
    sourceWork: work(from), targetWork: work(to), deletedSource: { revision: hash("a"), sequence: sequence + 10 },
    mappings: [{ source: chapter(from), target: chapter(to), decision: "copy-source", targetInventory: { body: { bytes: 100, sha256: hash("f") }, expectedAssetKeys: [], storedAssets: [] } }],
    chapterDecisions: [{ sourceChapterPath: `/${from}/1`, sourceChapterNumber: "1", targetChapterPath: `/${to}/1`, targetChapterNumber: "1", sourceMetadataVerified: true, targetMetadataVerified: true }],
    fullDecisionCoverage: true, active: true };
}

function deleteDecision(value: WorkMigrationLineage): WorkMigrationLineage {
  value.chapterDecisions[0] = { ...value.chapterDecisions[0]!, targetChapterPath: null, targetChapterNumber: null, targetMetadataVerified: false };
  value.mappings[0] = { source: value.mappings[0]!.source, decision: "delete-source", target: null, targetInventory: null };
  return value;
}

describe("migration chain decisions", () => {
  it("resolves a retired intermediate work directly to the current work", () => {
    const first = edge(); const second = edge("b", "c", 2);
    expect(resolveIncomingNovelMigration(first, [first, second])).toMatchObject({ sourceWork: first.sourceWork, targetWork: second.targetWork,
      targetMappings: second.mappings, chapterDecisions: [{ sourceChapterPath: "/a/1", targetChapterPath: "/c/1" }], chain: [first, second] });
  });

  it("propagates an explicit later deletion and preserves an earlier deletion", () => {
    const first = edge(); const second = deleteDecision(edge("b", "c", 2));
    expect(resolveIncomingNovelMigration(first, [first, second]).chapterDecisions[0]).toMatchObject({ sourceChapterPath: "/a/1", targetChapterPath: null, targetChapterNumber: null });
    deleteDecision(first);
    expect(resolveIncomingNovelMigration(first, [first, second]).chapterDecisions[0]?.targetChapterPath).toBeNull();
  });

  it("uses a stable package and verified unique number for a recovered folder alias", () => {
    const first = edge(); const second = edge("b", "c", 2);
    second.chapterDecisions[0]!.sourceChapterPath = "norea-folder:1";
    second.mappings[0]!.source.chapterPath = "norea-folder:1";
    expect(resolveIncomingNovelMigration(first, [first, second]).chapterDecisions[0]?.targetChapterPath).toBe("/c/1");
    second.mappings[0]!.source.id = hash("9");
    expect(() => resolveIncomingNovelMigration(first, [first, second])).toThrow("does not explain");
  });

  it("does not guess a changed intermediate number or metadata mapping", () => {
    const first = edge(); const second = edge("b", "c", 2);
    second.chapterDecisions[0]!.sourceChapterPath = "norea-folder:1";
    second.sourceWork.metadata.chapters["1"] = "A different chapter";
    expect(() => resolveIncomingNovelMigration(first, [first, second])).toThrow("does not explain");
  });

  it("ignores revoked successors and rejects cycles, branching, and incomplete decisions", () => {
    const first = edge(); const second = edge("b", "c", 2);
    expect(resolveIncomingNovelMigration(first, [first, { ...second, active: false }]).targetWork).toEqual(first.targetWork);
    expect(() => resolveIncomingNovelMigration(first, [first, edge("b", "a", 2)])).toThrow("cycle");
    expect(() => resolveIncomingNovelMigration(first, [first, second, edge("b", "d", 3)])).toThrow("conflicting");
    expect(() => resolveIncomingNovelMigration(first, [first, { ...second, fullDecisionCoverage: false }])).toThrow("complete chapter");
  });
});

describe("received migration synchronization", () => {
  const databases: DatabaseSync[] = [];
  let sqlite: DatabaseSync;
  let db: Database;
  let remote: WorkMigrationLineage[];
  function connectDevice() {
    sqlite = new DatabaseSync(":memory:"); databases.push(sqlite);
    sqlite.exec("CREATE TABLE content_sync_cache(cache_key TEXT PRIMARY KEY,payload TEXT NOT NULL); CREATE TABLE local_merge(operation TEXT PRIMARY KEY)");
    db = {
      select: async (query: string, values: unknown[] = []) => sqlite.prepare(query).all(Object.fromEntries(values.map((value, index) => ["$" + (index + 1), value])) as never),
      execute: async (query: string, values: unknown[] = []) => {
        const result = sqlite.prepare(query).run(Object.fromEntries(values.map((value, index) => ["$" + (index + 1), value])) as never);
        return { rowsAffected: Number(result.changes), lastInsertId: Number(result.lastInsertRowid) };
      },
    } as Database;
    vi.mocked(getDb).mockResolvedValue(db);
    vi.mocked(runDatabaseTransaction).mockImplementation(async run => {
      sqlite.exec("BEGIN IMMEDIATE");
      try { const result = await run(db); sqlite.exec("COMMIT"); return result; }
      catch (error) { sqlite.exec("ROLLBACK"); throw error; }
    });
  }
  beforeEach(() => {
    vi.clearAllMocks(); remote = [edge()]; connectDevice();
    vi.mocked(contentServerRequest).mockImplementation(async (_server, path) => {
      if (path === "/capabilities") return { workMigrationLineageVersion: 1 } as never;
      if (path.startsWith("/work-migrations?")) {
        const params = new URL("https://content.test" + path).searchParams;
        const after = Number(params.get("after"));
        const limit = Number(params.get("limit") ?? "50");
        const ordered = remote.filter(item => item.sequence > after).sort((left, right) => left.sequence - right.sequence);
        const items = ordered.slice(0, limit);
        return {
          items: structuredClone(items),
          cursor: items.length ? items.at(-1)!.sequence : after,
          hasMore: ordered.length > items.length,
        } as never;
      }
      const operation = decodeURIComponent(path.slice("/work-migrations/".length));
      const entry = remote.find(item => item.operationId === operation);
      if (!entry) throw new ContentServerError(404);
      return structuredClone(entry) as never;
    });
    vi.mocked(applyIncomingNovelMigration).mockImplementation(async (_server, _token, resolved, options) => {
      await options.assertCurrent();
      await options.beforeCommit?.();
      await runDatabaseTransaction(async raw => {
        await raw.execute("INSERT INTO local_merge(operation) VALUES($1)", [resolved.chain[0]!.operationId]);
        await commitIncomingMigrationInDb(raw, options.incomingMigrationCommit);
      });
      return null;
    });
    vi.mocked(repairCompletedIncomingMigrationCovers).mockResolvedValue(0);
  });
  afterEach(() => { for (const database of databases.splice(0)) database.close(); });

  it("applies the received reader mapping without reporting a local reading action to subscribers", async () => {
    useReaderStore.setState({ lastReadChapterByNovel: { 5: 51 } });
    const observed: boolean[] = [];
    const unsubscribe = useReaderStore.subscribe(() => observed.push(isApplyingSharedReaderResume()));
    vi.mocked(applyIncomingNovelMigration).mockResolvedValueOnce({ sourceNovelId: 5, targetNovelId: 6,
      chapterIdMap: { 51: 61 }, preferredLastReadChapterId: 61, transferredDownloads: 0, cleanupWarnings: [] });
    try {
      expect((await syncIncomingNovelMigrations(server, "token")).applied).toBe(1);
      expect(useReaderStore.getState().lastReadChapterByNovel).toEqual({ 6: 61 });
      expect(observed).toEqual([true]);
      expect(isApplyingSharedReaderResume()).toBe(false);
    } finally { unsubscribe(); }
  });

  it("persists source holds and cursor before applying, then skips completed replay after restart", async () => {
    const actual = vi.mocked(applyIncomingNovelMigration).getMockImplementation()!;
    vi.mocked(applyIncomingNovelMigration).mockImplementationOnce(async (...args) => {
      expect(await getIncomingMigrationCursor(server)).toBe(1);
      expect((await listIncomingMigrations(server))[0]?.status).toBe("pending");
      expect(publishNovelMigrationSourceHold).toHaveBeenCalledWith(server, remote[0]!.sourceWork.identity);
      return actual(...args);
    });
    expect(await syncIncomingNovelMigrations(server, "token")).toEqual({ applied: 1, pending: 0 });
    expect(await syncIncomingNovelMigrations(server, "token")).toEqual({ applied: 0, pending: 0 });
    expect(applyIncomingNovelMigration).toHaveBeenCalledOnce();
    expect(sqlite.prepare("SELECT count(*) AS count FROM local_merge").get()?.count).toBe(1);
  });

  it("replays the same server history independently on another device", async () => {
    await syncIncomingNovelMigrations(server, "first-device");
    const firstDatabase = sqlite;
    connectDevice();
    expect(await getIncomingMigrationCursor(server)).toBe(0);
    expect(await syncIncomingNovelMigrations(server, "second-device")).toEqual({ applied: 1, pending: 0 });
    expect(firstDatabase.prepare("SELECT count(*) AS count FROM local_merge").get()?.count).toBe(1);
    expect(sqlite.prepare("SELECT count(*) AS count FROM local_merge").get()?.count).toBe(1);
  });

  it("saves the whole chain before either receipt is applied", async () => {
    remote.push(edge("b", "c", 2));
    expect(await syncIncomingNovelMigrations(server, "token")).toEqual({ applied: 2, pending: 0 });
    expect(vi.mocked(applyIncomingNovelMigration).mock.calls[0]?.[2]).toMatchObject({ targetWork: remote[1]!.targetWork, chain: remote });
    expect((await listIncomingMigrations(server, true)).map(item => item.status)).toEqual(["completed", "completed"]);
  });

  it("keeps a blocked migration durable and retries only when requested", async () => {
    vi.mocked(applyIncomingNovelMigration).mockRejectedValueOnce(new Error("Unknown local chapter"));
    expect(await syncIncomingNovelMigrations(server, "token")).toMatchObject({ applied: 0, pending: 1, error: "Unknown local chapter" });
    expect(await getIncomingMigrationCursor(server)).toBe(1);
    await syncIncomingNovelMigrations(server, "token", undefined, false);
    expect(applyIncomingNovelMigration).toHaveBeenCalledOnce();
    expect(await syncIncomingNovelMigrations(server, "token")).toEqual({ applied: 1, pending: 0 });
  });

  it("retries a blocked receipt after the server backfills its legacy operation binding", async () => {
    vi.mocked(applyIncomingNovelMigration).mockRejectedValueOnce(new Error("Old blocked receipt"));
    expect(await syncIncomingNovelMigrations(server, "token")).toMatchObject({ applied: 0, pending: 1 });
    const blocked = (await listIncomingMigrations(server))[0]!;
    expect(blocked.status).toBe("blocked");
    expect(blocked.lineage.legacyOperationId).toBeUndefined();
    remote[0] = { ...remote[0]!, legacyOperationId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" };
    expect(await syncIncomingNovelMigrations(server, "token")).toEqual({ applied: 1, pending: 0 });
    expect((await listIncomingMigrations(server, true))[0]).toMatchObject({
      status: "completed", lineage: { legacyOperationId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" },
    });
  });

  it("reconsiders a blocked predecessor automatically when a later migration arrives", async () => {
    vi.mocked(applyIncomingNovelMigration).mockRejectedValueOnce(new ContentServerError(404));
    expect(await syncIncomingNovelMigrations(server, "token")).toMatchObject({ pending: 1 });
    expect((await listIncomingMigrations(server))[0]?.status).toBe("blocked");
    remote.push(edge("b", "c", 2));
    expect(await syncIncomingNovelMigrations(server, "token", undefined, false)).toEqual({ applied: 2, pending: 0 });
    expect(vi.mocked(applyIncomingNovelMigration).mock.calls[1]?.[2]).toMatchObject({ targetWork: remote[1]!.targetWork });
  });

  it("records a retryable server error without deleting local state", async () => {
    vi.mocked(applyIncomingNovelMigration).mockRejectedValueOnce(new ContentServerError(503));
    expect(await syncIncomingNovelMigrations(server, "token")).toMatchObject({ pending: 1 });
    expect((await listIncomingMigrations(server))[0]?.status).toBe("failed");
    expect(sqlite.prepare("SELECT count(*) AS count FROM local_merge").get()?.count).toBe(0);
    expect(await syncIncomingNovelMigrations(server, "token", undefined, false)).toEqual({ applied: 1, pending: 0 });
  });

  it("automatically retries a transport failure after connectivity returns", async () => {
    vi.mocked(applyIncomingNovelMigration).mockRejectedValueOnce(new ContentServerTransportError("Connection unavailable"));
    expect(await syncIncomingNovelMigrations(server, "token")).toMatchObject({ applied: 0, pending: 1 });
    expect((await listIncomingMigrations(server))[0]?.status).toBe("failed");
    expect(await syncIncomingNovelMigrations(server, "token", undefined, false)).toEqual({ applied: 1, pending: 0 });
  });

  it("classifies database pool timeout and lock errors as retryable failed instead of blocked", async () => {
    vi.mocked(applyIncomingNovelMigration).mockRejectedValueOnce(
      new Error("db tx: begin immediate: pool timed out while waiting for an open connection"),
    );
    expect(await syncIncomingNovelMigrations(server, "token")).toMatchObject({
      applied: 0,
      pending: 1,
      retryable: true,
    });
    expect((await listIncomingMigrations(server))[0]?.status).toBe("failed");
    expect(await syncIncomingNovelMigrations(server, "token", undefined, false)).toEqual({ applied: 1, pending: 0 });
  });

  it("recovers legacy blocked receipts caused by database pool timeouts even when retryBlocked is false", async () => {
    await saveIncomingMigration({
      ...incomingMigrationFromLineage(server, remote[0]!),
      status: "blocked",
      error: "db tx: begin immediate: pool timed out while waiting for an open connection",
    });
    expect(await syncIncomingNovelMigrations(server, "token", undefined, false)).toEqual({ applied: 1, pending: 0 });
    expect((await listIncomingMigrations(server, true))[0]?.status).toBe("completed");
  });

  it("does not reload all incoming migration summaries inside the migration loop for single-edge migrations", async () => {
    const { invoke } = await import("@tauri-apps/api/core");
    remote = Array.from({ length: 4 }, (_, index) => {
      const seq = index + 1;
      const item = edge("a", "b", seq);
      item.sourceWork.id = seq.toString(16).padStart(64, "0");
      item.sourceWork.identity = { pluginId: "a", novelId: `work-${seq}`, novelPath: `/a/${seq}` };
      item.sourceWork.metadata.identity = { ...item.sourceWork.identity };
      item.deletedSource.revision = item.sourceWork.revision;
      item.targetWork.id = (seq + 100).toString(16).padStart(64, "0");
      item.targetWork.identity = { pluginId: "b", novelId: `work-${seq}`, novelPath: `/b/${seq}` };
      item.targetWork.metadata.identity = { ...item.targetWork.identity };
      return item;
    });
    vi.mocked(invoke).mockClear();
    expect(await syncIncomingNovelMigrations(server, "token")).toEqual({ applied: 4, pending: 0 });
    const summaryCalls = vi.mocked(invoke).mock.calls.filter(
      call => call[0] === "db_content_sync_list_incoming_migration_summaries",
    );
    expect(summaryCalls).toHaveLength(2);
  });

  it("revalidates remote history once before commit instead of fetching it for every chapter", async () => {
    const actual = vi.mocked(applyIncomingNovelMigration).getMockImplementation()!;
    vi.mocked(applyIncomingNovelMigration).mockImplementationOnce(async (...args) => {
      for (let index = 0; index < 100; index++) await args[3].assertCurrent();
      return actual(...args);
    });
    await syncIncomingNovelMigrations(server, "token");
    const reads = vi.mocked(contentServerRequest).mock.calls.filter(call => call[1] === `/work-migrations/${remote[0]!.operationId}`);
    expect(reads).toHaveLength(2);
  });

  it("accepts a newer revocation without applying the historical active event", async () => {
    await saveIncomingMigration(incomingMigrationFromLineage(server, remote[0]!));
    remote[0] = { ...remote[0]!, sequence: 2, active: false };
    expect(await syncIncomingNovelMigrations(server, "token")).toEqual({ applied: 0, pending: 0 });
    expect(applyIncomingNovelMigration).not.toHaveBeenCalled();
    expect((await listIncomingMigrations(server, true))[0]?.status).toBe("inactive");
  });

  it("rolls back the local commit if any saved successor was revoked after HTTP validation", async () => {
    remote.push(edge("b", "c", 2));
    vi.mocked(applyIncomingNovelMigration).mockImplementationOnce(async (_server, _token, resolved, options) => {
      await options.assertCurrent();
      await options.beforeCommit?.();
      const successor = { ...remote[1]!, sequence: 3, active: false };
      remote[1] = successor;
      const previous = (await listIncomingMigrations(server, true)).find(item => item.operationId === successor.operationId);
      await saveIncomingMigration(incomingMigrationFromLineage(server, successor, previous));
      await runDatabaseTransaction(async raw => {
        await raw.execute("INSERT INTO local_merge(operation) VALUES($1)", [resolved.chain[0]!.operationId]);
        await commitIncomingMigrationInDb(raw, options.incomingMigrationCommit);
      });
      return null;
    });
    const result = await syncIncomingNovelMigrations(server, "token");
    expect(result).toMatchObject({ applied: 0, pending: 1, error: expect.stringContaining("chain changed") });
    expect(sqlite.prepare("SELECT count(*) AS count FROM local_merge").get()?.count).toBe(0);
  });

  it("does not advance the cursor or apply a malformed page", async () => {
    remote[0]!.deletedSource.revision = hash("c");
    await expect(syncIncomingNovelMigrations(server, "token")).rejects.toThrow();
    expect(await getIncomingMigrationCursor(server)).toBe(0);
    expect(await listIncomingMigrations(server, true)).toEqual([]);
    expect(applyIncomingNovelMigration).not.toHaveBeenCalled();
  });

  it("stops before changes when server capability or current connection validation fails", async () => {
    const actual = vi.mocked(contentServerRequest).getMockImplementation()!;
    vi.mocked(contentServerRequest).mockImplementationOnce(async () => ({}) as never);
    await expect(syncIncomingNovelMigrations(server, "token")).rejects.toThrow("Update the content server");
    vi.mocked(contentServerRequest).mockImplementation(actual);
    await expect(syncIncomingNovelMigrations(server, "token", () => { throw new Error("Connection changed"); })).rejects.toThrow("Connection changed");
    expect(applyIncomingNovelMigration).not.toHaveBeenCalled();
  });

  it("repairs missing covers for completed incoming migrations and notifies content listeners", async () => {
    await syncIncomingNovelMigrations(server, "token");
    vi.stubGlobal("window", new EventTarget());
    const changed = vi.fn();
    window.addEventListener("norea-content-state-changed", changed);
    vi.mocked(repairCompletedIncomingMigrationCovers).mockResolvedValueOnce(2);
    expect(await syncIncomingNovelMigrations(server, "token")).toEqual({ applied: 0, pending: 0 });
    expect(repairCompletedIncomingMigrationCovers).toHaveBeenLastCalledWith(
      server,
      "token",
      expect.arrayContaining([expect.objectContaining({ status: "completed" })]),
      expect.any(Function),
      expect.any(AbortSignal),
    );
    expect(changed).toHaveBeenCalledOnce();
  });

  it("paginates bounded pages and skips reading completed receipt payloads on later syncs", async () => {
    const { invoke } = await import("@tauri-apps/api/core");
    remote = Array.from({ length: 7 }, (_, index) => {
      const seq = index + 1;
      const item = edge("a", "b", seq);
      item.sourceWork.id = seq.toString(16).padStart(64, "0");
      item.sourceWork.identity = { pluginId: "a", novelId: `work-${seq}`, novelPath: `/a/${seq}` };
      item.sourceWork.metadata.identity = { ...item.sourceWork.identity };
      item.deletedSource.revision = item.sourceWork.revision;
      item.targetWork.id = (seq + 100).toString(16).padStart(64, "0");
      item.targetWork.identity = { pluginId: "b", novelId: `work-${seq}`, novelPath: `/b/${seq}` };
      item.targetWork.metadata.identity = { ...item.targetWork.identity };
      return item;
    });
    expect(await syncIncomingNovelMigrations(server, "token")).toEqual({ applied: 7, pending: 0 });
    const pageCalls = vi.mocked(contentServerRequest).mock.calls.filter(call => String(call[1]).startsWith("/work-migrations?"));
    expect(pageCalls.map(call => call[1])).toEqual([
      "/work-migrations?after=0&limit=5",
      "/work-migrations?after=5&limit=5",
    ]);

    vi.mocked(invoke).mockClear();
    expect(await syncIncomingNovelMigrations(server, "token")).toEqual({ applied: 0, pending: 0 });
    const payloadReads = vi.mocked(invoke).mock.calls.filter(call => call[0] === "db_content_sync_read_incoming_migrations");
    expect(payloadReads).toHaveLength(0);
  });

  it("uses summary pagination and fast-path batch completion when server advertises workMigrationFeedSummaryVersion", async () => {
    sqlite.exec("CREATE TABLE novel(id INTEGER PRIMARY KEY, plugin_id TEXT NOT NULL, path TEXT NOT NULL, source_novel_id TEXT)");
    remote = Array.from({ length: 12 }, (_, index) => {
      const seq = index + 1;
      const item = edge("a", "b", seq);
      item.sourceWork.id = seq.toString(16).padStart(64, "0");
      item.sourceWork.identity = { pluginId: "a", novelId: `work-${seq}`, novelPath: `/a/${seq}` };
      item.sourceWork.metadata.identity = { ...item.sourceWork.identity };
      item.deletedSource.revision = item.sourceWork.revision;
      item.targetWork.id = (seq + 100).toString(16).padStart(64, "0");
      item.targetWork.identity = { pluginId: "b", novelId: `work-${seq}`, novelPath: `/b/${seq}` };
      item.targetWork.metadata.identity = { ...item.targetWork.identity };
      return item;
    });
    // Local device owns only work #3; the other 11 sources are absent locally.
    sqlite.prepare("INSERT INTO novel(id, plugin_id, path, source_novel_id) VALUES(1, 'a', '/a/3', 'work-3')").run();

    vi.mocked(contentServerRequest).mockImplementation(async (_server, path) => {
      if (path === "/capabilities") {
        return { workMigrationLineageVersion: 1, workMigrationFeedSummaryVersion: 1 } as never;
      }
      if (path.startsWith("/work-migrations?")) {
        const params = new URL("https://content.test" + path).searchParams;
        const after = Number(params.get("after"));
        const limit = Number(params.get("limit") ?? "100");
        const view = params.get("view");
        const ordered = remote.filter(item => item.sequence > after).sort((l, r) => l.sequence - r.sequence);
        const slice = ordered.slice(0, limit);
        const items = view === "summary" ? slice.map(workMigrationSummaryFromLineage) : structuredClone(slice);
        return {
          items,
          cursor: slice.length ? slice.at(-1)!.sequence : after,
          hasMore: ordered.length > slice.length,
        } as never;
      }
      const parsedUrl = new URL("https://content.test" + path);
      const operation = decodeURIComponent(parsedUrl.pathname.slice("/work-migrations/".length));
      const view = parsedUrl.searchParams.get("view");
      const entry = remote.find(item => item.operationId === operation);
      if (!entry) throw new ContentServerError(404);
      if (view === "summary") return workMigrationSummaryFromLineage(entry) as never;
      if (view === "replay") {
        const lean = structuredClone(entry);
        for (const mapping of lean.mappings) delete mapping.targetInventory;
        return lean as never;
      }
      return structuredClone(entry) as never;
    });

    expect(await syncIncomingNovelMigrations(server, "token")).toEqual({ applied: 12, pending: 0 });
    const calls = vi.mocked(contentServerRequest).mock.calls.map(call => String(call[1]));
    expect(calls).toEqual([
      "/capabilities",
      "/work-migrations?after=0&limit=100&view=summary",
      `/work-migrations/${remote[2]!.operationId}?view=replay`,
      `/work-migrations/${remote[2]!.operationId}?view=summary`,
    ]);
    expect(applyIncomingNovelMigration).toHaveBeenCalledOnce();
    const commitArg = vi.mocked(applyIncomingNovelMigration).mock.calls[0]![3].incomingMigrationCommit;
    expect("mappings" in commitArg.chain[0]!).toBe(false);
    expect((await listIncomingMigrations(server, true)).every(item => item.status === "completed")).toBe(true);
    const maxPayload = (sqlite.prepare("SELECT MAX(length(payload)) AS len FROM content_sync_cache").get() as { len: number }).len;
    expect(maxPayload).toBeLessThan(1024);
  });
});

it("preserves a later target-primary body choice through the full migration chain", () => {
  const first = edge();
  const second = edge("b", "c", 2);
  second.chapterDecisions[0]!.discardSourceContent = true;
  second.mappings = [{ source: second.mappings[0]!.source, decision: "delete-source", target: null, targetInventory: null }];
  expect(resolveIncomingNovelMigration(first, [first, second]).chapterDecisions[0]).toMatchObject({
    sourceChapterPath: "/a/1", targetChapterPath: "/c/1", discardSourceContent: true,
  });
});
