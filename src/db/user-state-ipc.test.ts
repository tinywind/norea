import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const runtimeState = vi.hoisted(() => ({ tauri: true }));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

vi.mock("../lib/tauri-runtime", () => ({
  isTauriRuntime: () => runtimeState.tauri,
  isAndroidRuntime: () => false,
}));

import { invoke } from "@tauri-apps/api/core";
import type { UserStateBinding, UserStateOperation } from "../lib/user-state/types";
import type { DbMutationEnvelope } from "./ipc";
import {
  abortUserStateSnapshotStage,
  acknowledgeUserStateOperations,
  appendUserStateSnapshotStage,
  applyLocalUserStateRetention,
  applyUserStateReadPage,
  assertUserStateAvailable,
  beginUserStateSnapshotStage,
  bindUserStateWorkspace,
  commitUserStateSnapshotStage,
  getUserStateBinding,
  getUserStateCursor,
  getUserStateLedgerStatus,
  getUserStateRestorePaused,
  listUserStateConflicts,
  listUserStateDeferred,
  materializePendingUserState,
  prepareUserStateOperations,
  pruneUserStateOperations,
  rebindUserStateWorkspace,
  reconcileUserStateSnapshot,
  recordUserResume,
  recordUserResumeCleared,
  resolveUserStateLedgerConflict,
  resumeUserStateAfterRestore,
  setUserStateActiveServer,
  subscribeUserStateApplied,
  subscribeUserStateChanges,
  subscribeUserStateLedgerChanges,
  USER_STATE_OPERATION_RETENTION_SECS,
} from "./user-state";
import { waitForUserStateDeferredApply } from "./user-state-core";

const binding: UserStateBinding = {
  serverUrl: "https://sync.example",
  workspaceId: "workspace-a",
  epoch: "epoch-a",
};

describe("user-state Rust IPC wrappers", () => {
  beforeEach(() => {
    runtimeState.tauri = true;
    vi.mocked(invoke).mockReset().mockResolvedValue(undefined);
    setUserStateActiveServer(null);
    vi.mocked(invoke).mockClear();
  });

  afterEach(async () => {
    vi.mocked(invoke).mockReset().mockResolvedValue(undefined);
    setUserStateActiveServer(null);
    await waitForUserStateDeferredApply();
  });

  it("routes ledger queries and mutations through typed Rust commands and propagates mutation effects", async () => {
    const ledgerEvents: number[] = [];
    const changePriorities: string[] = [];
    const appliedEvents: unknown[] = [];
    const unsubLedger = subscribeUserStateLedgerChanges(() => {
      ledgerEvents.push(ledgerEvents.length + 1);
    });
    const unsubChanges = subscribeUserStateChanges(priority => {
      changePriorities.push(priority);
    });
    const unsubApplied = subscribeUserStateApplied(effects => {
      appliedEvents.push(effects);
    });

    try {
      setUserStateActiveServer(binding.serverUrl);
      vi.mocked(invoke).mockImplementation(async (command: string) => {
        switch (command) {
          case "db_user_state_get_binding":
            return binding;
          case "db_user_state_bind_workspace":
            return {
              value: null,
              effects: { userStateLedgerChanged: true },
            } satisfies DbMutationEnvelope<null>;
          case "db_user_state_prepare_operations":
            return {
              value: [
                {
                  operationId: "op-1",
                  entity: {
                    kind: "reading",
                    work: {
                      pluginId: "src",
                      sourceNovelId: "novel-1",
                      novelPath: "/novel-1",
                      name: "Novel 1",
                    },
                    chapter: { chapterPath: "/ch/1", name: "Ch 1" },
                  },
                  baseRevision: 0,
                  value: { progress: 50, readAt: null },
                },
              ],
              effects: { userStateLedgerChanged: true },
            } satisfies DbMutationEnvelope<UserStateOperation[]>;
          case "db_user_state_get_cursor":
            return { cursor: 2, through: 2 };
          case "db_user_state_get_ledger_status":
            return {
              cursor: 2,
              through: 2,
              pending: 1,
              conflicts: 0,
              deferred: 0,
              projectionPending: 0,
              projectionFailed: 0,
              lastSuccessAt: 1000,
              pausedAfterRestore: false,
            };
          case "db_user_state_list_conflicts":
          case "db_user_state_list_deferred":
            return [];
          case "db_user_state_record_resume":
            return {
              value: null,
              effects: { userStatePriority: "reading" },
            } satisfies DbMutationEnvelope<null>;
          case "db_user_state_record_resume_cleared":
          case "db_user_state_resume_after_restore":
            return {
              value: null,
              effects: { userStateLedgerChanged: true },
            } satisfies DbMutationEnvelope<null>;
          case "db_user_state_get_restore_paused":
            return false;
          case "db_user_state_assert_available":
            return null;
          case "db_user_state_apply_read_page":
          case "db_user_state_resolve_conflict":
            return {
              value: { resumes: [] },
              effects: { userStateLedgerChanged: true },
            };
          case "db_user_state_prune_operations":
            return {
              value: 3,
              effects: { userStateLedgerChanged: true },
            };
          case "db_user_state_project_pending":
            return {
              value: {
                resumes: [
                  { novelId: 7, chapterId: 70, anchor: null, openedAt: 42 },
                ],
              },
              effects: { userStateLedgerChanged: true },
            };
          default:
            throw new Error(`Unexpected command: ${command}`);
        }
      });

      expect(await getUserStateBinding()).toEqual(binding);
      await bindUserStateWorkspace(binding);
      const ops = await prepareUserStateOperations(binding, { limit: 10 });
      expect(ops).toHaveLength(1);
      expect(await getUserStateCursor(binding)).toEqual({
        cursor: 2,
        through: 2,
      });
      expect(await getUserStateLedgerStatus(binding)).toMatchObject({
        cursor: 2,
        pending: 1,
      });
      expect(await listUserStateConflicts(binding)).toEqual([]);
      expect(await listUserStateDeferred(binding)).toEqual([]);
      await recordUserResume(70, null, 120);
      expect(changePriorities).toEqual(["reading"]);
      await recordUserResumeCleared(7);
      expect(await getUserStateRestorePaused()).toBe(false);
      await assertUserStateAvailable();
      await resumeUserStateAfterRestore();
      await applyUserStateReadPage(binding, {
        version: 1,
        workspaceId: binding.workspaceId,
        epoch: binding.epoch,
        headRevision: 1,
        through: 1,
        nextCursor: 1,
        hasMore: false,
        records: [],
      });
      await resolveUserStateLedgerConflict(binding, {
        id: "c1",
        version: "v1",
        choice: "local",
      });
      const projected = await materializePendingUserState(binding);
      expect(projected).toEqual({
        resumes: [{ novelId: 7, chapterId: 70, anchor: null, openedAt: 42 }],
      });
      expect(appliedEvents).toEqual([
        {
          resumes: [{ novelId: 7, chapterId: 70, anchor: null, openedAt: 42 }],
        },
      ]);
      expect(await pruneUserStateOperations(binding)).toBe(3);
      expect(invoke).toHaveBeenCalledWith("db_user_state_prune_operations", {
        binding,
        olderThanSecs: USER_STATE_OPERATION_RETENTION_SECS,
      });
      vi.mocked(invoke).mockRejectedValueOnce(
        new Error(
          "Operation retention age must be a non-negative number of seconds.",
        ),
      );
      await expect(pruneUserStateOperations(binding, -1)).rejects.toThrow(
        /non-negative/,
      );
      expect(ledgerEvents.length).toBeGreaterThanOrEqual(7);
    } finally {
      unsubLedger();
      unsubChanges();
      unsubApplied();
    }
  });

  it("chunks acknowledgeUserStateOperations into 128-receipt batches and coalesces ledger notifications", async () => {
    const batches: number[] = [];
    let ledgerEvents = 0;
    const unsubscribe = subscribeUserStateLedgerChanges(() => {
      ledgerEvents += 1;
    });
    vi.mocked(invoke).mockImplementation(
      async (command: string, args?: unknown) => {
        if (command === "db_user_state_acknowledge_operations") {
          const payload = args as { results: unknown[] };
          batches.push(payload.results.length);
          return {
            value: { resumes: [] },
            effects: { userStateLedgerChanged: true },
          };
        }
        throw new Error(`Unexpected command: ${command}`);
      },
    );

    try {
      const results = Array.from({ length: 260 }, (_, idx) => ({
        operationId: `op-${idx}`,
        status: "applied" as const,
        current: null,
      }));
      await acknowledgeUserStateOperations(binding, results);
      expect(batches).toEqual([128, 128, 4]);
      expect(ledgerEvents).toBe(1);
    } finally {
      unsubscribe();
    }
  });

  it("retries pool timed out errors during acknowledgeUserStateOperations and forwards committed read mode", async () => {
    let ackAttempts = 0;
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      if (command === "db_user_state_acknowledge_operations") {
        ackAttempts += 1;
        if (ackAttempts === 1) {
          throw new Error("db tx: begin immediate: pool timed out while waiting for an open connection");
        }
        return {
          value: { resumes: [] },
          effects: { userStateLedgerChanged: true },
        };
      }
      if (command === "db_user_state_get_binding") return binding;
      if (command === "db_user_state_get_ledger_status") {
        return {
          cursor: 1,
          through: null,
          pending: 0,
          conflicts: 0,
          deferred: 0,
          projectionPending: 0,
          projectionFailed: 0,
          lastSuccessAt: null,
          pausedAfterRestore: false,
        };
      }
      if (command === "db_user_state_list_conflicts") return [];
      throw new Error(`Unexpected command: ${command}`);
    });

    await acknowledgeUserStateOperations(binding, [
      { operationId: "op-retry", status: "applied", current: null },
    ]);
    expect(ackAttempts).toBe(2);

    await getUserStateBinding(binding.serverUrl, "committed");
    await getUserStateLedgerStatus(binding, "committed");
    await listUserStateConflicts(binding, "committed");
    expect(invoke).toHaveBeenCalledWith("db_user_state_get_binding", {
      serverUrl: binding.serverUrl,
      mode: "committed",
    });
    expect(invoke).toHaveBeenCalledWith("db_user_state_get_ledger_status", {
      binding,
      mode: "committed",
    });
    expect(invoke).toHaveBeenCalledWith("db_user_state_list_conflicts", {
      binding,
      mode: "committed",
    });
  });

  it("chunks materializePendingUserState while hasMore is true and skips failed entity keys", async () => {
    const calls: unknown[] = [];
    vi.mocked(invoke).mockImplementation(
      async (command: string, args?: unknown) => {
        if (command === "db_user_state_project_pending") {
          calls.push(args);
          if (calls.length === 1) {
            return {
              value: {
                resumes: [{ novelId: 1, chapterId: 10, anchor: null, openedAt: 10 }],
                hasMore: true,
                failedEntityKeys: ["[\"reading\",\"err\"]"],
              },
              effects: { userStateLedgerChanged: true },
            };
          }
          return {
            value: {
              resumes: [{ novelId: 2, chapterId: 20, anchor: null, openedAt: 20 }],
              hasMore: false,
            },
            effects: { userStateLedgerChanged: true },
          };
        }
        throw new Error(`Unexpected command: ${command}`);
      },
    );

    const effects = await materializePendingUserState(binding);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ binding, limit: 256 });
    expect((calls[0] as { skipEntityKeys?: unknown }).skipEntityKeys).toBeUndefined();
    expect(calls[1]).toMatchObject({
      binding,
      limit: 256,
      skipEntityKeys: ["[\"reading\",\"err\"]"],
    });
    expect(effects).toEqual({
      resumes: [
        { novelId: 1, chapterId: 10, anchor: null, openedAt: 10 },
        { novelId: 2, chapterId: 20, anchor: null, openedAt: 20 },
      ],
    });
  });

  it("routes rebind, snapshot reconciliation, and local retention commands through typed Rust IPC", async () => {
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      switch (command) {
        case "db_user_state_rebind_workspace":
          return { value: null, effects: { userStateLedgerChanged: true } };
        case "db_user_state_reconcile_snapshot":
          return {
            value: { resumes: [{ novelId: 3, chapterId: null, anchor: null, openedAt: null }] },
            effects: { userStateLedgerChanged: true },
          };
        case "db_user_state_apply_local_retention":
          return { value: 4, effects: { userStateLedgerChanged: true } };
        default:
          throw new Error(`Unexpected command: ${command}`);
      }
    });

    await rebindUserStateWorkspace(binding, "reseed", { seedCutoffMs: 1_700_000_000_000, seedAllowed: true });
    expect(invoke).toHaveBeenCalledWith("db_user_state_rebind_workspace", {
      binding,
      mode: "reseed",
      seedCutoffMs: 1_700_000_000_000,
      seedAllowed: true,
    });

    const effects = await reconcileUserStateSnapshot(binding, {
      records: [],
      snapshotRevision: 9,
      seedAllowed: false,
      seedCutoffMs: null,
    });
    expect(effects.resumes).toHaveLength(1);
    expect(invoke).toHaveBeenCalledWith("db_user_state_reconcile_snapshot", {
      binding,
      records: [],
      snapshotRevision: 9,
      seedAllowed: false,
      seedCutoffMs: null,
      skippedChapterIds: [],
    });

    const affected = await applyLocalUserStateRetention({
      pruneNonLibraryDays: 90,
      stripTimestampsDays: 180,
      nowMs: 1_750_000_000_000,
    });
    expect(affected).toBe(4);
    expect(invoke).toHaveBeenCalledWith("db_user_state_apply_local_retention", {
      pruneNonLibraryDays: 90,
      stripTimestampsDays: 180,
      nowMs: 1_750_000_000_000,
    });
  });

  it("streams snapshot pages across bounded IPC chunks and routes stage begin/commit/abort", async () => {
    const appendedChunks: unknown[][] = [];
    vi.mocked(invoke).mockImplementation(async (command: string, args?: unknown) => {
      const payload = (args ?? {}) as Record<string, unknown>;
      switch (command) {
        case "db_user_state_snapshot_stage_begin":
          return "stage-uuid-1";
        case "db_user_state_snapshot_stage_append": {
          const records = (payload.records as unknown[]) ?? [];
          appendedChunks.push(records);
          return appendedChunks.reduce((sum, chunk) => sum + chunk.length, 0);
        }
        case "db_user_state_snapshot_stage_commit":
          return {
            value: { resumes: [{ novelId: 5, chapterId: 50, anchor: null, openedAt: 100 }] },
            effects: { userStateLedgerChanged: true },
          };
        case "db_user_state_snapshot_stage_abort":
          return null;
        default:
          throw new Error(`Unexpected command: ${command}`);
      }
    });

    const stageId = await beginUserStateSnapshotStage(binding);
    expect(stageId).toBe("stage-uuid-1");
    expect(invoke).toHaveBeenCalledWith("db_user_state_snapshot_stage_begin", { binding });

    const records = Array.from({ length: 5 }, (_, index) => ({
      entity: {
        kind: "bookmark" as const,
        work: { pluginId: "source", sourceNovelId: "1", novelPath: "/book/1", name: "Book" },
        chapter: { chapterPath: `/ch/${index + 1}` },
      },
      value: { bookmarked: true },
      revision: index + 1,
      operationId: `op-${index + 1}`,
      updatedAt: 100 + index,
      deviceId: "device-1",
      deviceName: "Device",
    }));

    const stagedCount = await appendUserStateSnapshotStage(stageId, binding, records, {
      maxRecords: 2,
      maxBytes: 1024 * 1024,
    });
    expect(stagedCount).toBe(5);
    expect(appendedChunks.map(chunk => chunk.length)).toEqual([2, 2, 1]);

    appendedChunks.length = 0;
    await appendUserStateSnapshotStage(stageId, binding, records.slice(0, 2), {
      maxRecords: 100,
      maxBytes: 10,
    });
    expect(appendedChunks.map(chunk => chunk.length)).toEqual([1, 1]);

    appendedChunks.length = 0;
    expect(await appendUserStateSnapshotStage(stageId, binding, [])).toBe(0);
    expect(appendedChunks).toHaveLength(0);

    const effects = await commitUserStateSnapshotStage(stageId, binding, {
      snapshotRevision: 15,
      seedAllowed: false,
      seedCutoffMs: 1_700_000_000_000,
    });
    expect(effects.resumes).toHaveLength(1);
    expect(invoke).toHaveBeenCalledWith("db_user_state_snapshot_stage_commit", {
      stageId,
      binding,
      snapshotRevision: 15,
      seedAllowed: false,
      seedCutoffMs: 1_700_000_000_000,
      skippedChapterIds: [],
    });

    await abortUserStateSnapshotStage(stageId);
    expect(invoke).toHaveBeenCalledWith("db_user_state_snapshot_stage_abort", { stageId });
  });
});
