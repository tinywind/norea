import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { TestSqliteDatabase as Database } from "../test/sql/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
import { invoke } from "@tauri-apps/api/core";
import { getDb, getReadOnlyDb, runDatabaseTransaction, runExclusiveDatabaseOperation } from "../test/sql/client";
import { createUserStateIpcHandler } from "../test/mock-user-state-ipc";
import {
  acknowledgeUserStateOperationsInDb, applyLocalUserStateRetentionInDb, applyUserStateReadPageInDb, bindUserStateWorkspaceInDb,
  getUserStateLedgerStatusInDb, listUserStateConflictsInDb, listUserStateDeferredInDb, prepareUserStateOperationsInDb,
  pruneAcknowledgedUserStateOperationsInDb, rebindUserStateWorkspaceInDb, reconcileUserStateSnapshotInDb, resolveUserStateLedgerConflictInDb,
} from "../test/sql/user-state-ledger";
import {
  discardUserStateNotifications, markPrivateChapterProgressInDb, notifyUserStateCommitted,
  recordUserStateChangesInDb, stableCategoryIdInDb, subscribeUserStateChanges, waitForUserStateDeferredApply,
} from "../test/sql/user-state-core";
import { deferUserStateForNovelInDb, materializeUserStateRecordInDb, projectPendingUserStateInDb, refreshUnattemptedUserStateIdentitiesInDb } from "../test/sql/user-state-materialize";
import { reconcileImportedNovelIdentityInDb } from "../test/sql/novel-identity";
import { storedChapterPath } from "../test/user-state/stored-chapter";
import {
  acknowledgeUserStateOperations, applyUserStateReadPage, materializePendingUserState, recordUserResume, resumeUserStateAfterRestore, setUserStateActiveServer,
} from "./user-state";
import { applyNovelMergeInDb } from "./queries/novel-merge";
import { deleteLocalNovelRecords } from "./queries/content-deletion";
import { remapPendingUserStateInDb, remapUnattemptedChapterPathsInDb } from "../test/sql/user-state-migration";
import {
  canonicalUserStateJson, userStateEntityKey, type UserStateBinding, type UserStateEntity,
  type UserStateOperation, type UserStateRecord, type UserStateValue, type UserStateValueMap, type UserStateWorkReference,
} from "../lib/user-state/types";
import { clearNovelHistory, setChapterBookmark, setChaptersReadState, setNovelsReadState, setRelativeChaptersReadState, restoreChapterReadStates, updateChapterProgress, upsertSourceChapters } from "./queries/chapter";
import { setNovelInLibrary } from "./queries/novel";
import { deleteCategory, insertCategory, setNovelCategories, updateCategory } from "./queries/category";
import { clearLibraryMembership, clearReadingProgress, clearUpdatesTab } from "./queries/maintenance";
import { setChapterComposition } from "../test/sql/chapter-composition";
import type { ChapterCompositionV1 } from "../lib/chapter-composition";

interface Fixture { sql: DatabaseSync; db: Database; queue: Promise<unknown> }
const fixtures: Fixture[] = [];
let active: Fixture;
const binding: UserStateBinding = { serverUrl: "https://state.example", workspaceId: "workspace-1", epoch: "epoch-1" };
const work: UserStateWorkReference = { pluginId: "source", sourceNovelId: "book", novelPath: "/book", name: "Book" };
const reading: UserStateEntity = { kind: "reading", work, chapter: { chapterPath: "/chapter/1", name: "One" } };
const readingValue = (progress: number): UserStateValueMap["reading"] => ({ progress, readAt: null });
function fixture(): Fixture {
  const sql = new DatabaseSync(":memory:");
  sql.exec("PRAGMA foreign_keys=ON");
  for (const match of readFileSync("src-tauri/src/database.rs", "utf8").matchAll(/version:\s*(\d+),\s*description:[\s\S]*?sql:\s*include_str!\("([^"]+)"\)/g)) {
    sql.exec(readFileSync("src-tauri/src/" + match[2], "utf8"));
  }
  const params = (values: unknown[]) => Object.fromEntries(values.map((value, index) => ["$" + (index + 1), value]));
  const db = {
    select: async (query: string, values: unknown[] = []) => sql.prepare(query).all(params(values) as never),
    execute: async (query: string, values: unknown[] = []) => {
      const result = sql.prepare(query).run(params(values) as never);
      return { rowsAffected: Number(result.changes), lastInsertId: Number(result.lastInsertRowid) };
    },
  } as Database;
  const result: Fixture = { sql, db, queue: Promise.resolve() }; fixtures.push(result); return result;
}
function addWork(target: Fixture, id = 1, chapterId = 11, reference = work): void {
  target.sql.prepare("INSERT INTO novel(id,plugin_id,source_novel_id,path,name) VALUES(?,?,?,?,?)").run(id, reference.pluginId, reference.sourceNovelId, reference.novelPath, reference.name);
  target.sql.prepare("INSERT INTO chapter(id,novel_id,path,name,chapter_number,position) VALUES(?,?,'/chapter/1','One','1',1)").run(chapterId, id);
}
async function tx<T>(target: Fixture, run: (db: Database) => Promise<T>): Promise<T> {
  const next = target.queue.catch(() => undefined).then(async () => {
    target.sql.exec("BEGIN IMMEDIATE");
    try { const result = await run(target.db); target.sql.exec("COMMIT"); notifyUserStateCommitted(target.db); return result; }
    catch (error) { target.sql.exec("ROLLBACK"); discardUserStateNotifications(target.db); throw error; }
  });
  target.queue = next;
  return next;
}
function shared(entity: UserStateEntity, value: UserStateValue, revision: number, operationId = "remote-" + revision): UserStateRecord {
  return { entity, value, revision, operationId, updatedAt: revision, deviceId: "other-device", deviceName: "Other device" };
}
async function bind(target = active): Promise<void> { await tx(target, db => bindUserStateWorkspaceInDb(db, binding)); }
async function capture(value: UserStateValue, entity = reading, target = active): Promise<void> {
  await tx(target, db => recordUserStateChangesInDb(db, [{ entity, value }]));
}
async function prepare(target = active): Promise<UserStateOperation[]> { return tx(target, db => prepareUserStateOperationsInDb(db, binding)); }
async function ack(operation: UserStateOperation, revision: number, target = active): Promise<void> {
  await tx(target, db => acknowledgeUserStateOperationsInDb(db, binding, [{ operationId: operation.operationId, status: "applied",
    current: shared(operation.entity, operation.value, revision, operation.operationId) }]));
}
beforeEach(() => {
  active = fixture(); addWork(active);
  vi.mocked(getDb).mockImplementation(async () => active.db);
  vi.mocked(getReadOnlyDb).mockImplementation(async () => active.db);
  vi.mocked(runDatabaseTransaction).mockImplementation(run => tx(active, run));
  vi.mocked(runExclusiveDatabaseOperation).mockImplementation(async run => run(active.db));
  const ipc = createUserStateIpcHandler({
    getDb: () => getDb(),
    runTransaction: (run, remoteContentSync) => runDatabaseTransaction(run, remoteContentSync),
    runExclusive: run => runExclusiveDatabaseOperation(run, { publishMetadata: false }),
  });
  vi.mocked(invoke).mockImplementation(async (command: string, args?: unknown) => {
    const handled = await ipc.handle(command, (args as Record<string, unknown>) ?? {});
    if (handled.handled) return handled.result as never;
    throw new Error(`Unexpected IPC command in user-state.test.ts: ${command}`);
  });
  setUserStateActiveServer(binding.serverUrl);
});
afterEach(async () => { setUserStateActiveServer(null); await waitForUserStateDeferredApply(); while (fixtures.length) fixtures.pop()!.sql.close(); });

describe("durable personal-state ledger", () => {
  it("looks up incoming records by both namespace and entity key", async () => {
    await bind();
    const select = vi.spyOn(active.db, "select");
    await applyUserStateReadPage(binding, {
      version: 1, workspaceId: binding.workspaceId, epoch: binding.epoch,
      headRevision: 1, through: 1, nextCursor: 1, hasMore: false,
      records: [shared(reading, readingValue(87), 1)],
    });
    await waitForUserStateDeferredApply();
    const lookups = select.mock.calls.filter(([query]) => query.includes("r.entity_key AS entityKey") && query.includes("json_each($2)"));
    expect(lookups.length).toBeGreaterThanOrEqual(1);
    for (const [query, values = []] of lookups) {
      const plan = active.sql.prepare("EXPLAIN QUERY PLAN " + query).all(
        Object.fromEntries(values.map((value, index) => ["$" + (index + 1), value])) as never);
      expect(plan.some(row => String(row.detail).includes("namespace=? AND entity_key=?"))).toBe(true);
    }
  });

  it("accepts pre-link reading and category edits only as soft seeds while keeping library membership device-local", async () => {
    const library: UserStateEntity = { kind: "library", work };
    const resume: UserStateEntity = { kind: "resume", work };
    const category: UserStateEntity = { kind: "category", categoryId: "local-prelink" };
    const membership: UserStateEntity = { kind: "membership", work, categoryId: "local-prelink" };
    active.sql.exec("INSERT INTO category(id,name,sort,is_system) VALUES(80,'Pinned',1,0)");
    active.sql.exec("INSERT INTO user_state_category(category_id,local_id) VALUES('local-prelink',80)");
    active.sql.exec("INSERT INTO novel_category(novel_id,category_id) VALUES(1,80)");
    active.sql.exec("UPDATE novel SET in_library=1; UPDATE chapter SET progress=100");
    await tx(active, db => recordUserStateChangesInDb(db, [
      { entity: reading, value: readingValue(100) },
      { entity: library, value: { inLibrary: true, addedAt: 20 } },
      { entity: resume, value: { chapter: reading.chapter, anchor: null, openedAt: 20 } },
      { entity: category, value: { name: "Pinned", sort: 1, deleted: false } },
      { entity: membership, value: { included: true } },
    ]));
    await bind();
    const baseline = await prepare();
    expect(baseline).toHaveLength(4);
    expect(baseline.some(item => item.entity.kind === "library")).toBe(false);
    expect(baseline.every(item => item.seed === true && item.baseRevision === 0)).toBe(true);
    const remote = [
      shared(category, { name: "Pinned", sort: 1, deleted: true }, 1),
      shared(library, { inLibrary: false, addedAt: null }, 2),
      shared(membership, { included: false }, 3),
      shared(reading, readingValue(0), 4),
      shared(resume, { chapter: null, anchor: null, openedAt: null }, 5),
    ];
    await applyUserStateReadPage(binding, {
      version: 1, workspaceId: binding.workspaceId, epoch: binding.epoch,
      headRevision: 5, through: 5, nextCursor: 5, hasMore: false, records: remote,
    });
    await waitForUserStateDeferredApply();
    expect(active.sql.prepare("SELECT progress FROM chapter WHERE id=11").get()).toEqual({ progress: 0 });
    expect(active.sql.prepare("SELECT in_library FROM novel WHERE id=1").get()).toEqual({ in_library: 1 });
    expect(active.sql.prepare("SELECT COUNT(*) count FROM category WHERE id=80").get()).toEqual({ count: 0 });
    await tx(active, db => acknowledgeUserStateOperationsInDb(db, binding, baseline.map(operation => ({
      operationId: operation.operationId, status: "seed-skipped" as const,
      current: remote.find(row => userStateEntityKey(row.entity) === userStateEntityKey(operation.entity))!,
    }))));
    expect(await prepare()).toEqual([]);
    expect(active.sql.prepare("SELECT cursor FROM user_state_workspace").get()).toEqual({ cursor: 5 });
  });

  it("keeps the first actual command after binding explicit even when a pre-link baseline is unsent", async () => {
    await capture(readingValue(100));
    await bind();
    await capture(readingValue(0));
    const [operation] = await prepare();
    expect(operation.seed).toBeUndefined();
    expect(operation.baseRevision).toBe(0);
    expect(operation.value).toEqual(readingValue(0));
  });

  it("keeps genuine offline edits explicit after an acknowledged workspace sync", async () => {
    await bind();
    await applyUserStateReadPage(binding, {
      version: 1, workspaceId: binding.workspaceId, epoch: binding.epoch,
      headRevision: 1, through: 1, nextCursor: 1, hasMore: false,
      records: [shared(reading, readingValue(40), 1)],
    });
    await waitForUserStateDeferredApply();
    await setChaptersReadState([11], false);
    await applyUserStateReadPage(binding, {
      version: 1, workspaceId: binding.workspaceId, epoch: binding.epoch,
      headRevision: 2, through: 2, nextCursor: 2, hasMore: false,
      records: [shared(reading, readingValue(20), 2)],
    });
    await waitForUserStateDeferredApply();
    expect(await getUserStateLedgerStatusInDb(active.db, binding)).toMatchObject({
      pending: 1, projectionPending: 0, projectionFailed: 0,
    });
    const [operation] = await prepare();
    expect(operation.seed).toBeUndefined();
    expect(operation.value).toMatchObject({ progress: 100 });
    expect(operation.baseRevision).toBe(1);
    expect(active.sql.prepare("SELECT progress FROM chapter WHERE id=11").get()).toEqual({ progress: 100 });
  });

  it("parks a received chapter with no local content and reprojects when the work appears", async () => {
    await bind();
    const other = { ...work, sourceNovelId: "not-installed", novelPath: "/not-installed" };
    const entity: UserStateEntity = { kind: "reading", work: other, chapter: reading.chapter };
    await applyUserStateReadPage(binding, {
      version: 1, workspaceId: binding.workspaceId, epoch: binding.epoch,
      headRevision: 1, through: 1, nextCursor: 1, hasMore: false,
      records: [shared(entity, readingValue(74), 1)],
    });
    await waitForUserStateDeferredApply();
    const first = await getUserStateLedgerStatusInDb(active.db, binding);
    expect(first).toMatchObject({ projectionPending: 0, projectionFailed: 0 });
    expect(active.sql.prepare("SELECT applied_revision,deferred_reason FROM user_state_record").get())
      .toEqual({ applied_revision: 1, deferred_reason: "missing-work" });
    addWork(active, 3, 33, other);
    await tx(active, db => deferUserStateForNovelInDb(db, 3));
    await waitForUserStateDeferredApply();
    expect(active.sql.prepare("SELECT progress FROM chapter WHERE id=33").get()).toEqual({ progress: 74 });
    expect(await getUserStateLedgerStatusInDb(active.db, binding)).toMatchObject({
      projectionPending: 0, projectionFailed: 0,
    });
  });

  it("surfaces a local projection error without discarding the received record or an outbound edit", async () => {
    await bind();
    await capture({ bookmarked: true }, { kind: "bookmark", work, chapter: reading.chapter });
    active.sql.exec("CREATE TRIGGER fail_projection BEFORE UPDATE OF progress ON chapter BEGIN SELECT RAISE(ABORT,'injected projection failure'); END");
    await applyUserStateReadPage(binding, {
      version: 1, workspaceId: binding.workspaceId, epoch: binding.epoch,
      headRevision: 1, through: 1, nextCursor: 1, hasMore: false,
      records: [shared(reading, readingValue(87), 1)],
    });
    await waitForUserStateDeferredApply();
    const failed = await getUserStateLedgerStatusInDb(active.db, binding);
    expect(failed).toMatchObject({ pending: 1, projectionPending: 0, projectionFailed: 1 });
    expect(active.sql.prepare("SELECT revision,applied_revision,deferred_reason FROM user_state_record").get())
      .toEqual({ revision: 1, applied_revision: 0, deferred_reason: "projection-error" });
    active.sql.exec("DROP TRIGGER fail_projection");
    await materializePendingUserState(binding);
    await waitForUserStateDeferredApply();
    expect(active.sql.prepare("SELECT progress FROM chapter WHERE id=11").get()).toEqual({ progress: 87 });
    expect(await getUserStateLedgerStatusInDb(active.db, binding)).toMatchObject({
      pending: 1, projectionPending: 0, projectionFailed: 0,
    });
  });

  it("clears legacy CAS conflicts on bind so the latest explicit intent can retry", async () => {
    await bind();
    await capture(readingValue(42));
    const key = userStateEntityKey(reading);
    active.sql.prepare("INSERT INTO user_state_conflict(id,namespace,entity_key,reason) VALUES('old-conflict',?,?,?)")
      .run('["https://state.example","workspace-1","epoch-1"]', key, "revision-mismatch");
    expect(await prepare()).toEqual([]);

    await bind();

    expect(active.sql.prepare("SELECT COUNT(*) AS count FROM user_state_conflict").get()).toEqual({ count: 0 });
    const [operation] = await prepare();
    expect(operation.entity).toEqual(reading);
    expect(operation.value).toEqual(readingValue(42));
  });

  it("uses stable identities when two devices have colliding local integer IDs", async () => {
    const recipient = fixture();
    addWork(recipient, 1, 11, { ...work, sourceNovelId: "unrelated", novelPath: "/other" });
    addWork(recipient, 99, 88, { ...work, sourceNovelId: "BOOK", novelPath: "/redirected" });
    await bind(); await capture(readingValue(73)); const [operation] = await prepare();
    await bind(recipient); active = recipient;
    await applyUserStateReadPage(binding, { version: 1, workspaceId: binding.workspaceId, epoch: binding.epoch,
      headRevision: 1, through: 1, nextCursor: 1, hasMore: false, records: [shared(operation.entity, operation.value, 1)] });
    expect(recipient.sql.prepare("SELECT id,progress FROM chapter ORDER BY id").all()).toEqual([{ id: 11, progress: 0 }, { id: 88, progress: 0 }]);
    await waitForUserStateDeferredApply();
    expect(recipient.sql.prepare("SELECT id,progress FROM chapter ORDER BY id").all()).toEqual([{ id: 11, progress: 0 }, { id: 88, progress: 73 }]);
    expect(recipient.sql.prepare("SELECT count(*) AS count FROM user_state_intent").get()).toEqual({ count: 0 });
  });

  it("does not lose a projection request that arrives while the background runner is active", async () => {
    await bind();
    active.sql.exec("INSERT INTO chapter(id,novel_id,path,name,chapter_number,position) VALUES(12,1,'/chapter/2','Two','2',2)");
    const secondEntity: UserStateEntity = { kind: "reading", work, chapter: { chapterPath: "/chapter/2", name: "Two" } };
    await applyUserStateReadPage(binding, { version: 1, workspaceId: binding.workspaceId, epoch: binding.epoch,
      headRevision: 1, through: 1, nextCursor: 1, hasMore: false, records: [shared(reading, readingValue(31), 1)] });
    await applyUserStateReadPage(binding, { version: 1, workspaceId: binding.workspaceId, epoch: binding.epoch,
      headRevision: 2, through: 2, nextCursor: 2, hasMore: false, records: [shared(secondEntity, readingValue(47), 2)] });
    await waitForUserStateDeferredApply();
    expect(active.sql.prepare("SELECT id,progress FROM chapter WHERE id IN (11,12) ORDER BY id").all())
      .toEqual([{ id: 11, progress: 31 }, { id: 12, progress: 47 }]);
  });

  it("stores five thousand received records with a bounded number of SQLite bridge calls", async () => {
    await bind();
    let selects = 0, executes = 0;
    const counted = {
      select: async (query: string, values: unknown[] = []) => { selects++; return active.db.select(query, values); },
      execute: async (query: string, values: unknown[] = []) => { executes++; return active.db.execute(query, values); },
    } as Database;
    const records = Array.from({ length: 5000 }, (_, index) => shared(
      { kind: "category", categoryId: "received-" + index },
      { name: "Received " + index, sort: index, deleted: false },
      index + 1,
    ));
    await applyUserStateReadPageInDb(counted, binding, {
      version: 1, workspaceId: binding.workspaceId, epoch: binding.epoch,
      headRevision: records.length, through: records.length, nextCursor: records.length, hasMore: false, records,
    });
    expect(active.sql.prepare("SELECT COUNT(*) AS count FROM user_state_record").get()).toEqual({ count: 5000 });
    expect(selects).toBeLessThan(10);
    expect(executes).toBeLessThan(10);
  });

  it("migrates a current-snapshot workspace into the delta outbox exactly once", async () => {
    const namespace = canonicalUserStateJson([binding.serverUrl, binding.workspaceId, binding.epoch]);
    active.sql.prepare("INSERT INTO user_state_workspace(server_url,namespace,workspace_id,epoch) VALUES(?,?,?,?)")
      .run(binding.serverUrl, namespace, binding.workspaceId, binding.epoch);
    active.sql.exec("UPDATE chapter SET bookmark=1,progress=64,read_at=10");
    await bind();
    const first = await prepare();
    expect(first.map(operation => operation.entity.kind).sort()).toEqual(["bookmark", "reading", "resume"]);
    expect(first.every(operation => operation.seed && operation.baseRevision === 0)).toBe(true);
    const before = active.sql.prepare("SELECT sequence,entity_key FROM user_state_intent ORDER BY sequence").all();
    await bind();
    expect(active.sql.prepare("SELECT sequence,entity_key FROM user_state_intent ORDER BY sequence").all()).toEqual(before);
    expect(active.sql.prepare("SELECT COUNT(*) AS count FROM content_sync_cache WHERE cache_key=?")
      .get("user-state-delta-ready:" + namespace)).toEqual({ count: 1 });
  });

  it("seeds only positive state and never fabricates default resets", async () => {
    await bind();
    expect(await prepare()).toEqual([]);
    active.sql.exec("UPDATE chapter SET bookmark=1,progress=100,read_at=10");
    const second = { ...binding, serverUrl: "https://second.example" };
    await tx(active, db => bindUserStateWorkspaceInDb(db, second));
    const operations = await tx(active, db => prepareUserStateOperationsInDb(db, second));
    expect(operations.map(operation => operation.entity.kind).sort()).toEqual(["bookmark", "reading", "resume"]);
    expect(operations.every(operation => operation.seed && operation.baseRevision === 0)).toBe(true);
  });

  it("prepares every pending operation that fits the byte budget instead of stopping at 200 items", async () => {
    await bind();
    const entries = Array.from({ length: 1681 }, (_, index) => ({
      entity: { kind: "category" as const, categoryId: "bulk-" + index },
      value: { name: "Bulk " + index, sort: index, deleted: false },
    }));
    await tx(active, db => recordUserStateChangesInDb(db, entries));
    const operations = await prepareUserStateOperationsInDb(active.db, binding, { maxBytes: 30 * 1024 * 1024 });
    expect(operations).toHaveLength(1681);
  });

  it("acknowledges 1681 receipts with bounded SQLite bridge calls", async () => {
    await bind();
    const entries = Array.from({ length: 1681 }, (_, index) => ({
      entity: { kind: "reading" as const, work, chapter: { chapterPath: "/bulk/" + index, name: "Bulk " + index } },
      value: readingValue(index % 101),
    }));
    await tx(active, db => recordUserStateChangesInDb(db, entries));
    const operations = await tx(active, db => prepareUserStateOperationsInDb(db, binding, { maxBytes: 30 * 1024 * 1024 }));
    expect(operations).toHaveLength(1681);
    const results = operations.map((operation, index) => ({
      operationId: operation.operationId, status: "applied" as const,
      current: shared(operation.entity, operation.value, index + 1, operation.operationId),
    }));
    let selects = 0, executes = 0;
    const counted = {
      select: async (query: string, values: unknown[] = []) => { selects++; return active.db.select(query, values); },
      execute: async (query: string, values: unknown[] = []) => { executes++; return active.db.execute(query, values); },
    } as Database;
    await acknowledgeUserStateOperationsInDb(counted, binding, results);
    expect(active.sql.prepare("SELECT COUNT(*) AS count FROM user_state_operation WHERE status='acknowledged'").get())
      .toEqual({ count: 1681 });
    expect(active.sql.prepare("SELECT COUNT(*) AS count FROM user_state_progress WHERE acknowledged_sequence=local_sequence").get())
      .toEqual({ count: 1681 });
    expect(selects).toBeLessThan(12);
    expect(executes).toBeLessThan(12);
  }, 15_000);

  it("applies a large server receipt set in separate local exclusive chunks without changing bulk network semantics", async () => {
    await bind();
    const entries = Array.from({ length: 385 }, (_, index) => ({
      entity: { kind: "reading" as const, work, chapter: { chapterPath: "/local-ack/" + index, name: "Local ACK " + index } },
      value: readingValue(index % 101),
    }));
    await tx(active, db => recordUserStateChangesInDb(db, entries));
    const operations = await tx(active, db => prepareUserStateOperationsInDb(db, binding, { maxBytes: 30 * 1024 * 1024 }));
    const results = operations.map((operation, index) => ({
      operationId: operation.operationId, status: "applied" as const,
      current: shared(operation.entity, operation.value, index + 1, operation.operationId),
    }));
    const exclusive = vi.mocked(runExclusiveDatabaseOperation);
    exclusive.mockClear();

    await acknowledgeUserStateOperations(binding, results);

    expect(exclusive).toHaveBeenCalledTimes(4);
    expect(active.sql.prepare("SELECT COUNT(*) AS count FROM user_state_progress WHERE acknowledged_sequence=local_sequence").get())
      .toEqual({ count: 385 });
    expect(active.sql.prepare("SELECT COUNT(*) AS count FROM user_state_operation WHERE status='acknowledged'").get())
      .toEqual({ count: 385 });
  });

  it("replays a matching stored receipt to finish progress after an interrupted acknowledgement", async () => {
    await bind(); await capture(readingValue(61));
    const [operation] = await prepare();
    const result = {
      operationId: operation.operationId, status: "applied" as const,
      current: shared(operation.entity, operation.value, 7, operation.operationId),
    };
    active.sql.prepare("UPDATE user_state_operation SET status='acknowledged',receipt=? WHERE operation_id=?")
      .run(canonicalUserStateJson(result), operation.operationId);
    expect(active.sql.prepare("SELECT acknowledged_sequence,local_sequence FROM user_state_progress").get())
      .toEqual({ acknowledged_sequence: 0, local_sequence: 1 });

    await acknowledgeUserStateOperationsInDb(active.db, binding, [result]);

    expect(active.sql.prepare("SELECT status,receipt IS NOT NULL AS hasReceipt FROM user_state_operation").get())
      .toEqual({ status: "acknowledged", hasReceipt: 1 });
    expect(active.sql.prepare("SELECT acknowledged_sequence,local_sequence FROM user_state_progress").get())
      .toEqual({ acknowledged_sequence: 1, local_sequence: 1 });
    expect((await prepareUserStateOperationsInDb(active.db, binding))).toEqual([]);
  });

  it("marks equivalent acknowledgements as already projected so the following pull does not rewrite local state", async () => {
    await bind(); await capture(readingValue(61));
    const [operation] = await prepare();
    await ack(operation, 7);
    expect(active.sql.prepare("SELECT revision,applied_revision FROM user_state_record").get())
      .toEqual({ revision: 7, applied_revision: 7 });
    active.sql.prepare("UPDATE chapter SET progress=62 WHERE id=11").run();
    await applyUserStateReadPage(binding, { version: 1, workspaceId: binding.workspaceId, epoch: binding.epoch,
      headRevision: 7, through: 7, nextCursor: 7, hasMore: false,
      records: [shared(operation.entity, operation.value, 7, operation.operationId)] });
    expect(active.sql.prepare("SELECT progress FROM chapter WHERE id=11").get()).toEqual({ progress: 62 });
  });

  it("freezes attempted bytes across retries and preserves a newer edit while acknowledging its ancestor", async () => {
    await bind(); await capture(readingValue(60));
    const [first] = await prepare();
    await capture(readingValue(0));
    expect(canonicalUserStateJson(await prepare())).toBe(canonicalUserStateJson([first]));
    await ack(first, 1);
    const [second] = await prepare();
    expect(second.operationId).not.toBe(first.operationId);
    expect(second.baseRevision).toBe(1);
    expect(second.value).toEqual(readingValue(0));
    const attempted = active.sql.prepare("SELECT payload FROM user_state_operation WHERE operation_id=?").get(first.operationId) as { payload: string };
    expect(attempted.payload).toBe(canonicalUserStateJson(first));
  });

  it("does not rebase a newer edit onto a competing record observed before an old receipt", async () => {
    await bind(); await capture(readingValue(60)); const [first] = await prepare();
    await capture(readingValue(0));
    await tx(active, db => applyUserStateReadPageInDb(db, binding, { version: 1, workspaceId: binding.workspaceId, epoch: binding.epoch,
      headRevision: 2, through: 2, nextCursor: 2, hasMore: false, records: [shared(reading, readingValue(90), 2)] }));
    await ack(first, 1);
    const [second] = await prepare();
    expect(second.baseRevision).toBe(0);
    expect(second.value).toEqual(readingValue(0));
  });

  it("keeps read records and the frozen cursor boundary in one rollback-safe transaction", async () => {
    await bind();
    await tx(active, db => applyUserStateReadPageInDb(db, binding, { version: 1, workspaceId: binding.workspaceId, epoch: binding.epoch,
      headRevision: 3, through: 3, nextCursor: 1, hasMore: true, records: [shared(reading, readingValue(10), 1)] }));
    await expect(tx(active, db => applyUserStateReadPageInDb(db, binding, { version: 1, workspaceId: binding.workspaceId, epoch: binding.epoch,
      headRevision: 4, through: 4, nextCursor: 4, hasMore: false, records: [shared(reading, readingValue(20), 4)] }))).rejects.toThrow(/cursor/);
    expect(active.sql.prepare("SELECT cursor,read_through FROM user_state_workspace").get()).toEqual({ cursor: 1, read_through: 3 });
    expect(active.sql.prepare("SELECT revision FROM user_state_record").get()).toEqual({ revision: 1 });
    await expect(tx(active, db => bindUserStateWorkspaceInDb(db, { ...binding, epoch: "replaced-epoch" }))).rejects.toThrow(/workspace changed/);
  });

  it("retains conflicting values and rejects a stale conflict resolution after another local edit", async () => {
    await bind(); await capture(readingValue(0)); const [operation] = await prepare();
    await tx(active, db => acknowledgeUserStateOperationsInDb(db, binding, [{ operationId: operation.operationId,
      status: "conflict", current: shared(reading, readingValue(100), 8), reason: "revision-mismatch" }]));
    const [conflict] = await listUserStateConflictsInDb(active.db, binding);
    await capture(readingValue(20));
    await expect(tx(active, db => resolveUserStateLedgerConflictInDb(db, binding, { id: conflict.id, version: conflict.version, choice: "shared" }))).rejects.toThrow(/conflict changed/);
    const [current] = await listUserStateConflictsInDb(active.db, binding);
    await tx(active, db => resolveUserStateLedgerConflictInDb(db, binding, { id: current.id, version: current.version, choice: "local" }));
    const [next] = await prepare();
    expect(next.baseRevision).toBe(8); expect(next.value).toEqual(readingValue(20));
  });

  it("publishes unresolved work and recovered chapter identities only when the server advertises opaque retention", async () => {
    await bind();
    const opaqueWork = { ...work, sourceNovelId: null };
    const opaqueReading: UserStateEntity = {
      kind: "reading", work: opaqueWork, chapter: { chapterPath: "norea-folder:1", name: "Recovered one" },
    };
    const opaqueResume: UserStateEntity = { kind: "resume", work: opaqueWork };
    await tx(active, db => recordUserStateChangesInDb(db, [
      { entity: opaqueReading, value: readingValue(63) },
      { entity: opaqueResume, value: { chapter: { chapterPath: "local-folder:7", name: "Recovered local" }, anchor: null, openedAt: 77 } },
    ]));
    expect(await prepare()).toEqual([]);
    const operations = await tx(active, db => prepareUserStateOperationsInDb(db, binding, { allowOpaqueIdentity: true }));
    expect(operations).toHaveLength(2);
    expect(operations).toEqual(expect.arrayContaining([
      expect.objectContaining({ entity: opaqueReading, value: readingValue(63) }),
      expect.objectContaining({ entity: opaqueResume, value: { chapter: { chapterPath: "local-folder:7", name: "Recovered local" }, anchor: null, openedAt: 77 } }),
    ]));
  });

  it("projects an opaque work only through the same plugin and exact work path", async () => {
    active.sql.exec("UPDATE novel SET source_novel_id=NULL WHERE id=1");
    await bind();
    const opaqueWork = { ...work, sourceNovelId: null };
    const opaque: UserStateEntity = { kind: "reading", work: opaqueWork, chapter: { chapterPath: "/chapter/1", name: "One" } };
    await applyUserStateReadPage(binding, { version: 1, workspaceId: binding.workspaceId, epoch: binding.epoch,
      headRevision: 1, through: 1, nextCursor: 1, hasMore: false, records: [shared(opaque, readingValue(54), 1)] });
    await waitForUserStateDeferredApply();
    expect(active.sql.prepare("SELECT progress FROM chapter WHERE id=11").get()).toEqual({ progress: 54 });
  });

  it("never creates a content row from a shared library record, even with a resolved source ID", async () => {
    await bind();
    active.sql.exec("DELETE FROM chapter; DELETE FROM novel");
    await applyUserStateReadPage(binding, { version: 1, workspaceId: binding.workspaceId, epoch: binding.epoch,
      headRevision: 1, through: 1, nextCursor: 1, hasMore: false,
      records: [shared({ kind: "library", work }, { inLibrary: true, addedAt: 3 }, 1)] });
    await waitForUserStateDeferredApply();
    expect(active.sql.prepare("SELECT COUNT(*) AS count FROM novel").get()).toEqual({ count: 0 });
    expect(active.sql.prepare("SELECT revision,applied_revision FROM user_state_record").get()).toEqual({ revision: 1, applied_revision: 1 });
  });

  it("stores opaque library and recovered-chapter state without inventing missing content or matching by number", async () => {
    await bind();
    active.sql.exec("DELETE FROM chapter; DELETE FROM novel");
    const opaqueWork = { ...work, sourceNovelId: null };
    const library: UserStateEntity = { kind: "library", work: opaqueWork };
    await applyUserStateReadPage(binding, { version: 1, workspaceId: binding.workspaceId, epoch: binding.epoch,
      headRevision: 1, through: 1, nextCursor: 1, hasMore: false,
      records: [shared(library, { inLibrary: true, addedAt: 3 }, 1)] });
    await waitForUserStateDeferredApply();
    expect(active.sql.prepare("SELECT COUNT(*) AS count FROM novel").get()).toEqual({ count: 0 });
    expect(active.sql.prepare("SELECT revision,applied_revision FROM user_state_record").get()).toEqual({ revision: 1, applied_revision: 1 });

    addWork(active, 1, 11, work);
    active.sql.exec("UPDATE chapter SET path='norea-folder:1'");
    const recovered: UserStateEntity = { kind: "reading", work, chapter: { chapterPath: "norea-folder:1", name: "Recovered" } };
    await applyUserStateReadPage(binding, { version: 1, workspaceId: binding.workspaceId, epoch: binding.epoch,
      headRevision: 2, through: 2, nextCursor: 2, hasMore: false,
      records: [shared(recovered, readingValue(88), 2)] });
    await waitForUserStateDeferredApply();
    expect(active.sql.prepare("SELECT progress FROM chapter WHERE id=11").get()).toEqual({ progress: 0 });
    expect(active.sql.prepare("SELECT revision,applied_revision FROM user_state_record WHERE revision=2").get()).toEqual({ revision: 2, applied_revision: 2 });
  });

  it("holds unknown work identity without attempting it, then resolves only the exact imported work", async () => {
    active.sql.exec("UPDATE novel SET source_novel_id=NULL");
    await bind(); await setChapterBookmark(11, true);
    expect(await prepare()).toEqual([]);
    expect(await listUserStateDeferredInDb(active.db, binding)).toEqual([expect.objectContaining({ reason: "missing-work-identity" })]);
    active.sql.exec("UPDATE novel SET source_novel_id='book'");
    await tx(active, refreshUnattemptedUserStateIdentitiesInDb);
    const [operation] = await prepare();
    expect(operation.entity).toMatchObject({ kind: "bookmark", work: { sourceNovelId: "book" } });
  });

  it("stores shared state independently of missing content, then projects only after that content changes", async () => {
    active.sql.exec("DELETE FROM chapter"); await bind();
    await applyUserStateReadPage(binding, { version: 1, workspaceId: binding.workspaceId, epoch: binding.epoch,
      headRevision: 1, through: 1, nextCursor: 1, hasMore: false, records: [shared(reading, readingValue(87), 1)] });
    await waitForUserStateDeferredApply();
    expect(await listUserStateDeferredInDb(active.db, binding)).toEqual([]);
    expect(active.sql.prepare("SELECT revision,applied_revision,payload FROM user_state_record").get()).toMatchObject({
      revision: 1, applied_revision: 1,
    });
    active.sql.exec("INSERT INTO chapter(id,novel_id,path,name,chapter_number,position) VALUES(44,1,'/chapter/1','One','1',1)");
    await tx(active, db => deferUserStateForNovelInDb(db, 1));
    await waitForUserStateDeferredApply();
    expect(active.sql.prepare("SELECT progress FROM chapter").get()).toEqual({ progress: 87 });
    expect(await prepare()).toEqual([]);
    expect(await listUserStateDeferredInDb(active.db, binding)).toEqual([]);
  });

  it("reopens only deferred records when novel or chapter rows arrive", async () => {
    await bind();
    const chapterTwo = { chapterPath: "/chapter/2", name: "Two" };
    await applyUserStateReadPage(binding, {
      version: 1,
      workspaceId: binding.workspaceId,
      epoch: binding.epoch,
      headRevision: 3,
      through: 3,
      nextCursor: 3,
      hasMore: false,
      records: [
        shared({ kind: "library", work }, { inLibrary: true, addedAt: 100 }, 1, "remote-lib"),
        shared(reading, readingValue(50), 2, "remote-read-1"),
        shared({ kind: "reading", work, chapter: chapterTwo }, readingValue(90), 3, "remote-read-2"),
      ],
    });
    await waitForUserStateDeferredApply();

    expect(
      active.sql.prepare("SELECT revision,applied_revision,deferred_reason FROM user_state_record ORDER BY revision").all(),
    ).toEqual([
      { revision: 1, applied_revision: 1, deferred_reason: null },
      { revision: 2, applied_revision: 2, deferred_reason: null },
      { revision: 3, applied_revision: 3, deferred_reason: "missing-chapter" },
    ]);

    active.sql.exec(
      "INSERT INTO chapter(id,novel_id,path,name,chapter_number,position) VALUES(12,1,'/chapter/2','Two','2',2)",
    );
    await tx(active, async (db) => {
      await deferUserStateForNovelInDb(db, 1);
      expect(
        active.sql.prepare("SELECT revision,applied_revision,deferred_reason FROM user_state_record ORDER BY revision").all(),
      ).toEqual([
        { revision: 1, applied_revision: 1, deferred_reason: null },
        { revision: 2, applied_revision: 2, deferred_reason: null },
        { revision: 3, applied_revision: 0, deferred_reason: null },
      ]);
      expect(await getUserStateLedgerStatusInDb(db, binding)).toMatchObject({
        projectionPending: 1,
        projectionFailed: 0,
      });
    });
    await waitForUserStateDeferredApply();
    expect(active.sql.prepare("SELECT progress FROM chapter WHERE id=12").get()).toEqual({ progress: 90 });

    await tx(active, async (db) => {
      await deferUserStateForNovelInDb(db, 1);
      expect(
        active.sql.prepare("SELECT revision,applied_revision,deferred_reason FROM user_state_record ORDER BY revision").all(),
      ).toEqual([
        { revision: 1, applied_revision: 1, deferred_reason: null },
        { revision: 2, applied_revision: 2, deferred_reason: null },
        { revision: 3, applied_revision: 3, deferred_reason: null },
      ]);
      expect(await getUserStateLedgerStatusInDb(db, binding)).toMatchObject({
        projectionPending: 0,
        projectionFailed: 0,
      });
    });
    await waitForUserStateDeferredApply();

    await deleteLocalNovelRecords(
      { id: 1, pluginId: work.pluginId, sourceNovelId: work.sourceNovelId, path: work.novelPath },
      { recordUserStateRemoval: false },
    );
    expect(
      active.sql.prepare("SELECT revision,applied_revision,deferred_reason FROM user_state_record ORDER BY revision").all(),
    ).toEqual([
      { revision: 1, applied_revision: 1, deferred_reason: null },
      { revision: 2, applied_revision: 2, deferred_reason: "missing-work" },
      { revision: 3, applied_revision: 3, deferred_reason: "missing-work" },
    ]);

    addWork(active, 1, 11, work);
    active.sql.exec(
      "INSERT INTO chapter(id,novel_id,path,name,chapter_number,position) VALUES(12,1,'/chapter/2','Two','2',2)",
    );
    await tx(active, db => deferUserStateForNovelInDb(db, 1));
    await waitForUserStateDeferredApply();
    expect(active.sql.prepare("SELECT in_library FROM novel WHERE id=1").get()).toEqual({ in_library: 0 });
    expect(active.sql.prepare("SELECT id,progress FROM chapter WHERE novel_id=1 ORDER BY id").all()).toEqual([
      { id: 11, progress: 50 },
      { id: 12, progress: 90 },
    ]);
  });

  it("keeps library membership and download goals isolated across devices and purges legacy library intents", async () => {
    active.sql.exec("UPDATE novel SET in_library=1, library_added_at=100 WHERE id=1");
    active.sql.exec("INSERT INTO novel_download_goal(novel_id,kind,count,updated_at) VALUES(1,'keep_ahead',5,100)");
    const libraryEntity: UserStateEntity = { kind: "library", work };
    const libraryKey = userStateEntityKey(libraryEntity);
    // Simulate legacy pre-upgrade library intent and pending operation sitting in SQLite.
    active.sql.prepare("INSERT INTO user_state_intent(sequence,entity_key,entity_json,value_json,seed) VALUES(1,?,?,?,0)")
      .run(libraryKey, JSON.stringify(libraryEntity), JSON.stringify({ inLibrary: false, addedAt: null }));
    await bind();
    expect(await prepare()).toEqual([]);
    expect(active.sql.prepare("SELECT COUNT(*) AS count FROM user_state_intent WHERE entity_key=?").get(libraryKey)).toEqual({ count: 0 });

    // Remote library removal must not remove this device's work or clear its download goal.
    await applyUserStateReadPage(binding, {
      version: 1, workspaceId: binding.workspaceId, epoch: binding.epoch,
      headRevision: 1, through: 1, nextCursor: 1, hasMore: false,
      records: [shared(libraryEntity, { inLibrary: false, addedAt: null }, 1, "remote-remove")],
    });
    await waitForUserStateDeferredApply();
    expect(active.sql.prepare("SELECT in_library,library_added_at FROM novel WHERE id=1").get()).toEqual({ in_library: 1, library_added_at: 100 });
    expect(active.sql.prepare("SELECT kind,count FROM novel_download_goal WHERE novel_id=1").get()).toEqual({ kind: "keep_ahead", count: 5 });

    // Remote library addition must not re-add a work removed from this device's library.
    await setNovelInLibrary(1, false);
    expect(await prepare()).toEqual([]);
    await applyUserStateReadPage(binding, {
      version: 1, workspaceId: binding.workspaceId, epoch: binding.epoch,
      headRevision: 2, through: 2, nextCursor: 2, hasMore: false,
      records: [shared(libraryEntity, { inLibrary: true, addedAt: 200 }, 2, "remote-add")],
    });
    await waitForUserStateDeferredApply();
    expect(active.sql.prepare("SELECT in_library,library_added_at FROM novel WHERE id=1").get()).toEqual({ in_library: 0, library_added_at: null });
  });
});

describe("explicit command boundaries", () => {
  it("classifies reading-position commits separately from user commands", async () => {
    await bind();
    const onChange = vi.fn(); const unsubscribe = subscribeUserStateChanges(onChange);
    await capture(readingValue(12));
    expect(onChange).toHaveBeenLastCalledWith("reading");
    await setChapterBookmark(11, true);
    expect(onChange).toHaveBeenLastCalledWith("normal");
    await tx(active, db => recordUserStateChangesInDb(db, [
      { entity: reading, value: readingValue(13) },
      { entity: { kind: "bookmark", work, chapter: reading.chapter }, value: { bookmarked: false } },
    ]));
    expect(onChange).toHaveBeenLastCalledWith("normal");
    unsubscribe();
  });

  it("records default no-op unread and bookmark removal as explicit changes without sharing library removal", async () => {
    await bind(); await setChaptersReadState([11], true); await setChapterBookmark(11, false); await setNovelInLibrary(1, false);
    const operations = await prepare();
    expect(operations).toHaveLength(2);
    expect(operations.every(operation => !operation.seed)).toBe(true);
    expect(operations.find(operation => operation.entity.kind === "reading")!.value).toEqual(readingValue(0));
    expect(operations.find(operation => operation.entity.kind === "bookmark")!.value).toEqual({ bookmarked: false });
    expect(operations.some(operation => operation.entity.kind === "library")).toBe(false);
  });

  it("rolls back the user mutation when its durable intent cannot be recorded", async () => {
    await bind();
    active.sql.exec("CREATE TRIGGER reject_intent BEFORE INSERT ON user_state_intent BEGIN SELECT RAISE(ABORT,'journal failure'); END");
    const onChange = vi.fn(); const unsubscribe = subscribeUserStateChanges(onChange);
    await expect(setChapterBookmark(11, true)).rejects.toThrow(/journal failure/);
    unsubscribe();
    expect(active.sql.prepare("SELECT bookmark FROM chapter").get()).toEqual({ bookmark: 0 });
    expect(onChange).not.toHaveBeenCalled();
  });

  it("records bulk, relative, undo and maintenance resets even when their selected values already match", async () => {
    active.sql.exec("INSERT INTO chapter(id,novel_id,path,name,chapter_number,position) VALUES(12,1,'/chapter/2','Two','2',2)");
    await bind(); await setNovelsReadState([1], true);
    const first = active.sql.prepare("SELECT COUNT(*) AS count FROM user_state_intent").get();
    expect(first).toEqual({ count: 2 });
    await setRelativeChaptersReadState(11, "after", true);
    await restoreChapterReadStates([{ id: 11, progress: 0 }]);
    await recordUserResume(11, null, 50);
    await clearReadingProgress(); await clearLibraryMembership();
    const operations = await prepare();
    expect(operations.filter(operation => operation.entity.kind === "reading")).toHaveLength(2);
    expect(operations.find(operation => operation.entity.kind === "resume")!.value).toEqual({ chapter: null, anchor: null, openedAt: null });
    expect(operations.some(operation => operation.entity.kind === "library")).toBe(false);
  });

  it("clearReadingProgress skips untouched unread chapters and novels without shared history or last_read_at", async () => {
    active.sql.exec(`
      INSERT INTO novel(id,plugin_id,source_novel_id,path,name) VALUES(2,'source','book-2','/book-2','Book 2');
      INSERT INTO chapter(id,novel_id,path,name,chapter_number,position) VALUES(12,1,'/chapter/2','Two','2',2),(21,2,'/b2/ch1','B2 One','1',1);
    `);
    await bind();
    await clearReadingProgress();
    expect(await prepare()).toEqual([]);

    await updateChapterProgress(11, 45);
    await clearReadingProgress();
    const operations = await prepare();
    expect(operations.filter(operation => operation.entity.kind === "reading")).toHaveLength(1);
    expect(operations[0]!.entity).toMatchObject({ kind: "reading", chapter: { chapterPath: "/chapter/1" } });
    expect(operations[0]!.value).toEqual(readingValue(0));
    const resumes = operations.filter(operation => operation.entity.kind === "resume");
    expect(resumes).toHaveLength(1);
    expect(resumes[0]!.entity).toMatchObject({ kind: "resume", work: { sourceNovelId: "book" } });
  });

  it("never seeds a new private progress value, including a chapter with older public history", async () => {
    active.sql.exec("UPDATE chapter SET progress=15,read_at=20");
    await updateChapterProgress(11, 90, { recordHistory: false });
    await bind();
    const operations = await prepare();
    expect(operations.some(operation => operation.entity.kind === "reading")).toBe(false);
    expect(operations.some(operation => operation.entity.kind === "resume")).toBe(false);
    expect(active.sql.prepare("SELECT progress FROM chapter").get()).toEqual({ progress: 90 });
  });

  it("keeps private seed exclusion when metadata fills a previously unknown source ID", async () => {
    active.sql.exec("UPDATE novel SET source_novel_id=NULL");
    await updateChapterProgress(11, 80, { recordHistory: false });
    active.sql.exec("UPDATE novel SET source_novel_id='book'");
    await bind();
    expect(await prepare()).toEqual([]);
  });

  it("does not leak private progress when clearing only public history later", async () => {
    active.sql.exec("UPDATE chapter SET progress=15,read_at=20");
    await updateChapterProgress(11, 90, { recordHistory: false });
    await clearNovelHistory(1); await bind();
    const operation = (await prepare()).find(item => item.entity.kind === "reading")!;
    expect(operation.value).toEqual({ progress: 15, readAt: null });
  });

  it("records portable resume anchors without local integer IDs or reader settings", async () => {
    await bind();
    await recordUserResume(11, { segmentIndex: 2, segmentCount: 8, offset: 0.4, progress: 30, savedAt: 1000 }, 22);
    const [operation] = await prepare();
    expect(operation.entity).toEqual({ kind: "resume", work });
    expect(operation.value).toEqual({ chapter: { chapterPath: "/chapter/1", name: "One" },
      anchor: { segmentIndex: 2, segmentCount: 8, offset: 0.4, progress: 30, savedAt: 1000 }, openedAt: 22 });
    expect(JSON.stringify(operation)).not.toMatch(/chapterId|novelId|fontSize|scrollTop|token/);
  });
});

describe("categories and source migration", () => {
  it("retains a stable category identity across rename, deletion and local integer-ID reuse", async () => {
    active.sql.exec("INSERT INTO category(id,name,sort,is_system) VALUES(7,'Old',0,0)");
    const stableId = await stableCategoryIdInDb(active.db, 7);
    await updateCategory(7, { name: "New" }); await deleteCategory(7);
    active.sql.exec("INSERT INTO category(id,name,sort,is_system) VALUES(7,'Unrelated',0,0)");
    const replacement = await stableCategoryIdInDb(active.db, 7, true);
    expect(replacement).not.toBe(stableId);
    const original = active.sql.prepare("SELECT value_json FROM user_state_intent WHERE entity_key=?").get(userStateEntityKey({ kind: "category", categoryId: stableId! })) as { value_json: string };
    expect(JSON.parse(original.value_json)).toEqual({ name: "New", sort: 0, deleted: true });
    await bind();
    await materializeUserStateRecordInDb(active.db, canonicalUserStateJson([binding.serverUrl, binding.workspaceId, binding.epoch]),
      shared({ kind: "category", categoryId: stableId! }, { name: "New", sort: 0, deleted: true }, 1));
    expect(active.sql.prepare("SELECT name FROM category WHERE id=7").get()).toEqual({ name: "Unrelated" });
  });

  it("remembers create aliases and retries already attempted membership payloads unchanged", async () => {
    await bind(); await insertCategory({ name: "Favorites" });
    await setNovelInLibrary(1, true);
    const category = active.sql.prepare("SELECT id FROM category").get() as { id: number };
    await setNovelCategories(1, [category.id]);
    const operations = await prepare();
    const create = operations.find(operation => operation.entity.kind === "category")!;
    const membership = operations.find(operation => operation.entity.kind === "membership")!;
    if (create.entity.kind !== "category") throw new Error("Expected category");
    const createdCategoryId = create.entity.categoryId;
    await tx(active, db => acknowledgeUserStateOperationsInDb(db, binding, [{
      operationId: create.operationId, status: "aliased", current: shared({ kind: "category", categoryId: "canonical" }, create.value, 1),
      categoryAlias: { from: createdCategoryId, to: "canonical" },
    }]));
    expect((await prepare()).find(operation => operation.operationId === membership.operationId)).toEqual(membership);
    const mapping = active.sql.prepare("SELECT local_id FROM user_state_category WHERE category_id='canonical'").get();
    expect(mapping).toEqual({ local_id: category.id });
  });

  it("deleting a category records the membership removals before its cascading local deletion", async () => {
    await bind(); await insertCategory({ name: "Favorites" }); await setNovelInLibrary(1, true);
    const category = active.sql.prepare("SELECT id FROM category").get() as { id: number };
    await setNovelCategories(1, [category.id]); await deleteCategory(category.id);
    const operations = await prepare();
    expect(operations.find(operation => operation.entity.kind === "category")!.value).toMatchObject({ deleted: true });
    expect(operations.find(operation => operation.entity.kind === "membership")!.value).toEqual({ included: false });
    expect(active.sql.prepare("SELECT COUNT(*) AS count FROM novel_category").get()).toEqual({ count: 0 });
  });

  it("replays an explicit pending reset after an A-to-B MAX/OR preservation merge", async () => {
    const targetWork = { ...work, pluginId: "target", sourceNovelId: "other-book", novelPath: "/target" };
    addWork(active, 2, 21, targetWork);
    active.sql.exec("UPDATE chapter SET progress=100,bookmark=1,read_at=10");
    await bind();
    await setChaptersReadState([11], true); await setChapterBookmark(11, false);
    const frozen = await prepare();
    await tx(active, db => remapPendingUserStateInDb(db, 1, 2, { 11: 21 }));
    expect(active.sql.prepare("SELECT progress,bookmark FROM chapter WHERE id=21").get()).toEqual({ progress: 0, bookmark: 0 });
    expect(active.sql.prepare("SELECT payload FROM user_state_operation WHERE operation_id=?").get(frozen[0].operationId)).toEqual({ payload: canonicalUserStateJson(frozen[0]) });
    const targetIntent = active.sql.prepare("SELECT entity_json,value_json FROM user_state_intent WHERE json_extract(entity_json,'$.work.pluginId')='target' AND json_extract(entity_json,'$.kind')='reading'").get() as { value_json: string };
    expect(JSON.parse(targetIntent.value_json)).toMatchObject({ progress: 0 });
  });

  it("retains a newer target reset when an older source progress change is remapped", async () => {
    addWork(active, 2, 21, { ...work, pluginId: "target", sourceNovelId: "other", novelPath: "/target" });
    await bind(); await updateChapterProgress(11, 70); await setChaptersReadState([21], true);
    active.sql.exec("UPDATE chapter SET progress=70 WHERE id=21");
    await tx(active, db => remapPendingUserStateInDb(db, 1, 2, { 11: 21 }));
    expect(active.sql.prepare("SELECT progress FROM chapter WHERE id=21").get()).toEqual({ progress: 0 });
  });

  it("preserves source snapshots and discovered chapters when shared composition choices are reapplied", async () => {
    const composition: ChapterCompositionV1 = { version: 1, updatedAt: 1, entries: [{
      id: "entry-1", path: "/chapter/1", storageChapterNumber: "1", primarySource: 0,
      user: { included: true, order: 1, name: "My title", chapterNumber: null },
      sources: [{ pluginId: "source", novelId: "book", novelPath: "/book", chapterPath: "/chapter/1", chapterNumber: "1", name: "One", position: 1, page: "1", contentType: "text", releaseTime: null }],
    }] };
    await bind();
    await materializeUserStateRecordInDb(active.db, "", shared({ kind: "composition", work }, { composition }, 1));
    const current = structuredClone(composition); current.updatedAt = 2; current.entries[0].sources[0].name = "Updated source";
    current.entries.push({ ...structuredClone(current.entries[0]), id: "entry-2", path: "/chapter/2", storageChapterNumber: "2",
      user: { included: true, order: 2, name: null, chapterNumber: "2" },
      sources: [{ ...current.entries[0].sources[0], chapterPath: "/chapter/2", chapterNumber: "2", position: 2, name: "Two" }] });
    active.sql.prepare("UPDATE novel_chapter_composition SET payload=? WHERE novel_id=1").run(JSON.stringify(current));
    await materializeUserStateRecordInDb(active.db, "", shared({ kind: "composition", work }, { composition }, 3));
    const stored = JSON.parse((active.sql.prepare("SELECT payload FROM novel_chapter_composition").get() as { payload: string }).payload) as ChapterCompositionV1;
    expect(stored.entries).toHaveLength(2); expect(stored.entries[0].user.name).toBe("My title"); expect(stored.entries[0].sources[0].name).toBe("Updated source");
  });
});


describe("archive recovery and exact command integration", () => {
  it("pauses old operations after restore, retains edits, and resumes without seeding the restored snapshot", async () => {
    await bind(); await capture(readingValue(60)); const [attempted] = await prepare();
    active.sql.exec("UPDATE user_state_restore_state SET paused=1,restored=1; UPDATE chapter SET progress=5; UPDATE novel SET in_library=1");
    await setChapterBookmark(11, true);
    await expect(prepare()).rejects.toThrow(/paused after restoring/);
    await expect(materializePendingUserState(binding)).rejects.toThrow(/paused after restoring/);
    await expect(tx(active, db => applyUserStateReadPageInDb(db, binding, { version: 1, workspaceId: binding.workspaceId, epoch: binding.epoch,
      headRevision: 1, through: 1, nextCursor: 1, hasMore: false, records: [shared(reading, readingValue(90), 1)] }))).rejects.toThrow(/paused after restoring/);
    await resumeUserStateAfterRestore();
    expect((await prepare()).find(operation => operation.operationId === attempted.operationId)).toEqual(attempted);
    const other = { ...binding, serverUrl: "https://after-restore.example" };
    await tx(active, db => bindUserStateWorkspaceInDb(db, other));
    const operations = await tx(active, db => prepareUserStateOperationsInDb(db, other));
    expect(operations.some(operation => operation.entity.kind === "library")).toBe(false);
    expect(operations.find(operation => operation.entity.kind === "reading")!.value).toEqual(readingValue(60));
    expect(active.sql.prepare("SELECT paused,restored FROM user_state_restore_state").get()).toEqual({ paused: 0, restored: 1 });
  });

  it("clears updates tab by marking chapters as read (progress=100)", async () => {
    active.sql.exec("UPDATE novel SET in_library=1,library_added_at=0; UPDATE chapter SET progress=15,read_at=20");
    await updateChapterProgress(11, 90, { recordHistory: false });
    await clearUpdatesTab(); await bind();
    expect((await prepare()).find(operation => operation.entity.kind === "reading")!.value).toEqual({ progress: 100, readAt: 20 });
    expect(active.sql.prepare("SELECT COUNT(*) AS count FROM user_state_private").get()).toEqual({ count: 0 });
    expect(active.sql.prepare("SELECT progress FROM chapter").get()).toEqual({ progress: 100 });
  });

  it("does not publish a personal deletion when the device-only content cleanup removes its cached work row", async () => {
    await bind();
    await deleteLocalNovelRecords({ id: 1, pluginId: work.pluginId, sourceNovelId: work.sourceNovelId, path: work.novelPath });
    expect(active.sql.prepare("SELECT COUNT(*) AS count FROM novel").get()).toEqual({ count: 0 });
    expect(await prepare()).toEqual([]);
  });

  it("preserves an unread reset through the actual source-merge transaction without sharing library membership", async () => {
    addWork(active, 2, 21, { ...work, pluginId: "target", sourceNovelId: "other-book", novelPath: "/target" });
    active.sql.exec("UPDATE chapter SET progress=100,bookmark=1");
    await bind(); await setChaptersReadState([11], true); await setChapterBookmark(11, false);
    await applyNovelMergeInDb({ sourceNovelId: 1, targetNovelId: 2,
      decisions: [{ kind: "map", sourceChapterId: 11, targetChapterPath: "/chapter/1" }], preparedDownloads: [] });
    expect(active.sql.prepare("SELECT id,progress,bookmark FROM chapter").get()).toEqual({ id: 21, progress: 0, bookmark: 0 });
    const operations = await prepare();
    expect(operations.some(operation => operation.entity.kind === "library")).toBe(false);
    expect(operations.find(operation => operation.entity.kind === "reading" && operation.entity.work.pluginId === "target")!.value).toMatchObject({ progress: 0 });
  });

  it("does not echo an incoming migration as new manual library or reading commands", async () => {
    addWork(active, 2, 21, { ...work, pluginId: "target", sourceNovelId: "other-book", novelPath: "/target" });
    await bind();
    const { incomingMigrationFromLineage, saveIncomingMigration } = await import("../lib/content-sync/migration-feed-state");
    const lineage = {
      sequence: 1,
      operationId: "11111111-2222-3333-4444-000000000001",
      sourceWork: {
        id: "1".repeat(64),
        revision: "a".repeat(64),
        identity: { pluginId: "source", novelId: "book", novelPath: "/book" },
        metadata: {
          schemaVersion: 1 as const,
          identity: { pluginId: "source", novelId: "book", novelPath: "/book" },
          novel: { name: "Book", author: null, artist: null, summary: null, status: null, genres: null, rating: null, isLocal: false },
          cover: null,
          chapters: { "1": "One" },
        },
        coverSha256: null,
      },
      targetWork: {
        id: "2".repeat(64),
        revision: "b".repeat(64),
        identity: { pluginId: "target", novelId: "other-book", novelPath: "/target" },
        metadata: {
          schemaVersion: 1 as const,
          identity: { pluginId: "target", novelId: "other-book", novelPath: "/target" },
          novel: { name: "Target", author: null, artist: null, summary: null, status: null, genres: null, rating: null, isLocal: false },
          cover: null,
          chapters: { "1": "One" },
        },
        coverSha256: null,
      },
      deletedSource: { revision: "a".repeat(64), sequence: 2 },
      mappings: [],
      chapterDecisions: [{ sourceChapterPath: "/chapter/1", sourceChapterNumber: "1", targetChapterPath: "/chapter/1", targetChapterNumber: "1", sourceMetadataVerified: true, targetMetadataVerified: true }],
      fullDecisionCoverage: true,
      active: true,
    };
    await saveIncomingMigration(incomingMigrationFromLineage("https://state.example", lineage));
    await applyNovelMergeInDb({
      sourceNovelId: 1,
      targetNovelId: 2,
      decisions: [{ kind: "map", sourceChapterId: 11, targetChapterPath: "/chapter/1" }],
      preparedDownloads: [],
      incomingMigrationCommit: {
        serverUrl: "https://state.example",
        expectedOperationId: lineage.operationId,
        expectedSequence: 1,
        chain: [lineage],
      },
    });
    expect(await prepare()).toEqual([]);
  });
});


describe("category alias ownership", () => {
  it("does not rebase a queued rename onto an alias with an unseen category order", async () => {
    await bind(); await insertCategory({ name: "Favorites", sort: 10 });
    const category = active.sql.prepare("SELECT id FROM category").get() as { id: number };
    const [create] = await prepare();
    if (create.entity.kind !== "category") throw new Error("Expected category");
    const aliasId = create.entity.categoryId;
    await updateCategory(category.id, { name: "Renamed while offline" });
    await tx(active, db => acknowledgeUserStateOperationsInDb(db, binding, [{ operationId: create.operationId, status: "aliased",
      current: shared({ kind: "category", categoryId: "canonical-category" }, { name: "Favorites", sort: 1, deleted: false }, 4),
      categoryAlias: { from: aliasId, to: "canonical-category" } }]));
    const [rename] = await prepare();
    expect(rename.entity).toEqual({ kind: "category", categoryId: "canonical-category" });
    expect(rename.baseRevision).toBe(0);
    expect(rename.value).toEqual({ name: "Renamed while offline", sort: 10, deleted: false });
  });

  it("reconnects restored canonical category maps only through the same workspace's durable alias", async () => {
    await bind(); await insertCategory({ name: "Favorites", sort: 10 });
    const [create] = await prepare();
    if (create.entity.kind !== "category") throw new Error("Expected category");
    const aliasId = create.entity.categoryId;
    const current = shared({ kind: "category", categoryId: "canonical-category" }, { name: "Favorites", sort: 1, deleted: false }, 4);
    await tx(active, db => acknowledgeUserStateOperationsInDb(db, binding, [{ operationId: create.operationId, status: "aliased", current,
      categoryAlias: { from: aliasId, to: "canonical-category" } }]));
    active.sql.exec("DELETE FROM category; INSERT INTO category(id,name,sort,is_system) VALUES(70,'Favorites',99,0)");
    active.sql.prepare("UPDATE user_state_category SET local_id=70 WHERE category_id=?").run(aliasId);
    const namespace = canonicalUserStateJson([binding.serverUrl, binding.workspaceId, binding.epoch]);
    await tx(active, db => materializeUserStateRecordInDb(db, namespace, current));
    await tx(active, db => materializeUserStateRecordInDb(db, namespace,
      shared({ kind: "membership", work, categoryId: "canonical-category" }, { included: true }, 5)));
    expect(active.sql.prepare("SELECT id,name,sort FROM category").all()).toEqual([{ id: 70, name: "Favorites", sort: 1 }]);
    expect(active.sql.prepare("SELECT local_id FROM user_state_category WHERE category_id='canonical-category'").get()).toEqual({ local_id: 70 });
    expect(active.sql.prepare("SELECT novel_id,category_id FROM novel_category").get()).toEqual({ novel_id: 1, category_id: 70 });
  });

  it("applies the shared category order when an exact-name legacy baseline is linked", async () => {
    active.sql.exec("INSERT INTO category(id,name,sort,is_system) VALUES(7,'Favorites',99,0)");
    await bind();
    await tx(active, db => materializeUserStateRecordInDb(db, canonicalUserStateJson([binding.serverUrl, binding.workspaceId, binding.epoch]),
      shared({ kind: "category", categoryId: "canonical-category" }, { name: "Favorites", sort: 1, deleted: false }, 1)));
    expect(active.sql.prepare("SELECT id,sort FROM category").get()).toEqual({ id: 7, sort: 1 });
  });
});


describe("source changes after settled personal state", () => {
  it("remaps a new unattempted path edit despite an older acknowledged receipt without changing that receipt", async () => {
    await bind(); await updateChapterProgress(11, 30); const [old] = await prepare(); await ack(old, 1);
    await updateChapterProgress(11, 45);
    await upsertSourceChapters([{ novelId: 1, path: "/chapter/new", name: "One", chapterNumber: "1", position: 1 }]);
    const [current] = await prepare();
    expect(current.entity).toMatchObject({ kind: "reading", chapter: { chapterPath: "/chapter/new" } });
    expect(current.value).toMatchObject({ progress: 45 }); expect(current.baseRevision).toBe(0);
    expect(active.sql.prepare("SELECT payload FROM user_state_operation WHERE operation_id=?").get(old.operationId)).toEqual({ payload: canonicalUserStateJson(old) });
  });

  it("projects shared composition without publishing work metadata files", async () => {
    await bind();
    active.sql.exec("DELETE FROM work_metadata_dirty");
    const composition: ChapterCompositionV1 = { version: 1, updatedAt: 2, entries: [{
      id: "entry-1", path: "/chapter/1", storageChapterNumber: "1", primarySource: 0,
      user: { included: true, order: 1, name: null, chapterNumber: "1" },
      sources: [{ pluginId: "source", novelId: "book", novelPath: "/book", chapterPath: "/chapter/1",
        chapterNumber: "1", name: "One", position: 1, page: "1", contentType: "text", releaseTime: null }],
    }] };
    await applyUserStateReadPage(binding, { version: 1, workspaceId: binding.workspaceId, epoch: binding.epoch,
      headRevision: 1, through: 1, nextCursor: 1, hasMore: false,
      records: [shared({ kind: "composition", work }, { composition }, 1)] });
    await waitForUserStateDeferredApply();
    expect(active.sql.prepare("SELECT * FROM work_metadata_dirty").all()).toEqual([]);
    expect(active.sql.prepare("SELECT applied_revision FROM user_state_record").get()).toEqual({ applied_revision: 1 });
  });

  it("reapplies the latest explicit reset when shared composition reincludes a chapter with older positive provenance", async () => {
    const composition: ChapterCompositionV1 = { version: 1, updatedAt: 1, entries: [{
      id: "entry-1", path: "/chapter/1", storageChapterNumber: "1", primarySource: 0,
      user: { included: true, order: 1, name: null, chapterNumber: "1" },
      sources: ["/chapter/1", "/old-path"].map(chapterPath => ({ pluginId: "source", novelId: "book", novelPath: "/book", chapterPath,
        chapterNumber: "1", name: "One", position: 1, page: "1", contentType: "text", releaseTime: null })),
    }] };
    await setChapterComposition(active.db, 1, composition);
    active.sql.exec("INSERT INTO work_metadata_reading_state(plugin_id,novel_path,chapter_path,progress,bookmark,read_at) VALUES('source','/book','/old-path',100,1,90)");
    await bind();
    const readPage = async (record: UserStateRecord) => {
      await applyUserStateReadPage(binding, { version: 1, workspaceId: binding.workspaceId, epoch: binding.epoch,
        headRevision: record.revision, through: record.revision, nextCursor: record.revision, hasMore: false, records: [record] });
      await waitForUserStateDeferredApply();
    };
    await readPage(shared(reading, readingValue(0), 1));
    const excluded = structuredClone(composition); excluded.updatedAt = 2; excluded.entries[0].user = { included: false, order: 0, name: null, chapterNumber: null };
    await readPage(shared({ kind: "composition", work }, { composition: excluded }, 2));
    const restored = structuredClone(composition); restored.updatedAt = 3;
    await readPage(shared({ kind: "composition", work }, { composition: restored }, 3));
    expect(active.sql.prepare("SELECT progress,read_at FROM chapter").get()).toEqual({ progress: 0, read_at: null });
  });
});


it("does not use an old baseline name match to silently alias an explicit rename", async () => {
  active.sql.exec("INSERT INTO category(id,name,sort,is_system) VALUES(7,'Original',1,0)");
  await bind(); const [seed] = await prepare(); await ack(seed, 1);
  await updateCategory(7, { name: "Occupied" });
  await expect(tx(active, db => materializeUserStateRecordInDb(db, canonicalUserStateJson([binding.serverUrl, binding.workspaceId, binding.epoch]),
    shared({ kind: "category", categoryId: "other-category" }, { name: "Occupied", sort: 2, deleted: false }, 2)))).rejects.toMatchObject({ reason: "category-name-conflict" });
  expect(active.sql.prepare("SELECT category_id FROM user_state_category WHERE category_id='other-category'").get()).toBeUndefined();
});


it("remaps B's own pending reset when an approved merge replaces its path with a composed entry", async () => {
  const targetWork = { ...work, pluginId: "target", sourceNovelId: "other-book", novelPath: "/target" };
  addWork(active, 2, 21, targetWork);
  active.sql.exec("UPDATE chapter SET progress=100");
  await bind(); await setChaptersReadState([21], true);
  const source = (reference: UserStateWorkReference) => ({ pluginId: reference.pluginId, novelId: reference.sourceNovelId!, novelPath: reference.novelPath,
    chapterPath: "/chapter/1", chapterNumber: "1", name: "One", position: 1, page: "1", contentType: "text" as const, releaseTime: null });
  const composition: ChapterCompositionV1 = { version: 1, updatedAt: 1, entries: [
    { id: "old-target", path: "/chapter/1", storageChapterNumber: "1", sources: [source(targetWork)], primarySource: 0,
      user: { included: false, order: 0, name: null, chapterNumber: null } },
    { id: "new-target", path: "norea-composed:new-target", storageChapterNumber: "2", sources: [source(work), source(targetWork)], primarySource: 0,
      user: { included: true, order: 1, name: null, chapterNumber: "1" } },
  ] };
  await applyNovelMergeInDb({ sourceNovelId: 1, targetNovelId: 2, composition,
    decisions: [{ kind: "map", sourceChapterId: 11, targetChapterPath: "norea-composed:new-target" }], preparedDownloads: [],
    readingStateSourcePathByTargetPath: { "norea-composed:new-target": "/chapter/1" } });
  expect(active.sql.prepare("SELECT path,progress FROM chapter").get()).toEqual({ path: "norea-composed:new-target", progress: 0 });
  const operation = (await prepare()).find(item => item.entity.kind === "reading" && item.entity.work.pluginId === "target")!;
  expect(operation.entity).toMatchObject({ chapter: { chapterPath: "norea-composed:new-target", compositionEntryId: "new-target" } });
  expect(operation.value).toMatchObject({ progress: 0 });
});

it("records a missing category creation intent before membership when assigning to a restored category", async () => {
  active.sql.exec("UPDATE novel SET in_library=1 WHERE id=1");
  await bind();
  for (const op of await prepare()) await ack(op, 1);
  active.sql.exec("INSERT INTO category(id,name,sort,is_system) VALUES(9,'Restored Shelf',2,0)");
  await setNovelCategories(1, [9]);
  const operations = await prepare();
  expect(operations.map(item => item.entity.kind)).toEqual(["category", "membership"]);
  expect(operations[0]!.value).toEqual({ name: "Restored Shelf", sort: 2, deleted: false });
  expect(operations[1]!.value).toEqual({ included: true });
});

it("retains structural conflicts across rebinding and resolves category-name-exists, category-missing, and chapter-ownership-conflict", async () => {
  await insertCategory({ name: "Original" });
  const { id: categoryId } = active.sql.prepare("SELECT id FROM category WHERE name='Original'").get() as { id: number };
  await bind();
  const [createdCategory] = await prepare();
  await ack(createdCategory, 1);

  await updateCategory(categoryId, { name: "Taken" });
  const [renameAttempt] = await prepare();
  await tx(active, db => acknowledgeUserStateOperationsInDb(db, binding, [{
    operationId: renameAttempt.operationId,
    status: "conflict",
    reason: "category-name-exists",
    current: shared(renameAttempt.entity, { name: "Original", sort: 0, deleted: false }, 1, createdCategory.operationId),
  }]));
  await bind();
  expect(await prepare()).toEqual([]);
  const [nameConflict] = await listUserStateConflictsInDb(active.db, binding);
  expect(nameConflict.reason).toBe("category-name-exists");
  await tx(active, db => resolveUserStateLedgerConflictInDb(db, binding, {
    id: nameConflict.id, version: nameConflict.version, choice: "local", categoryName: "Distinct Name",
  }));
  expect(active.sql.prepare("SELECT name FROM category WHERE id=?").get(categoryId)).toEqual({ name: "Distinct Name" });
  const [renamedRetry] = await prepare();
  expect(renamedRetry.value).toEqual({ name: "Distinct Name", sort: 0, deleted: false });
  await ack(renamedRetry, 2);

  const missingCategoryEntity: UserStateEntity = { kind: "membership", work, categoryId: "missing-cat" };
  await capture({ included: true }, missingCategoryEntity);
  const [membershipAttempt] = await prepare();
  await tx(active, db => acknowledgeUserStateOperationsInDb(db, binding, [{
    operationId: membershipAttempt.operationId,
    status: "conflict",
    reason: "category-missing",
    current: null,
  }]));
  await bind();
  const [missingConflict] = await listUserStateConflictsInDb(active.db, binding);
  await tx(active, db => resolveUserStateLedgerConflictInDb(db, binding, {
    id: missingConflict.id, version: missingConflict.version, choice: "local", categoryName: "Recreated",
  }));
  const recreatedBatch = await prepare();
  expect(recreatedBatch.map(item => item.entity.kind)).toEqual(["category", "membership"]);
  expect(recreatedBatch[0]!.value).toEqual({ name: "Recreated", sort: 0, deleted: false });
  for (const op of recreatedBatch) await ack(op, 3);

  const composition: ChapterCompositionV1 = {
    version: 1, updatedAt: 1, entries: [{
      id: "entry-new", path: "norea-composed:entry-new", storageChapterNumber: "1", primarySource: 0,
      user: { included: true, order: 1, name: null, chapterNumber: "1" },
      sources: [{ pluginId: work.pluginId, novelId: work.sourceNovelId!, novelPath: work.novelPath, chapterPath: "/chapter/1",
        chapterNumber: "1", name: "One", position: 1, page: "1", contentType: "text", releaseTime: null }],
    }],
  };
  await setChapterComposition(active.db, 1, composition);
  active.sql.exec("UPDATE chapter SET path='norea-composed:entry-new' WHERE id=11");
  const staleOwnedEntity: UserStateEntity = {
    kind: "reading", work, chapter: { chapterPath: "norea-composed:entry-new", name: "One", compositionEntryId: "entry-old" },
  };
  await capture(readingValue(55), staleOwnedEntity);
  const [ownershipAttempt] = await prepare();
  const sharedOwnedEntity: UserStateEntity = {
    kind: "reading", work, chapter: { chapterPath: "norea-composed:entry-new", name: "One", compositionEntryId: "entry-new" },
  };
  await tx(active, db => acknowledgeUserStateOperationsInDb(db, binding, [{
    operationId: ownershipAttempt.operationId,
    status: "conflict",
    reason: "chapter-ownership-conflict",
    current: shared(sharedOwnedEntity, readingValue(10), 5),
  }]));
  const [ownershipConflict] = await listUserStateConflictsInDb(active.db, binding);
  await tx(active, db => resolveUserStateLedgerConflictInDb(db, binding, {
    id: ownershipConflict.id, version: ownershipConflict.version, choice: "local",
  }));
  const [ownershipRetry] = await prepare();
  expect(ownershipRetry.baseRevision).toBe(5);
  expect(ownershipRetry.entity).toMatchObject({ chapter: { compositionEntryId: "entry-new" } });
});

it("preserves transitive user_state_category local_id mappings when rememberAlias deletes a duplicate category", async () => {
  active.sql.exec(`INSERT INTO category(id,name,sort,is_system) VALUES(7,'Shared',0,0),(8,'Duplicate',1,0);
    INSERT INTO user_state_category(category_id,local_id) VALUES('canonical-cat',7),('older-alias',8),('pending-cat',8)`);
  await bind();
  for (const op of await prepare()) await ack(op, 1);
  await capture({ name: "Shared", sort: 1, deleted: false }, { kind: "category", categoryId: "pending-cat" });
  const [attempt] = await tx(active, async db => {
    await db.execute("UPDATE user_state_progress SET base_revision=0 WHERE entity_key=$1", [userStateEntityKey({ kind: "category", categoryId: "pending-cat" })]);
    return prepareUserStateOperationsInDb(db, binding);
  });
  await tx(active, db => acknowledgeUserStateOperationsInDb(db, binding, [{
    operationId: attempt.operationId,
    status: "aliased",
    categoryAlias: { from: "pending-cat", to: "canonical-cat" },
    current: shared({ kind: "category", categoryId: "canonical-cat" }, { name: "Shared", sort: 1, deleted: false }, 4),
  }]));
  expect(active.sql.prepare("SELECT id FROM category WHERE id=8").get()).toBeUndefined();
  expect(active.sql.prepare("SELECT category_id AS id,local_id AS localId FROM user_state_category ORDER BY category_id").all()).toEqual([
    { id: "canonical-cat", localId: 7 },
    { id: "older-alias", localId: 7 },
    { id: "pending-cat", localId: 7 },
  ]);
});

it("clears cross-work resume anchors, merges N:1 source chapter intents, and transfers settled source resume on manual merge", async () => {
  const targetWork = { ...work, pluginId: "target", sourceNovelId: "target-book", novelPath: "/target", name: "Target" };
  addWork(active, 2, 21, targetWork);
  active.sql.exec("INSERT INTO chapter(id,novel_id,path,name,chapter_number,position) VALUES(12,1,'/chapter/2','Two','2',2)");
  await bind();

  await updateChapterProgress(11, 40);
  await updateChapterProgress(12, 85);
  await recordUserResume(12, { segmentIndex: 2, segmentCount: 8, offset: 0.4, progress: 85, savedAt: 1000 }, 200);
  await tx(active, db => remapPendingUserStateInDb(db, 1, 2, { 11: 21, 12: 21 }));
  const remapped = await prepare();
  expect(remapped.filter(item => item.entity.kind === "reading" && item.entity.work.pluginId === "source")).toEqual([]);
  const targetReading = remapped.find(item => item.entity.kind === "reading" && item.entity.work.pluginId === "target")!;
  expect(targetReading.value).toMatchObject({ progress: 85 });
  const targetResume = remapped.find(item => item.entity.kind === "resume" && item.entity.work.pluginId === "target")!;
  expect(targetResume.value).toEqual({
    chapter: { chapterPath: "/chapter/1", name: "One" },
    anchor: null,
    openedAt: 200,
  });
  for (const op of remapped) await ack(op, 10);

  const secondSource = { pluginId: "settled-src", sourceNovelId: "settled-1", novelPath: "/settled", name: "Settled" };
  addWork(active, 3, 31, secondSource);
  active.sql.exec("UPDATE novel SET in_library=1,last_read_at=500 WHERE id=3");
  active.sql.exec("UPDATE chapter SET progress=70,read_at=500 WHERE id=31");
  await recordUserResume(31, { segmentIndex: 1, segmentCount: 4, offset: 0.2, progress: 70, savedAt: 500 }, 500);
  for (const op of await prepare()) await ack(op, 11);
  const sourceRef = (reference: UserStateWorkReference, chapterPath = "/chapter/1") => ({
    pluginId: reference.pluginId, novelId: reference.sourceNovelId!, novelPath: reference.novelPath,
    chapterPath, chapterNumber: "1", name: "One", position: 1, page: "1", contentType: "text" as const, releaseTime: null,
  });
  const composition: ChapterCompositionV1 = {
    version: 1, updatedAt: 2, entries: [{
      id: "merged-1", path: "/chapter/1", storageChapterNumber: "1",
      sources: [sourceRef(targetWork), sourceRef(secondSource)], primarySource: 0,
      user: { included: true, order: 1, name: null, chapterNumber: "1" },
    }],
  };
  await applyNovelMergeInDb({
    sourceNovelId: 3, targetNovelId: 2, composition,
    decisions: [{ kind: "map", sourceChapterId: 31, targetChapterPath: "/chapter/1" }],
    preparedDownloads: [],
    readingStateSourcePathByTargetPath: { "/chapter/1": "/chapter/1" },
  });
  const postMergeOps = await prepare();
  expect(postMergeOps).toEqual(expect.arrayContaining([
    expect.objectContaining({
      entity: { kind: "resume", work: secondSource },
      value: { chapter: null, anchor: null, openedAt: null },
    }),
    expect.objectContaining({
      entity: { kind: "resume", work: targetWork },
      value: { chapter: { chapterPath: "/chapter/1", name: "One" }, anchor: null, openedAt: 500 },
    }),
  ]));
});

it("reopens parked category-name-conflict shared records when resolving a category-name-exists conflict", async () => {
  await bind();
  for (const op of await prepare()) await ack(op, 1);
  await insertCategory({ name: "Drama" });
  const localDrama = (active.sql.prepare("SELECT id FROM category WHERE name='Drama'").get() as { id: number }).id;
  const [createOp] = await prepare();
  await ack(createOp, 2);

  // Another device created "SciFi" at revision 3 while this device renamed "Drama" -> "SciFi".
  await updateCategory(localDrama, { name: "SciFi" });
  await applyUserStateReadPage(binding, {
    version: 1,
    workspaceId: binding.workspaceId,
    epoch: binding.epoch,
    through: 3,
    records: [shared({ kind: "category", categoryId: "remote-scifi" }, { name: "SciFi", sort: 1, deleted: false }, 3)],
    nextCursor: 3,
    hasMore: false,
    headRevision: 3,
  });
  await materializePendingUserState(binding);
  expect(active.sql.prepare("SELECT deferred_reason AS reason FROM user_state_record WHERE json_extract(payload,'$.entity.categoryId')='remote-scifi'").get())
    .toEqual({ reason: "category-name-conflict" });

  const [renameOp] = await prepare();
  await acknowledgeUserStateOperations(binding, [{
    operationId: renameOp.operationId,
    status: "conflict",
    reason: "category-name-exists",
    current: shared(renameOp.entity, createOp.value, 2, createOp.operationId),
  }]);
  const [conflict] = await listUserStateConflictsInDb(active.db, binding);
  await tx(active, db => resolveUserStateLedgerConflictInDb(db, binding, {
    id: conflict.id,
    version: conflict.version,
    choice: "local",
    categoryName: "SciFi (Tablet)",
  }));
  await materializePendingUserState(binding);

  expect(active.sql.prepare("SELECT name FROM category WHERE is_system=0 ORDER BY name").all()).toEqual([
    { name: "SciFi" },
    { name: "SciFi (Tablet)" },
  ]);
});

it("applies stored chapter progress before download, settles retired migration sources, and excludes local works", async () => {
  await bind();
  for (const op of await prepare()) await ack(op, 1);

  const undownloadedWork: UserStateWorkReference = {
    pluginId: "source",
    sourceNovelId: "undownloaded-work",
    novelPath: "/undownloaded-work",
    name: "Undownloaded Work",
  };
  active.sql.exec(`
    INSERT INTO novel(id,plugin_id,source_novel_id,path,name,in_library)
      VALUES(5,'source','undownloaded-work','/undownloaded-work','Undownloaded Work',0);
    INSERT INTO chapter(id,novel_id,path,name,chapter_number,position,is_downloaded,content_bytes)
      VALUES(51,5,'norea-folder:1','Chapter 1','1',1,0,0);
  `);

  const retiredWork: UserStateWorkReference = {
    pluginId: "source",
    sourceNovelId: "retired-work",
    novelPath: "/retired-work",
    name: "Retired Work",
  };
  active.sql.prepare("INSERT INTO content_sync_cache(cache_key,payload) VALUES(?,?)").run(
    "norea-content-incoming-migration:op-retired-1",
    JSON.stringify({
      serverUrl: `${binding.serverUrl}/`,
      operationId: "op-retired-1",
      status: "completed",
      source: { pluginId: retiredWork.pluginId, novelId: retiredWork.sourceNovelId, novelPath: retiredWork.novelPath },
    }),
  );

  const localWork: UserStateWorkReference = {
    pluginId: "local",
    sourceNovelId: "local-1",
    novelPath: "/local-1",
    name: "Local Work",
  };
  active.sql.exec(`
    INSERT INTO novel(id,plugin_id,source_novel_id,path,name,in_library,is_local)
      VALUES(6,'local','local-1','/local-1','Local Work',1,1);
    INSERT INTO chapter(id,novel_id,path,name,chapter_number,position,progress)
      VALUES(61,6,'/local-ch-1','Local Chapter 1','1',1,55);
  `);
  await setNovelInLibrary(6, true);
  await recordUserResume(61, null, 900);
  expect(await prepare()).toEqual([]);

  const storedPath = `norea-stored:${"c".repeat(64)}:norea-folder%3A1`;
  await applyUserStateReadPage(binding, {
    version: 1,
    workspaceId: binding.workspaceId,
    epoch: binding.epoch,
    headRevision: 5,
    through: 5,
    nextCursor: 5,
    hasMore: false,
    records: [
      shared({ kind: "reading", work: undownloadedWork, chapter: { chapterPath: storedPath, name: "Chapter 1" } }, readingValue(68), 2),
      shared({ kind: "bookmark", work: undownloadedWork, chapter: { chapterPath: storedPath, name: "Chapter 1" } }, { bookmarked: true }, 3),
      shared({ kind: "reading", work: retiredWork, chapter: { chapterPath: "/retired-1", name: "Retired 1" } }, readingValue(90), 4),
      shared({ kind: "reading", work: localWork, chapter: { chapterPath: "/local-ch-1", name: "Local Chapter 1" } }, readingValue(99), 5),
    ],
  });
  await waitForUserStateDeferredApply();

  expect(active.sql.prepare("SELECT progress,bookmark FROM chapter WHERE id=51").get()).toEqual({ progress: 68, bookmark: 1 });
  expect(active.sql.prepare("SELECT progress FROM chapter WHERE id=61").get()).toEqual({ progress: 55 });
  expect(active.sql.prepare("SELECT revision,applied_revision,deferred_reason FROM user_state_record ORDER BY revision").all()).toEqual([
    { revision: 2, applied_revision: 2, deferred_reason: null },
    { revision: 3, applied_revision: 3, deferred_reason: null },
    { revision: 4, applied_revision: 4, deferred_reason: null },
    { revision: 5, applied_revision: 5, deferred_reason: null },
  ]);
  const status = await getUserStateLedgerStatusInDb(active.db, binding);
  expect(status).toMatchObject({ pending: 0, projectionPending: 0, projectionFailed: 0 });
  expect("projectionParked" in status).toBe(false);
});

it("timestamps acknowledged operations idempotently, prunes expired rows, and preserves attempt history via user_state_progress", async () => {
  active.sql.exec("UPDATE novel SET source_novel_id=NULL WHERE id=1");
  active.sql.exec("INSERT INTO chapter(id,novel_id,path,name,chapter_number,position) VALUES(12,1,'/chapter/2','Two','2',2)");
  await bind();
  await updateChapterProgress(11, 35);
  await updateChapterProgress(12, 40);
  const ops = await prepareUserStateOperationsInDb(active.db, binding, { allowOpaqueIdentity: true });
  expect(ops).toHaveLength(2);
  const [op1, op2] = ops as [UserStateOperation, UserStateOperation];

  await ack(op1, 1);
  const ackRow = active.sql.prepare("SELECT status, acknowledged_at AS acknowledgedAt FROM user_state_operation WHERE operation_id=?").get(op1.operationId) as {
    status: string;
    acknowledgedAt: number | null;
  };
  expect(ackRow.status).toBe("acknowledged");
  expect(ackRow.acknowledgedAt).toBeTypeOf("number");
  expect(ackRow.acknowledgedAt!).toBeGreaterThan(0);

  // Backdate op1 past 7 days and insert a conflict row plus another namespace's acknowledged row.
  const oldTs = Math.floor(Date.now() / 1000) - 8 * 24 * 60 * 60;
  active.sql.prepare("UPDATE user_state_operation SET acknowledged_at=? WHERE operation_id=?").run(oldTs, op1.operationId);
  await acknowledgeUserStateOperationsInDb(active.db, binding, [{ operationId: op2.operationId, status: "conflict", reason: "revision-mismatch", current: null }]);
  expect(active.sql.prepare("SELECT status, acknowledged_at AS acknowledgedAt FROM user_state_operation WHERE operation_id=?").get(op2.operationId))
    .toEqual({ status: "conflict", acknowledgedAt: null });

  active.sql.prepare("INSERT INTO user_state_operation(operation_id,namespace,entity_key,intent_sequence,payload,status,acknowledged_at) VALUES('other-op','other-ns','k',1,'{}','acknowledged',?)").run(oldTs);

  const pruned = await pruneAcknowledgedUserStateOperationsInDb(active.db, binding);
  expect(pruned).toBe(1);
  expect(active.sql.prepare("SELECT operation_id FROM user_state_operation ORDER BY operation_id").all())
    .toEqual([{ operation_id: op2.operationId }, { operation_id: "other-op" }].sort((a, b) => a.operation_id.localeCompare(b.operation_id)));

  // After op1 is pruned, refreshUnattemptedUserStateIdentitiesInDb and remapPendingUserStateInDb must still recognize op1 as attempted.
  active.sql.exec("INSERT INTO chapter(id,novel_id,path,name,chapter_number,position) VALUES(13,1,'/chapter/3','Three','3',3)");
  await updateChapterProgress(13, 55);
  active.sql.exec("UPDATE novel SET source_novel_id='book' WHERE id=1");
  await tx(active, db => refreshUnattemptedUserStateIdentitiesInDb(db));
  const intentsAfterUpgrade = active.sql.prepare("SELECT entity_key AS entityKey, entity_json AS entityJson FROM user_state_intent ORDER BY sequence").all() as {
    entityKey: string;
    entityJson: string;
  }[];
  expect(JSON.parse(intentsAfterUpgrade[0]!.entityJson).work.sourceNovelId).toBeNull();
  expect(JSON.parse(intentsAfterUpgrade[2]!.entityJson).work.sourceNovelId).toBe("book");

  // Capture path-remap before updating chapter 11's path while op1's sequence=1 was pruned.
  active.sql.exec("UPDATE novel SET source_novel_id=NULL WHERE id=1");
  const before = [{ id: 11, novelId: 1, path: "/chapter/1" }];
  active.sql.exec("UPDATE chapter SET path='/chapter/1-renamed' WHERE id=11");
  await tx(active, db => remapUnattemptedChapterPathsInDb(db, before));
  const remappedCh1 = active.sql.prepare("SELECT entity_json AS entityJson FROM user_state_intent WHERE sequence=1").get() as { entityJson: string };
  expect(JSON.parse(remappedCh1.entityJson).chapter.chapterPath).toBe("/chapter/1");

  // A newer unattempted edit (sequence > acknowledged_sequence) on chapter 11 DOES remap.
  await updateChapterProgress(11, 75);
  const before2 = [{ id: 11, novelId: 1, path: "/chapter/1-renamed" }];
  active.sql.exec("UPDATE chapter SET path='/chapter/1-final' WHERE id=11");
  await tx(active, db => remapUnattemptedChapterPathsInDb(db, before2));
  const preparedAfterRemap = await prepareUserStateOperationsInDb(active.db, binding, { allowOpaqueIdentity: true });
  const [latest] = preparedAfterRemap.filter(op => op.entity.kind === "reading" && op.entity.chapter.chapterPath === "/chapter/1-final");
  expect(latest).toBeTruthy();
  expect(latest!.value).toMatchObject({ progress: 75 });
});

it("supports Mode A/B epoch rebind, snapshot reconciliation, and opt-in local 2-A/2-B retention", async () => {
  active.sql.exec("UPDATE novel SET in_library=0 WHERE id=1");
  active.sql.exec("UPDATE chapter SET progress=80, read_at=1650000000 WHERE id=11");
  active.sql.exec("INSERT INTO chapter(id,novel_id,path,name,chapter_number,position,progress,read_at) VALUES(12,1,'/chapter/2','Two','2',2,100,1750000000)");
  await bind();
  expect(await prepare()).toHaveLength(3); // 2 reading + 1 resume

  // Mode A with seedCutoffMs skips /chapter/1 (1650s < 1700s*1000) and seeds /chapter/2 + resume.
  const binding2: UserStateBinding = { ...binding, epoch: "epoch-2" };
  await tx(active, db => rebindUserStateWorkspaceInDb(db, binding2, "reseed", { seedCutoffMs: 1_700_000_000_000, seedAllowed: true }));
  const opsModeA = await tx(active, db => prepareUserStateOperationsInDb(db, binding2));
  expect(opsModeA.some(op => op.entity.kind === "reading" && op.entity.chapter.chapterPath === "/chapter/1")).toBe(false);
  expect(opsModeA.some(op => op.entity.kind === "reading" && op.entity.chapter.chapterPath === "/chapter/2")).toBe(true);

  // Mode B suppresses seeding and clears prior intents/conflicts.
  const binding3: UserStateBinding = { ...binding, epoch: "epoch-3" };
  await tx(active, db => rebindUserStateWorkspaceInDb(db, binding3, "start_fresh", { headRevision: 4 }));
  expect(await tx(active, db => prepareUserStateOperationsInDb(db, binding3))).toEqual([]);

  // Apply local 2-B strip timestamps on chapter 12 (readAt 1750s) vs 2-A non-library prune on chapter 11 (readAt 1650s).
  const affected = await tx(active, db =>
    applyLocalUserStateRetentionInDb(db, {
      pruneNonLibraryDays: 100,
      stripTimestampsDays: 10,
      nowMs: 1_755_000_000_000,
    }),
  );
  expect(affected).toBeGreaterThanOrEqual(2);
  expect(active.sql.prepare("SELECT progress, read_at AS readAt FROM chapter WHERE id=11").get()).toEqual({
    progress: 0,
    readAt: null,
  });
  expect(active.sql.prepare("SELECT progress, read_at AS readAt FROM chapter WHERE id=12").get()).toEqual({
    progress: 100,
    readAt: null,
  });

  // Snapshot reconciliation removes absent records, preserves pending local edits, and cleans dangling aliases.
  const ns3 = JSON.stringify([binding3.serverUrl, binding3.workspaceId, binding3.epoch]);
  const ch1Bookmark: UserStateEntity = { kind: "bookmark", work, chapter: { chapterPath: "/chapter/1", name: "One" } };
  active.sql.exec("UPDATE chapter SET bookmark=1 WHERE id=11");
  await tx(active, db => applyUserStateReadPageInDb(db, binding3, {
    version: 1,
    workspaceId: binding3.workspaceId,
    epoch: binding3.epoch,
    headRevision: 5,
    through: 5,
    nextCursor: 5,
    hasMore: false,
    records: [shared(ch1Bookmark, { bookmarked: true }, 5)],
  }));
  active.sql.prepare("INSERT INTO user_state_alias(namespace,alias_id,canonical_id) VALUES(?,?,?)").run(ns3, "alias-old", "cat-gone");
  await tx(active, db =>
    reconcileUserStateSnapshotInDb(db, binding3, {
      records: [],
      snapshotRevision: 6,
      seedAllowed: false,
      seedCutoffMs: null,
    }),
  );
  expect(active.sql.prepare("SELECT bookmark FROM chapter WHERE id=11").get()).toEqual({ bookmark: 0 });
  expect(active.sql.prepare("SELECT COUNT(*) AS c FROM user_state_alias").get()).toEqual({ c: 0 });
  expect(active.sql.prepare("SELECT cursor FROM user_state_workspace").get()).toEqual({ cursor: 6 });
});

it("protects user_state_private during 2-A/2-B retention and snapshot reconciliation, enforces multi-workspace seedCutoffMs, clears Mode A cutoff, and clears stale pending ops on GC rebase", async () => {
  // 1. Multi-workspace seed=1 intents must obey seedCutoffMs (and seedAllowed=false skips seed=1 intents).
  active.sql.exec("UPDATE chapter SET progress=60, read_at=1600000000 WHERE id=11");
  active.sql.exec("INSERT INTO chapter(id,novel_id,path,name,chapter_number,position,progress,read_at) VALUES(12,1,'/chapter/2','Two','2',2,90,1750000000)");
  await bind();
  const ws2: UserStateBinding = { serverUrl: "https://other.example", workspaceId: "ws-2", epoch: "ep-1" };
  await tx(active, db => bindUserStateWorkspaceInDb(db, ws2, { seedAllowed: true, seedCutoffMs: 1_700_000_000_000 }));
  const ws2Ops = await tx(active, db => prepareUserStateOperationsInDb(db, ws2));
  expect(ws2Ops.some(op => op.entity.kind === "reading" && op.entity.chapter.chapterPath === "/chapter/1")).toBe(false);
  expect(ws2Ops.some(op => op.entity.kind === "reading" && op.entity.chapter.chapterPath === "/chapter/2")).toBe(true);

  const ws3: UserStateBinding = { serverUrl: "https://third.example", workspaceId: "ws-3", epoch: "ep-1" };
  await tx(active, db => bindUserStateWorkspaceInDb(db, ws3, { seedAllowed: false, seedCutoffMs: null }));
  expect(await tx(active, db => prepareUserStateOperationsInDb(db, ws3))).toEqual([]);

  // 2. Mode A idempotent rebind clears seed_cutoff_at back to NULL when seedCutoffMs transitions Some(ts) -> null.
  await tx(active, db => rebindUserStateWorkspaceInDb(db, ws2, "reseed", { seedAllowed: true, seedCutoffMs: 1_700_000_000_000 }));
  await tx(active, db => rebindUserStateWorkspaceInDb(db, ws2, "reseed", { seedAllowed: true, seedCutoffMs: null }));
  const ws2Row = active.sql.prepare("SELECT seed_cutoff_at AS cutoff FROM user_state_workspace WHERE server_url=?").get(ws2.serverUrl) as { cutoff: number | null };
  expect(ws2Row.cutoff).toBeNull();

  // 3. Path-keyed incognito marker protects reading progress across 2-A/2-B retention and snapshot reconciliation after source_novel_id upgrade.
  const privWork: UserStateWorkReference = { pluginId: "priv-src", sourceNovelId: null, novelPath: "/priv", name: "Private Book" };
  addWork(active, 2, 21, privWork);
  active.sql.exec("UPDATE novel SET in_library=0, last_read_at=1600000000 WHERE id=2");
  active.sql.exec("UPDATE chapter SET progress=85, read_at=1600000000 WHERE id=21");
  await tx(active, db => markPrivateChapterProgressInDb(db, 21));
  active.sql.exec("UPDATE novel SET source_novel_id='priv-id' WHERE id=2");

  // Run 2-B stripTimestampsDays (and 2-A when non-library): private chapter is updated locally without deleting user_state_private or leaking intents.
  active.sql.exec("DELETE FROM user_state_intent; DELETE FROM user_state_progress; DELETE FROM user_state_operation;");
  await tx(active, db => applyLocalUserStateRetentionInDb(db, { stripTimestampsDays: 30, nowMs: 1_755_000_000_000 }));
  expect(active.sql.prepare("SELECT progress, read_at AS readAt FROM chapter WHERE id=21").get()).toEqual({ progress: 85, readAt: null });
  expect(active.sql.prepare("SELECT COUNT(*) AS c FROM user_state_private").get()).toEqual({ c: 1 });
  expect(active.sql.prepare("SELECT COUNT(*) AS c FROM user_state_intent WHERE entity_key LIKE '%priv-src%'").get()).toEqual({ c: 0 });

  // Reset read_at and run 2-A + 2-B with stripTimestampsDays < pruneNonLibraryDays: 2-A runs first and prunes older non-library private chapter locally without leaking.
  active.sql.exec("UPDATE chapter SET progress=85, read_at=1600000000 WHERE id=21");
  await tx(active, db => applyLocalUserStateRetentionInDb(db, {
    pruneNonLibraryDays: 100,
    stripTimestampsDays: 10,
    nowMs: 1_755_000_000_000,
  }));
  expect(active.sql.prepare("SELECT progress, read_at AS readAt FROM chapter WHERE id=21").get()).toEqual({ progress: 0, readAt: null });
  expect(active.sql.prepare("SELECT COUNT(*) AS c FROM user_state_private").get()).toEqual({ c: 1 });
  expect(active.sql.prepare("SELECT COUNT(*) AS c FROM user_state_intent WHERE entity_key LIKE '%priv-src%'").get()).toEqual({ c: 0 });

  // 4. Reconcile snapshot with path-keyed user_state_private after source_novel_id upgrade preserves incognito progress.
  active.sql.exec("DELETE FROM user_state_private");
  active.sql.exec("UPDATE novel SET source_novel_id=NULL WHERE id=2");
  active.sql.exec("UPDATE chapter SET progress=90, read_at=1750000000 WHERE id=21");
  await tx(active, db => markPrivateChapterProgressInDb(db, 21));
  active.sql.exec("UPDATE novel SET source_novel_id='priv-id' WHERE id=2");
  const upgradedPrivReading: UserStateEntity = {
    kind: "reading",
    work: { pluginId: "priv-src", sourceNovelId: "priv-id", novelPath: "/priv", name: "Private Book" },
    chapter: { chapterPath: "/chapter/1", name: "One" },
  };
  await tx(active, db => applyUserStateReadPageInDb(db, binding, {
    version: 1, workspaceId: binding.workspaceId, epoch: binding.epoch,
    headRevision: 10, through: 10, nextCursor: 10, hasMore: false,
    records: [shared(upgradedPrivReading, { progress: 10, readAt: 1750000000 }, 10)],
  }));
  await tx(active, db => reconcileUserStateSnapshotInDb(db, binding, {
    records: [], snapshotRevision: 11, seedAllowed: false, seedCutoffMs: null,
  }));
  expect(active.sql.prepare("SELECT progress, read_at AS readAt FROM chapter WHERE id=21").get()).toEqual({
    progress: 90, readAt: 1750000000,
  });

  // 5. Snapshot GC rebasing a pending local edit clears stale status='pending' user_state_operation rows.
  active.sql.exec("DELETE FROM user_state_intent; DELETE FROM user_state_progress; DELETE FROM user_state_operation;");
  const bmEnt: UserStateEntity = { kind: "bookmark", work, chapter: { chapterPath: "/chapter/1", name: "One" } };
  await tx(active, db => applyUserStateReadPageInDb(db, binding, {
    version: 1, workspaceId: binding.workspaceId, epoch: binding.epoch,
    headRevision: 12, through: 12, nextCursor: 12, hasMore: false,
    records: [shared(bmEnt, { bookmarked: false }, 12)],
  }));
  await capture({ bookmarked: true }, bmEnt);
  const [pendingBeforeGc] = await prepare();
  expect(pendingBeforeGc.baseRevision).toBe(12);
  await tx(active, db => reconcileUserStateSnapshotInDb(db, binding, {
    records: [], snapshotRevision: 13, seedAllowed: false, seedCutoffMs: null,
  }));
  const [rebasedOp] = await prepare();
  expect(rebasedOp.baseRevision).toBe(0);
  expect(rebasedOp.operationId).not.toBe(pendingBeforeGc.operationId);
});

it("preserves promoted incognito progress when path-keyed records are GC'd and clears resume on mixed public/private retention", async () => {
  // 1. Path-keyed user_state_record GC after source_novel_id promotion must not wipe promoted incognito chapter progress.
  const privWork: UserStateWorkReference = { pluginId: "priv-src", sourceNovelId: null, novelPath: "/priv", name: "Private Book" };
  addWork(active, 2, 21, privWork);
  active.sql.exec("INSERT INTO chapter(id,novel_id,path,name,chapter_number,position,progress,read_at) VALUES(22,2,'/chapter/2','Two','2',2,65,1740000000)");
  active.sql.exec("UPDATE novel SET in_library=0,last_read_at=1750000000 WHERE id=2");
  active.sql.exec("UPDATE chapter SET progress=91,read_at=1750000000 WHERE id=21");
  await tx(active, db => markPrivateChapterProgressInDb(db, 21));

  await bind();
  const pathPrivReading: UserStateEntity = {
    kind: "reading",
    work: privWork,
    chapter: { chapterPath: "/chapter/1", name: "One" },
  };
  const pathPubReading: UserStateEntity = {
    kind: "reading",
    work: privWork,
    chapter: { chapterPath: "/chapter/2", name: "Two" },
  };
  await tx(active, db => applyUserStateReadPageInDb(db, binding, {
    version: 1,
    workspaceId: binding.workspaceId,
    epoch: binding.epoch,
    headRevision: 10,
    through: 10,
    nextCursor: 10,
    hasMore: false,
    records: [
      shared(pathPrivReading, { progress: 10, readAt: 1750000000 }, 9, "r-9"),
      shared(pathPubReading, { progress: 65, readAt: 1740000000 }, 10, "r-10"),
    ],
  }));

  active.sql.exec("UPDATE novel SET source_novel_id='priv-p-id' WHERE id=2");
  await tx(active, db => reconcileUserStateSnapshotInDb(db, binding, {
    records: [],
    snapshotRevision: 11,
    seedAllowed: false,
    seedCutoffMs: null,
  }));

  expect(active.sql.prepare("SELECT progress, read_at AS readAt FROM chapter WHERE id=21").get()).toEqual({
    progress: 91,
    readAt: 1750000000,
  });
  expect(active.sql.prepare("SELECT progress, read_at AS readAt FROM chapter WHERE id=22").get()).toEqual({
    progress: 0,
    readAt: null,
  });

  // 2. Mixed public+private novel retention emits resume clear without exposing private chapters, while purely private novels stay silent.
  active.sql.exec(`
    INSERT INTO novel(id,plugin_id,source_novel_id,path,name,in_library,last_read_at)
    VALUES (3,'mixed-src','mixed-id','/mixed','Mixed Book',0,1754999000),
           (4,'allpriv-src','allpriv-id','/allpriv','All Priv Book',0,1600000000),
           (5,'mixed2b-src','mixed2b-id','/mixed2b','Mixed 2B Book',1,1754999000);
    INSERT INTO chapter(id,novel_id,path,name,chapter_number,position,progress,read_at)
    VALUES (31,3,'/chapter/1','One','1',1,50,1600000000),
           (32,3,'/chapter/2','Two','2',2,80,1754999000),
           (41,4,'/chapter/1','One','1',1,75,1600000000),
           (51,5,'/chapter/1','One','1',1,70,1750000000),
           (52,5,'/chapter/2','Two','2',2,85,1754999000);
  `);
  await tx(active, async db => {
    await markPrivateChapterProgressInDb(db, 32);
    await markPrivateChapterProgressInDb(db, 41);
    await markPrivateChapterProgressInDb(db, 52);
  });
  active.sql.exec("DELETE FROM user_state_intent; DELETE FROM user_state_progress;");

  await tx(active, db => applyLocalUserStateRetentionInDb(db, {
    pruneNonLibraryDays: 100,
    stripTimestampsDays: 10,
    nowMs: 1_755_000_000_000,
  }));

  expect(active.sql.prepare("SELECT progress, read_at AS readAt FROM chapter WHERE id=31").get()).toEqual({
    progress: 0, readAt: null,
  });
  expect(active.sql.prepare("SELECT progress, read_at AS readAt FROM chapter WHERE id=32").get()).toEqual({
    progress: 80, readAt: 1754999000,
  });
  expect(active.sql.prepare("SELECT progress, read_at AS readAt FROM chapter WHERE id=41").get()).toEqual({
    progress: 0, readAt: null,
  });
  expect(active.sql.prepare("SELECT COUNT(*) AS c FROM user_state_intent WHERE entity_key LIKE '%allpriv-src%'").get()).toEqual({ c: 0 });
  expect(active.sql.prepare("SELECT progress, read_at AS readAt FROM chapter WHERE id=51").get()).toEqual({
    progress: 70, readAt: null,
  });
  expect(active.sql.prepare("SELECT progress, read_at AS readAt FROM chapter WHERE id=52").get()).toEqual({
    progress: 85, readAt: 1754999000,
  });

  const mixedIntents = active.sql.prepare(
    "SELECT entity_json AS entityJson, value_json AS valueJson FROM user_state_intent WHERE entity_key LIKE '%mixed-src%' OR entity_key LIKE '%mixed2b-src%'",
  ).all() as { entityJson: string; valueJson: string }[];
  const parsedMixed = mixedIntents.map(row => ({ entity: JSON.parse(row.entityJson), value: JSON.parse(row.valueJson) }));
  expect(parsedMixed.some(item => item.entity.kind === "reading" && item.entity.chapter.chapterPath === "/chapter/2")).toBe(false);
  expect(parsedMixed.some(item =>
    item.entity.kind === "resume" &&
    item.entity.work.pluginId === "mixed-src" &&
    item.value.chapter === null &&
    item.value.anchor === null &&
    item.value.openedAt === null,
  )).toBe(true);
  expect(parsedMixed.some(item =>
    item.entity.kind === "resume" &&
    item.entity.work.pluginId === "mixed2b-src" &&
    item.value.chapter === null &&
    item.value.anchor === null &&
    item.value.openedAt === null,
  )).toBe(true);
});

it("excludes opaque-identity pending operations from sendablePending", async () => {
  await bind();
  const namespace = canonicalUserStateJson([binding.serverUrl, binding.workspaceId, binding.epoch]);
  const insertPendingOp = (operationId: string, entityKey: string, intentSequence: number, payload: unknown) => {
    active.sql.prepare(
      "INSERT INTO user_state_operation(operation_id,namespace,entity_key,intent_sequence,payload,status) VALUES(?,?,?,?,?,'pending')",
    ).run(operationId, namespace, entityKey, intentSequence, JSON.stringify(payload));
  };

  insertPendingOp("op-missing-work-id", "k-missing-work-id", 1, {
    operationId: "op-missing-work-id",
    entity: { kind: "reading", work: { pluginId: "source", sourceNovelId: null, novelPath: "/book", name: "Book" }, chapter: { chapterPath: "/chapter/1" } },
    value: readingValue(50),
    baseRevision: 0,
  });
  insertPendingOp("op-norea-folder", "k-norea-folder", 2, {
    operationId: "op-norea-folder",
    entity: { kind: "reading", work, chapter: { chapterPath: "norea-folder:slot-1" } },
    value: readingValue(50),
    baseRevision: 0,
  });
  insertPendingOp("op-local-folder-resume", "k-local-folder-resume", 3, {
    operationId: "op-local-folder-resume",
    entity: { kind: "resume", work },
    value: { chapter: { chapterPath: "local-folder:slot-2", name: "Two" }, anchor: null, openedAt: 10 },
    baseRevision: 0,
  });

  expect((await tx(active, db => getUserStateLedgerStatusInDb(db, binding))).sendablePending).toBe(0);

  insertPendingOp("op-sendable-reading", "k-sendable-reading", 4, {
    operationId: "op-sendable-reading",
    entity: reading,
    value: readingValue(80),
    baseRevision: 0,
  });
  insertPendingOp("op-sendable-category", "k-sendable-category", 5, {
    operationId: "op-sendable-category",
    entity: { kind: "category", categoryId: "cat-1" },
    value: { name: "Favorites", sort: 1, deleted: false },
    baseRevision: 0,
  });

  expect((await tx(active, db => getUserStateLedgerStatusInDb(db, binding))).sendablePending).toBe(2);
});

it("preserves offline chapter reading progress against stored-chapter records, path upgrades, and null sourceNovelId on reconnect", async () => {
  await bind();

  // 1. Offline read on canonical /chapter/1 holds an older norea-stored record during pull
  //    and settles it as superseded after /chapter/1 is acknowledged.
  const storedPath = storedChapterPath("1", "a".repeat(64))!;
  const storedReading: UserStateEntity = { kind: "reading", work, chapter: { chapterPath: storedPath, name: "One" } };
  await updateChapterProgress(11, 100);
  const offlineRow = active.sql.prepare("SELECT progress, read_at AS readAt FROM chapter WHERE id=11").get() as { progress: number; readAt: number };
  expect(offlineRow.progress).toBe(100);

  await tx(active, db => applyUserStateReadPageInDb(db, binding, {
    version: 1,
    workspaceId: binding.workspaceId,
    epoch: binding.epoch,
    headRevision: 5,
    through: 5,
    nextCursor: 5,
    hasMore: false,
    records: [shared(storedReading, { progress: 25, readAt: 100 }, 5, "srv-5")],
  }));
  await tx(active, db => projectPendingUserStateInDb(db, binding));

  expect(active.sql.prepare("SELECT progress, read_at AS readAt FROM chapter WHERE id=11").get()).toEqual(offlineRow);
  expect((await tx(active, db => getUserStateLedgerStatusInDb(db, binding))).projectionPending).toBe(0);

  const [readingOp] = (await tx(active, db => prepareUserStateOperationsInDb(db, binding))).filter(op => op.entity.kind === "reading");
  expect(readingOp).toBeDefined();
  await tx(active, db => acknowledgeUserStateOperationsInDb(db, binding, [{
    operationId: readingOp!.operationId,
    status: "applied",
    current: shared(reading, readingOp!.value, 6, readingOp!.operationId),
  }]));
  await tx(active, db => projectPendingUserStateInDb(db, binding));

  expect(active.sql.prepare("SELECT progress, read_at AS readAt FROM chapter WHERE id=11").get()).toEqual(offlineRow);
  expect(active.sql.prepare("SELECT applied_revision AS rev FROM user_state_record WHERE entity_key=?").get(userStateEntityKey(storedReading))).toEqual({ rev: 5 });

  // 2. Offline read on norea-folder:1 remaps when reconcileImportedNovelIdentityInDb upgrades the path,
  //    and is not overwritten by an existing server record at the upgraded path.
  const work2: UserStateWorkReference = { pluginId: "source", sourceNovelId: "book-2", novelPath: "/book-2", name: "Book 2" };
  active.sql.exec("INSERT INTO novel(id,plugin_id,source_novel_id,path,name) VALUES(2,'source','book-2','/book-2','Book 2')");
  active.sql.exec("INSERT INTO chapter(id,novel_id,path,name,chapter_number,position,progress,read_at) VALUES(21,2,'norea-folder:1','One','1',1,15,100)");
  await updateChapterProgress(21, 100);
  const offlineRow2 = active.sql.prepare("SELECT progress, read_at AS readAt FROM chapter WHERE id=21").get() as { progress: number; readAt: number };

  await tx(active, db => reconcileImportedNovelIdentityInDb(db, { pluginId: "source", path: "/book-2" }, [{ path: "/book-2/ch-1", chapterNumber: "1" }]));
  const work2Reading: UserStateEntity = { kind: "reading", work: work2, chapter: { chapterPath: "/book-2/ch-1", name: "One" } };
  await tx(active, db => applyUserStateReadPageInDb(db, binding, {
    version: 1,
    workspaceId: binding.workspaceId,
    epoch: binding.epoch,
    headRevision: 7,
    through: 7,
    nextCursor: 7,
    hasMore: false,
    records: [shared(work2Reading, { progress: 15, readAt: 100 }, 7, "srv-7")],
  }));
  await tx(active, db => projectPendingUserStateInDb(db, binding));

  expect(active.sql.prepare("SELECT path, progress, read_at AS readAt FROM chapter WHERE id=21").get()).toEqual({
    path: "/book-2/ch-1",
    ...offlineRow2,
  });

  // 3. Offline read recorded while source_novel_id is NULL is held once source_novel_id is populated.
  const work3Null: UserStateWorkReference = { pluginId: "source", sourceNovelId: null, novelPath: "/book-3", name: "Book 3" };
  const work3Id: UserStateWorkReference = { ...work3Null, sourceNovelId: "book-3" };
  addWork(active, 3, 31, work3Null);
  await updateChapterProgress(31, 100);
  const offlineRow3 = active.sql.prepare("SELECT progress, read_at AS readAt FROM chapter WHERE id=31").get() as { progress: number; readAt: number };
  active.sql.exec("UPDATE novel SET source_novel_id='book-3' WHERE id=3");

  const work3Reading: UserStateEntity = { kind: "reading", work: work3Id, chapter: { chapterPath: "/chapter/1", name: "One" } };
  await tx(active, db => applyUserStateReadPageInDb(db, binding, {
    version: 1,
    workspaceId: binding.workspaceId,
    epoch: binding.epoch,
    headRevision: 8,
    through: 8,
    nextCursor: 8,
    hasMore: false,
    records: [shared(work3Reading, { progress: 10, readAt: 100 }, 8, "srv-8")],
  }));

  expect((await tx(active, db => getUserStateLedgerStatusInDb(db, binding))).projectionPending).toBe(0);
  await tx(active, db => projectPendingUserStateInDb(db, binding));
  expect(active.sql.prepare("SELECT progress, read_at AS readAt FROM chapter WHERE id=31").get()).toEqual(offlineRow3);

  // 4. Snapshot reconciliation preserves a pending offline norea-folder:1 read when its norea-stored record is GC'd.
  const work4: UserStateWorkReference = { pluginId: "source", sourceNovelId: "book-4", novelPath: "/book-4", name: "Book 4" };
  active.sql.exec("INSERT INTO novel(id,plugin_id,source_novel_id,path,name) VALUES(4,'source','book-4','/book-4','Book 4')");
  active.sql.exec("INSERT INTO chapter(id,novel_id,path,name,chapter_number,position,is_downloaded,content_bytes,progress,read_at) VALUES(41,4,'norea-folder:1','One','1',1,0,0,40,100)");
  const storedWork4: UserStateEntity = { kind: "reading", work: work4, chapter: { chapterPath: storedPath, name: "One" } };
  await tx(active, db => applyUserStateReadPageInDb(db, binding, {
    version: 1,
    workspaceId: binding.workspaceId,
    epoch: binding.epoch,
    headRevision: 9,
    through: 9,
    nextCursor: 9,
    hasMore: false,
    records: [shared(storedWork4, { progress: 40, readAt: 100 }, 9, "srv-9")],
  }));
  await tx(active, db => projectPendingUserStateInDb(db, binding));
  await updateChapterProgress(41, 100);
  const offlineRow4 = active.sql.prepare("SELECT progress, read_at AS readAt FROM chapter WHERE id=41").get() as { progress: number; readAt: number };
  const folderKey4 = userStateEntityKey({ kind: "reading", work: work4, chapter: { chapterPath: "norea-folder:1", name: "One" } });
  active.sql.prepare("UPDATE user_state_progress SET base_revision=9 WHERE entity_key=?").run(folderKey4);

  await tx(active, db => reconcileUserStateSnapshotInDb(db, binding, {
    records: [],
    snapshotRevision: 12,
    seedAllowed: false,
    seedCutoffMs: null,
  }));

  expect(active.sql.prepare("SELECT progress, read_at AS readAt FROM chapter WHERE id=41").get()).toEqual(offlineRow4);
  expect(active.sql.prepare("SELECT base_revision AS baseRevision FROM user_state_progress WHERE entity_key=?").get(folderKey4)).toEqual({ baseRevision: 0 });
});
