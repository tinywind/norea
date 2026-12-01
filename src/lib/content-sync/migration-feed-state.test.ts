import type { TestSqliteDatabase as Database } from "../../test/sql/types";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb, runDatabaseTransaction } from "../../test/sql/client";
import {
  compactIncomingMigrationReceipts,
  getIncomingMigrationCursor, incomingMigrationFromLineage, INCOMING_MIGRATION_CACHE_PREFIX,
  listIncomingMigrations, listIncomingMigrationSummaries, parseWorkMigrationFeedSummary,
  parseWorkMigrationLineage,
  readIncomingMigration, rememberIncomingMigrationPage,
  saveIncomingMigration, saveIncomingMigrationCursor,
  type IncomingMigration, type WorkMigrationLineage,
} from "./migration-feed-state";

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

const server = "https://content.test";
const hash = (character: string) => character.repeat(64);
function lineage(): WorkMigrationLineage {
  const identity = (pluginId: string) => ({ pluginId, novelId: "work", novelPath: "/work" });
  const metadata = (pluginId: string) => ({
    schemaVersion: 1 as const, identity: identity(pluginId),
    novel: { name: "Work", author: "Writer", artist: null, summary: null, status: null, genres: null, rating: null, isLocal: false },
    cover: null, chapters: { "1": "First chapter" },
  });
  return {
    sequence: 17, operationId: "11111111-2222-3333-4444-555555555555",
    sourceWork: { id: hash("1"), revision: hash("a"), identity: identity("source"), metadata: metadata("source"), coverSha256: null },
    targetWork: { id: hash("2"), revision: hash("b"), identity: identity("target"), metadata: metadata("target"), coverSha256: null },
    deletedSource: { revision: hash("a"), sequence: 42 },
    mappings: [{
      source: { id: hash("3"), revision: hash("c"), chapterPath: "/source/1", chapterNumber: "1", name: "First chapter", position: 1, complete: true, available: true },
      decision: "copy-source",
      target: { id: hash("4"), revision: hash("d"), chapterPath: "/target/1", chapterNumber: "1", name: "First chapter", position: 1, complete: true, available: true },
      targetInventory: { body: { sha256: hash("e"), bytes: 100 }, expectedAssetKeys: [], storedAssets: [] },
    }],
    chapterDecisions: [{
      sourceChapterPath: "/source/1", sourceChapterNumber: "1", targetChapterPath: "/target/1", targetChapterNumber: "1",
      sourceMetadataVerified: true, targetMetadataVerified: true,
    }],
    fullDecisionCoverage: true, active: true,
  };
}

describe("incoming work migration validation", () => {
  it("keeps captured metadata, body decisions, and retirement identity without sharing mutable input", () => {
    const input = lineage();
    const parsed = parseWorkMigrationLineage(input);
    expect(parsed).toEqual(input);
    input.sourceWork.metadata.novel.author = "Changed later";
    input.mappings[0]!.source.chapterPath = "/changed";
    expect(parsed.sourceWork.metadata.novel.author).toBe("Writer");
    expect(parsed.mappings[0]!.source.chapterPath).toBe("/source/1");
  });

  it("accepts different work IDs from Bookkor while rejecting self-migration within the same plugin", () => {
    const input = lineage();
    input.sourceWork.identity = { pluginId: "bookkor-novel", novelId: "6579", novelPath: "/work-2" };
    input.targetWork.identity = { pluginId: "bookkor-novel", novelId: "6157", novelPath: "/work" };
    input.sourceWork.metadata.identity = { ...input.sourceWork.identity };
    input.targetWork.metadata.identity = { ...input.targetWork.identity };
    expect(parseWorkMigrationLineage(input)).toEqual(input);
    expect(incomingMigrationFromLineage(server, input)).toMatchObject({
      source: { pluginId: "bookkor-novel", novelId: "6579" },
      target: { pluginId: "bookkor-novel", novelId: "6157" },
      status: "pending",
    });
    const sameProviderId = structuredClone(input);
    sameProviderId.targetWork.identity.novelId = "6579";
    sameProviderId.targetWork.metadata.identity.novelId = "6579";
    expect(() => parseWorkMigrationLineage(sameProviderId)).toThrow("source and target work identities");
  });

  it("accepts explicit deletion of a missing source body without inventing a target payload", () => {
    const input = lineage();
    input.mappings = [{ source: { ...input.mappings[0]!.source, available: false }, decision: "delete-source", target: null, targetInventory: null }];
    input.chapterDecisions[0] = { ...input.chapterDecisions[0]!, targetChapterPath: null, targetChapterNumber: null, targetMetadataVerified: false };
    expect(parseWorkMigrationLineage(input).mappings[0]).toMatchObject({ decision: "delete-source", target: null, source: { available: false } });
  });

  it("accepts metadata-only decisions and a legacy proof without claiming full decision coverage", () => {
    const metadataOnly = lineage();
    metadataOnly.mappings = [];
    expect(parseWorkMigrationLineage(metadataOnly).chapterDecisions).toEqual(metadataOnly.chapterDecisions);
    const legacy = lineage();
    legacy.fullDecisionCoverage = false;
    legacy.chapterDecisions = [];
    expect(parseWorkMigrationLineage(legacy).fullDecisionCoverage).toBe(false);
  });

  it("accepts lean replay mappings without targetInventory while validating targetInventory when present", () => {
    const input = lineage();
    const mapping = input.mappings[0]!;
    if (!mapping.target) throw new Error("Fixture needs a target");
    delete mapping.targetInventory;
    const parsed = parseWorkMigrationLineage(input);
    expect(parsed.mappings[0]!.targetInventory).toBeUndefined();
    expect(parsed.mappings[0]!.target).toEqual(mapping.target);

    const summary = parseWorkMigrationFeedSummary(input);
    expect(summary).toEqual({
      sequence: input.sequence,
      operationId: input.operationId,
      sourceWork: { id: input.sourceWork.id, revision: input.sourceWork.revision, identity: input.sourceWork.identity },
      targetWork: { id: input.targetWork.id, revision: input.targetWork.revision, identity: input.targetWork.identity },
      deletedSource: input.deletedSource,
      fullDecisionCoverage: true,
      active: true,
    });
    expect("mappings" in summary).toBe(false);
  });

  it("matches folder aliases by unambiguous chapter number and preserves body-only target inventories", () => {
    const input = lineage();
    const mapping = input.mappings[0]!;
    if (!mapping.target) throw new Error("Fixture needs a target");
    mapping.source.chapterPath = "norea-folder:1";
    mapping.target.chapterPath = "norea-folder:1";
    mapping.targetInventory!.expectedAssetKeys = null;
    expect(parseWorkMigrationLineage(input)).toEqual(input);
  });

  it("verifies omitted decision numbers from their exact package paths", () => {
    const input = lineage();
    input.chapterDecisions[0]!.sourceChapterNumber = null;
    input.chapterDecisions[0]!.targetChapterNumber = null;
    expect(parseWorkMigrationLineage(input)).toEqual(input);
  });

  it.each([
    ["missing source metadata", (value: WorkMigrationLineage) => { delete (value.sourceWork as Partial<typeof value.sourceWork>).metadata; }],
    ["wrong metadata identity", (value: WorkMigrationLineage) => { value.targetWork.metadata.identity.novelId = "other"; }],
    ["local identity", (value: WorkMigrationLineage) => { value.sourceWork.metadata.novel.isLocal = true; }],
    ["same source and target", (value: WorkMigrationLineage) => { value.targetWork = structuredClone(value.sourceWork); }],
    ["invalid operation", (value: WorkMigrationLineage) => { value.operationId = "../other"; }],
    ["invalid legacy operation", (value: WorkMigrationLineage) => { value.legacyOperationId = "../other"; }],
    ["invalid sequence", (value: WorkMigrationLineage) => { value.sequence = 1.5; }],
    ["retirement mismatch", (value: WorkMigrationLineage) => { value.deletedSource.revision = hash("f"); }],
    ["unavailable source body", (value: WorkMigrationLineage) => { value.mappings[0]!.source.available = false; }],
    ["incomplete target body", (value: WorkMigrationLineage) => { value.mappings[0]!.target!.complete = false; }],
    ["missing target body", (value: WorkMigrationLineage) => { value.mappings[0]!.targetInventory!.body = null; }],
    ["empty target body", (value: WorkMigrationLineage) => { value.mappings[0]!.targetInventory!.body!.bytes = 0; }],
    ["missing declared asset", (value: WorkMigrationLineage) => { value.mappings[0]!.targetInventory!.expectedAssetKeys = ["media/page.png"]; }],
    ["unsafe asset key", (value: WorkMigrationLineage) => { value.mappings[0]!.targetInventory!.expectedAssetKeys = ["media/../page.png"]; }],
    ["repeated source package", (value: WorkMigrationLineage) => { value.mappings.push(structuredClone(value.mappings[0]!)); }],
    ["path and number mismatch", (value: WorkMigrationLineage) => { value.chapterDecisions[0]!.sourceChapterNumber = "2"; }],
    ["invalid chapter number", (value: WorkMigrationLineage) => { value.mappings[0]!.source.chapterNumber = "NaN"; }],
    ["invalid path", (value: WorkMigrationLineage) => { value.chapterDecisions[0]!.sourceChapterPath = "\u0000/one"; }],
    ["invalid position", (value: WorkMigrationLineage) => { value.mappings[0]!.source.position = Number.NaN; }],
    ["wrong source metadata flag", (value: WorkMigrationLineage) => { value.chapterDecisions[0]!.sourceMetadataVerified = false; }],
    ["wrong target metadata flag", (value: WorkMigrationLineage) => { value.chapterDecisions[0]!.targetMetadataVerified = false; }],
    ["missing source metadata decision", (value: WorkMigrationLineage) => { value.sourceWork.metadata.chapters["2"] = "Second chapter"; }],
    ["missing package decision", (value: WorkMigrationLineage) => { value.chapterDecisions = []; }],
    ["mapping target differs", (value: WorkMigrationLineage) => { value.chapterDecisions[0]!.targetChapterPath = "/other"; value.chapterDecisions[0]!.targetChapterNumber = "2"; }],
    ["deleted decision has target number", (value: WorkMigrationLineage) => { value.chapterDecisions[0]!.targetChapterPath = null; }],
    ["deletion without full coverage", (value: WorkMigrationLineage) => {
      value.fullDecisionCoverage = false; value.chapterDecisions = [];
      value.mappings = [{ source: value.mappings[0]!.source, decision: "delete-source", target: null, targetInventory: null }];
    }],
    ["deletion contradicts selected target", (value: WorkMigrationLineage) => {
      value.mappings = [{ source: value.mappings[0]!.source, decision: "delete-source", target: null, targetInventory: null }];
    }],
  ] as const)("rejects %s before a local migration can apply", (_name, mutate) => {
    const input = lineage();
    mutate(input);
    expect(() => parseWorkMigrationLineage(input)).toThrow();
  });
});

describe("incoming migration events", () => {
  it("accepts a legacy operation binding backfilled after the immutable migration proof was first stored", () => {
    const first = incomingMigrationFromLineage(server, lineage());
    const legacyOperationId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const backfilled = incomingMigrationFromLineage(server, {
      ...lineage(), legacyOperationId,
    }, first);
    expect(backfilled).toMatchObject({
      operationId: first.operationId,
      status: "pending",
      lineage: { legacyOperationId },
    });
  });

  it("retains an explicit legacy operation binding through persistence and revocation", () => {
    const input = { ...lineage(), legacyOperationId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" };
    expect(parseWorkMigrationLineage(input)).toEqual(input);
    const previous = JSON.parse(JSON.stringify(incomingMigrationFromLineage(server, input))) as IncomingMigration;
    const revoked = incomingMigrationFromLineage(server, { ...input, sequence: 18, active: false }, previous);
    expect(revoked).toMatchObject({ status: "inactive", lineage: { legacyOperationId: input.legacyOperationId } });
    expect(() => incomingMigrationFromLineage(server, {
      ...input, sequence: 19, legacyOperationId: "99999999-bbbb-cccc-dddd-eeeeeeeeeeee",
    }, revoked)).toThrow("immutable lineage");
  });

  it("preserves completed receipts across identical replays and newer active events", () => {
    const completed = { ...incomingMigrationFromLineage(server + "/", lineage()), status: "completed" as const };
    expect(completed.serverUrl).toBe(server);
    expect(incomingMigrationFromLineage(server, lineage(), completed)).toEqual(completed);
    expect(incomingMigrationFromLineage(server, { ...lineage(), sequence: 18 }, completed)).toMatchObject({ sequence: 18, status: "completed" });
  });

  it("accepts revocation and ignores an older active event without reviving the source hold", () => {
    const completed = { ...incomingMigrationFromLineage(server, lineage()), status: "completed" as const };
    const inactive = incomingMigrationFromLineage(server, { ...lineage(), sequence: 18, active: false }, completed);
    expect(inactive).toMatchObject({ sequence: 18, status: "inactive", lineage: { active: false } });
    expect(incomingMigrationFromLineage(server, lineage(), inactive)).toEqual(inactive);
  });

  it("rejects an immutable rewrite and an active-state change without a new event", () => {
    const previous = incomingMigrationFromLineage(server, lineage());
    const changed = lineage();
    changed.targetWork.revision = hash("e");
    expect(() => incomingMigrationFromLineage(server, changed, previous)).toThrow("immutable lineage");
    expect(() => incomingMigrationFromLineage(server, { ...lineage(), active: false }, previous)).toThrow("new sequence");
    expect(() => incomingMigrationFromLineage("https://another.test", lineage(), previous)).toThrow("immutable lineage");
  });
});

describe("incoming migration receipts", () => {
  let sqlite: DatabaseSync;
  let db: Database;
  beforeEach(() => {
    sqlite = new DatabaseSync(":memory:");
    sqlite.exec("CREATE TABLE content_sync_cache(cache_key TEXT PRIMARY KEY NOT NULL,payload TEXT NOT NULL)");
    db = {
      select: async (query: string, values: unknown[] = []) => sqlite.prepare(query).all(
        Object.fromEntries(values.map((value, index) => ["$" + (index + 1), value])) as never),
      execute: async (query: string, values: unknown[] = []) => {
        const result = sqlite.prepare(query).run(Object.fromEntries(values.map((value, index) => ["$" + (index + 1), value])) as never);
        return { rowsAffected: Number(result.changes), lastInsertId: Number(result.lastInsertRowid) };
      },
    } as Database;
    vi.mocked(getDb).mockReset().mockResolvedValue(db);
    vi.mocked(runDatabaseTransaction).mockReset().mockImplementation(async run => {
      sqlite.exec("BEGIN IMMEDIATE");
      try { const result = await run(db); sqlite.exec("COMMIT"); return result; }
      catch (error) { sqlite.exec("ROLLBACK"); throw error; }
    });
  });
  afterEach(() => sqlite.close());

  it("partitions receipts and cursors by normalized server identity", async () => {
    const first = incomingMigrationFromLineage(server, lineage());
    const second = incomingMigrationFromLineage("https://another.test", { ...lineage(), sequence: 2 });
    await saveIncomingMigration(first);
    await saveIncomingMigration(second);
    expect(await listIncomingMigrations(server + "/")).toEqual([first]);
    expect(await listIncomingMigrations("https://another.test")).toEqual([second]);
    expect(await getIncomingMigrationCursor(server)).toBe(0);
    await saveIncomingMigrationCursor(server + "/", 17);
    await saveIncomingMigrationCursor("https://another.test", 2);
    await saveIncomingMigrationCursor(server, 5);
    expect(await getIncomingMigrationCursor(server)).toBe(17);
    expect(await getIncomingMigrationCursor("https://another.test/")).toBe(2);
  });

  it("commits receipts and cursor atomically per page and rolls both back when an event fails", async () => {
    const validLineage = lineage();
    const valid = incomingMigrationFromLineage(server, validLineage);
    const conflictingLineage = {
      ...lineage(),
      operationId: "22222222-2222-3333-4444-555555555555",
      sequence: 18,
    };
    const conflictingExisting = incomingMigrationFromLineage(server, conflictingLineage);
    await saveIncomingMigration(conflictingExisting);
    const rewrittenLineage: WorkMigrationLineage = {
      ...conflictingLineage,
      sequence: 19,
      targetWork: {
        ...conflictingLineage.targetWork,
        revision: hash("e"),
      },
    };
    await expect(rememberIncomingMigrationPage(server, [validLineage, rewrittenLineage], 19)).rejects.toThrow("immutable lineage");
    expect(await listIncomingMigrations(server)).toEqual([conflictingExisting]);
    expect(await getIncomingMigrationCursor(server)).toBe(0);
    await rememberIncomingMigrationPage(server, [validLineage], 17);
    expect(await listIncomingMigrations(server)).toEqual([valid, conflictingExisting]);
    expect(await getIncomingMigrationCursor(server)).toBe(17);
  });

  it("preserves completed work against a late failure and releases it after a newer inactive event", async () => {
    const pending = incomingMigrationFromLineage(server, lineage());
    const completed: IncomingMigration = { ...pending, status: "completed" };
    await saveIncomingMigration(pending);
    await saveIncomingMigration(completed);
    await saveIncomingMigration({ ...pending, status: "failed", error: "Late network failure" });
    expect(await listIncomingMigrations(server)).toEqual([]);
    expect(await listIncomingMigrations(server, true)).toEqual([completed]);
    const inactive = incomingMigrationFromLineage(server, { ...lineage(), sequence: 18, active: false }, completed);
    await saveIncomingMigration(inactive);
    await saveIncomingMigration(completed);
    expect(await listIncomingMigrations(server)).toEqual([]);
    expect(await listIncomingMigrations(server, true)).toEqual([inactive]);
  });

  it("rejects a changed proof without overwriting the durable receipt", async () => {
    const record = incomingMigrationFromLineage(server, lineage());
    await saveIncomingMigration(record);
    const changed = lineage();
    changed.targetWork.revision = hash("e");
    await expect(saveIncomingMigration(incomingMigrationFromLineage(server, changed))).rejects.toThrow("immutable lineage");
    expect(await listIncomingMigrations(server, true)).toEqual([record]);
  });

  it("compacts oversized legacy full-lineage receipts into compact summary receipts", async () => {
    const full = lineage();
    const record = incomingMigrationFromLineage(server, full);
    const key = INCOMING_MIGRATION_CACHE_PREFIX + JSON.stringify([server, full.operationId]);
    const legacy = {
      ...record,
      lineage: {
        ...full,
        targetWork: {
          ...full.targetWork,
          metadata: {
            ...full.targetWork.metadata,
            novel: { ...full.targetWork.metadata.novel, summary: "x".repeat(8192) },
          },
        },
      },
    };
    sqlite.prepare("INSERT INTO content_sync_cache VALUES(?,?)").run(key, JSON.stringify(legacy));
    expect(await compactIncomingMigrationReceipts(server)).toBe(1);
    const stored = sqlite.prepare("SELECT payload FROM content_sync_cache WHERE cache_key=?").get(key) as { payload: string };
    expect(stored.payload.length).toBeLessThan(1024);
    expect(await readIncomingMigration(server, full.operationId)).toEqual(record);
    expect(await compactIncomingMigrationReceipts(server)).toBe(0);
  });

  it("does not match another server whose URL only differs at a SQL wildcard", async () => {
    const first = incomingMigrationFromLineage("https://content.test/a_b", lineage());
    const second = incomingMigrationFromLineage("https://content.test/axb", lineage());
    await saveIncomingMigration(first);
    await saveIncomingMigration(second);
    expect(await listIncomingMigrations(first.serverUrl)).toEqual([first]);
  });

  it("fails closed when a cache key and payload describe different operations", async () => {
    const record = incomingMigrationFromLineage(server, lineage());
    const key = INCOMING_MIGRATION_CACHE_PREFIX + JSON.stringify([server, "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"]);
    sqlite.prepare("INSERT INTO content_sync_cache VALUES(?,?)").run(key, JSON.stringify(record));
    await expect(listIncomingMigrations(server)).rejects.toThrow("cache identity");
  });

  it("lists lightweight summaries without full mappings and reads individual full receipts on demand", async () => {
    const pending = incomingMigrationFromLineage(server, lineage());
    const completedOp = "22222222-2222-3333-4444-555555555555";
    const completed = {
      ...incomingMigrationFromLineage(server, { ...lineage(), operationId: completedOp, sequence: 18 }),
      status: "completed" as const,
    };
    await saveIncomingMigration(pending);
    await saveIncomingMigration(completed);

    const activeOnly = await listIncomingMigrationSummaries(server);
    expect(activeOnly).toHaveLength(1);
    expect(activeOnly[0]).toMatchObject({
      operationId: pending.operationId,
      status: "pending",
      lineage: {
        active: true,
        sourceWork: { id: pending.lineage.sourceWork.id, identity: pending.source },
        targetWork: { id: pending.lineage.targetWork.id, identity: pending.target },
      },
    });
    expect("mappings" in activeOnly[0]!.lineage).toBe(false);

    const allSummaries = await listIncomingMigrationSummaries(server, true);
    expect(allSummaries.map(item => item.operationId)).toEqual([pending.operationId, completedOp]);
    expect(await readIncomingMigration(server, completedOp)).toEqual(completed);
    expect(await readIncomingMigration(server, "33333333-2222-3333-4444-555555555555")).toBeNull();
  });

  it("rejects corrupt cursor payloads and invalid cursor values without silently resetting progress", async () => {
    sqlite.prepare("INSERT INTO content_sync_cache VALUES(?,?)").run("norea-content-incoming-migration-cursor:" + server,
      JSON.stringify({ version: 1, serverUrl: "https://wrong.test", cursor: 12 }));
    await expect(getIncomingMigrationCursor(server)).rejects.toThrow("cursor");
    await expect(saveIncomingMigrationCursor(server, -1)).rejects.toThrow("sequence");
  });
});

it("preserves an explicit source-body discard with a live reading-state target", () => {
  const input = lineage();
  input.chapterDecisions[0]!.discardSourceContent = true;
  input.mappings = [{ source: input.mappings[0]!.source, decision: "delete-source", target: null, targetInventory: null }];
  expect(parseWorkMigrationLineage(input).chapterDecisions[0]).toMatchObject({
    targetChapterPath: "/target/1", discardSourceContent: true,
  });
  delete input.chapterDecisions[0]!.discardSourceContent;
  expect(() => parseWorkMigrationLineage(input)).toThrow(/contradicts/);
});
