import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LibraryDownloadChapter } from "../../db/queries/chapter";
import type { StoredChapterDownloadFailure } from "../../db/queries/chapter-download-failure";
import type { NovelDownloadGoal, RememberedNovelChapter } from "../../db/queries/novel-download-goal";
import type { ChapterDownloadJob } from "../tasks/chapter-download";
import { VpnDownloadCoordinator, type VpnDownloadRuntime } from "../tasks/vpn-download-coordinator";
import type { VpnDownloadPlan, VpnDownloadProfile, VpnDownloadRangeState } from "../tasks/vpn-download-types";
import { goalReadingChapterId, goalTargetChapters } from "./goal-targets";

const state = vi.hoisted(() => ({
  novels: [] as { id: number; pluginId: string; path: string; name: string; lastReadAt: number | null; goal: null }[],
  chapters: new Map<number, LibraryDownloadChapter[]>(),
  ownedByVpn: new Set<number>(),
  failures: new Map<number, StoredChapterDownloadFailure>(),
  excluded: new Set<number>(),
  submitted: [] as { key: string; novelIds: readonly number[]; prepare: (signal: AbortSignal) => Promise<{ jobs: ChapterDownloadJob[] }> }[],
  events: [] as string[],
  excludeHook: null as ((ids: readonly number[]) => Promise<void>) | null,
}));

vi.mock("../../db/queries/chapter", () => ({
  hasStoredChapterContent: (row: { isDownloaded: boolean; contentBytes: number }) => row.isDownloaded || row.contentBytes > 0,
  listDownloadGoalWindowChapters: vi.fn(
    async (
      novelIds: readonly number[],
      goal: NovelDownloadGoal,
      remembered: readonly RememberedNovelChapter[],
    ) => {
      const rememberedByNovel = new Map(remembered.map((entry) => [entry.novelId, entry.chapterId]));
      const byNovel = new Map<number, LibraryDownloadChapter[]>();
      for (const novelId of novelIds) {
        const chapters = state.chapters.get(novelId) ?? [];
        const anchor = goalReadingChapterId(chapters, rememberedByNovel.get(novelId));
        byNovel.set(novelId, goalTargetChapters(goal, chapters, anchor));
      }
      return byNovel;
    },
  ),
}));

vi.mock("../../db/queries/chapter-download-failure", () => ({
  listChapterDownloadFailures: vi.fn(async () => [...state.failures.values()]),
  recordChapterDownloadFailure: vi.fn(async (input: {
    chapterId: number;
    pluginId: string;
    failureClass: StoredChapterDownloadFailure["failureClass"];
    messageSummary: string;
    challengeUrl?: string;
    jobJson: string;
    now: number;
  }) => {
    const row: StoredChapterDownloadFailure = {
      chapterId: input.chapterId,
      pluginId: input.pluginId,
      failureClass: input.failureClass,
      messageSummary: input.messageSummary,
      challengeUrl: input.challengeUrl ?? null,
      attempts: 1,
      nextRetryAt: null,
      jobJson: input.jobJson,
      updatedAt: input.now,
    };
    state.failures.set(input.chapterId, row);
    return row;
  }),
  clearChapterDownloadFailures: vi.fn(async (ids: readonly number[]) => {
    state.events.push(`clear-failures:${ids.join(",")}`);
    let cleared = 0;
    for (const id of ids) {
      if (state.failures.delete(id)) cleared++;
    }
    return cleared;
  }),
}));

vi.mock("../../db/queries/novel-download-goal", () => ({
  listDownloadGoalNovels: vi.fn(async (_filter: unknown, ids?: readonly number[]) =>
    state.novels.filter((novel) => !ids || ids.includes(novel.id))),
  listGoalNovelIdsForDownloadScope: vi.fn(async () => []),
  setNovelDownloadGoals: vi.fn(async () => 0),
  resumeStoppedNovelDownloadGoals: vi.fn(async () => []),
  excludeChaptersFromDownloadGoals: vi.fn(async (ids: readonly number[]) => {
    state.events.push(`exclude-start:${ids.join(",")}`);
    if (state.excludeHook) await state.excludeHook(ids);
    for (const id of ids) state.excluded.add(id);
    state.events.push(`exclude-done:${ids.join(",")}`);
  }),
  listDownloadGoalExcludedChapterIdsByNovels: vi.fn(async () => [...state.excluded]),
}));

vi.mock("../../i18n", () => ({ translate: (_locale: string, key: string) => key }));
vi.mock("../../store/appearance", () => ({ useAppearanceStore: { getState: () => ({ appLocale: "en" }) } }));
vi.mock("../content-sync/server-lane", () => ({
  planServerLaneJobs: vi.fn(async (_novel: unknown, jobs: ChapterDownloadJob[]) => jobs),
}));
vi.mock("../network", async () => {
  const { create: createStore } = await import("zustand");
  return { useNetworkStore: createStore(() => ({ revision: 0 })) };
});
vi.mock("../plugins/manager", () => ({
  pluginManager: {
    loadInstalledFromDb: vi.fn(async () => undefined),
    getPlugin: (id: string) => ({ id, name: "Source" }),
  },
}));
vi.mock("../tasks/chapter-download", () => ({
  cancelChapterDownloadTasks: vi.fn(async () => undefined),
  discardQueuedChapterDownloads: vi.fn(async () => undefined),
  getChapterDownloadStatus: vi.fn(() => undefined),
  isChapterDownloadQueued: (id: number) => state.ownedByVpn.has(id),
  promoteQueuedChapterDownloads: vi.fn(() => new Set<number>()),
  subscribeChapterDownloads: () => () => undefined,
  waitForChapterDownloadQueueRestoration: async () => undefined,
}));
vi.mock("../tasks/chapter-download-requests", () => ({
  cancelChapterDownloadRequest: vi.fn(),
  submitChapterDownloadRequest: vi.fn((input: (typeof state.submitted)[number]) => {
    state.submitted.push(input);
    return { id: `request-${state.submitted.length}`, materialized: Promise.resolve(), promise: Promise.resolve() };
  }),
}));
vi.mock("../tasks/scheduler", () => ({
  taskScheduler: {
    setAutomaticWorkPaused: vi.fn(),
    getSnapshot: () => ({ records: [] }),
    subscribeEvents: () => () => undefined,
  },
}));
vi.mock("../updates/update-index-events", () => ({ subscribeUpdatesIndexChanges: () => () => undefined }));
vi.mock("./legacy-read-ahead", () => ({ migrateLegacyReadAhead: vi.fn(async () => undefined) }));
vi.mock("./budget", async (importOriginal) => ({
  ...await importOriginal<typeof import("./budget")>(),
  readDownloadBudgetStatus: async () => ({ metered: false, powerSave: false, freeBytes: null }),
}));

import { excludeChaptersFromDownloadGoals } from "../../db/queries/novel-download-goal";
import { useDownloadGoalSettingsStore } from "../../store/download-goals";
import { useReaderStore } from "../../store/reader";
import {
  forgetChapterDownloadFailures,
  refreshChapterDownloadFailures,
} from "../tasks/chapter-download-failures";
import {
  reconcileDownloadGoals,
  resetDownloadGoalsForTests,
  startDownloadGoals,
  waitForDownloadGoalReconcile,
} from "./goal-service";

function chapterRow(id: number, novelId: number, extra: Partial<LibraryDownloadChapter> = {}): LibraryDownloadChapter {
  return {
    id,
    novelId,
    path: `/chapter/${id}`,
    name: `Chapter ${id}`,
    position: id,
    chapterNumber: String(id),
    page: "1",
    bookmark: false,
    progress: 0,
    isDownloaded: false,
    sourceContentType: "html",
    contentType: "html",
    contentBytes: 0,
    mediaBytes: 0,
    mediaRepairNeeded: false,
    releaseTime: null,
    readAt: null,
    createdAt: null,
    foundAt: 1,
    updatedAt: 1,
    isDownloadQueued: false,
    ...extra,
  };
}

function failureRow(chapterId: number, planId: string, rangeId: string): StoredChapterDownloadFailure {
  return {
    chapterId,
    pluginId: "source",
    failureClass: "content",
    messageSummary: "content-not-found: Chapter content selector did not match.",
    challengeUrl: null,
    attempts: 1,
    nextRetryAt: null,
    jobJson: JSON.stringify({ id: chapterId, pluginId: "source", vpnPlanId: planId, vpnRangeId: rangeId }),
    updatedAt: 1,
  };
}

function makeRange(id: string, selectedChapterIds: number[], extra: Partial<VpnDownloadRangeState> = {}): VpnDownloadRangeState {
  return {
    id,
    startChapterId: selectedChapterIds[0]!,
    endChapterId: selectedChapterIds[selectedChapterIds.length - 1]!,
    chapterIds: [...selectedChapterIds],
    selectedChapterIds: [...selectedChapterIds],
    checkpoint: 0,
    phase: "paused",
    userPaused: false,
    pauseReason: "chapter-failed",
    profileId: null,
    profileHash: null,
    attemptedProfileIds: [],
    attemptProfileId: null,
    generation: 1,
    challenge: null,
    ...extra,
  };
}

function makePlan(id: string, novelId: number, ranges: VpnDownloadRangeState[]): VpnDownloadPlan {
  return {
    id,
    batchId: "batch-1",
    pluginId: "source",
    novelId,
    title: `Novel ${novelId}`,
    mode: "parallel",
    policies: { captcha: "pause", cloudflare: "pause" },
    createdAt: novelId,
    revision: 1,
    ranges,
  };
}

function syncOwnedChapters(coordinator: VpnDownloadCoordinator): void {
  state.ownedByVpn.clear();
  for (const plan of coordinator.getPlans()) {
    for (const range of plan.ranges) {
      if (range.phase === "cancelled") continue;
      for (const id of range.selectedChapterIds.slice(range.checkpoint)) {
        state.ownedByVpn.add(id);
      }
    }
  }
}

function createHarnessRuntime(plans: VpnDownloadPlan[]): VpnDownloadRuntime {
  const stored = new Map(plans.map((plan) => [plan.id, structuredClone(plan)]));
  const profiles: VpnDownloadProfile[] = [
    { id: "p1", hash: "h1", ip: "192.0.2.1", protocol: "tcp" },
  ];
  return {
    generationFloor: async () => 0,
    loadPlans: async () => [...stored.values()].map((plan) => structuredClone(plan)),
    createPlan: async (plan) => { stored.set(plan.id, structuredClone(plan)); },
    loadJobs: async (planId, rangeId) => {
      const plan = stored.get(planId)!;
      const range = plan.ranges.find((item) => item.id === rangeId)!;
      return range.selectedChapterIds.slice(range.checkpoint).map((id) => ({
        id,
        pluginId: plan.pluginId,
        novelId: plan.novelId,
        novelName: plan.title,
        chapterPath: `/chapter/${id}`,
        title: `Chapter ${id}`,
        vpnPlanId: plan.id,
        vpnRangeId: range.id,
      }));
    },
    updatePlan: async (plan, expectedRevision) => {
      const current = stored.get(plan.id)!;
      if (current.revision !== expectedRevision) throw new Error("Stale revision");
      const saved = { ...structuredClone(plan), revision: expectedRevision + 1 };
      stored.set(plan.id, saved);
      return structuredClone(saved);
    },
    settleChapter: async (planId, rangeId, chapterId, expectedGeneration) => {
      const next = structuredClone(stored.get(planId)!);
      const range = next.ranges.find((item) => item.id === rangeId)!;
      if (range.generation !== expectedGeneration || range.selectedChapterIds[range.checkpoint] !== chapterId) {
        throw new Error("Stale settlement");
      }
      range.checkpoint++;
      if (range.checkpoint === range.selectedChapterIds.length) range.phase = "completed";
      next.revision++;
      stored.set(planId, next);
      return structuredClone(next);
    },
    cancelRange: async (planId, rangeId) => {
      const next = structuredClone(stored.get(planId)!);
      next.ranges.find((item) => item.id === rangeId)!.phase = "cancelled";
      next.revision++;
      stored.set(planId, next);
      return structuredClone(next);
    },
    cancelPlan: async (planId) => { stored.delete(planId); },
    listProfiles: async () => profiles,
    loadProfileIssues: async () => [],
    recordProfileIssue: async (input) => ({ ...input, recordedAt: 1, excluded: true, revision: 1 }),
    reallowProfile: async () => { throw new Error("unused"); },
    reservedProfileIds: () => [],
    connectWorker: async () => "connected",
    findProfileCandidates: async () => [],
    testProfileCandidate: async () => false,
    recordProfileResult: () => undefined,
    disconnectWorker: async () => undefined,
    showWorker: async () => undefined,
    enqueueChapter: () => ({ id: "task", promise: new Promise(() => undefined) }),
    loadChapterFailure: async (job) => {
      const row = state.failures.get(job.id);
      return row ? { failureClass: row.failureClass, nextRetryAt: row.nextRetryAt } : undefined;
    },
    recordChapterFailure: async () => ({ failureClass: "content", nextRetryAt: null }),
    clearChapterFailure: (chapterId) => forgetChapterDownloadFailures([chapterId]),
    clearChapterFailures: (chapterIds) => forgetChapterDownloadFailures(chapterIds),
    excludeFromDownloadGoals: (chapterIds) => excludeChaptersFromDownloadGoals(chapterIds),
    reportFailure: () => undefined,
    cancelTask: () => undefined,
    waitForTask: async () => undefined,
    requestVerification: () => false,
    isOnline: () => false,
    notice: () => undefined,
  };
}

async function settleGoals(): Promise<void> {
  await vi.advanceTimersByTimeAsync(600);
  const done = waitForDownloadGoalReconcile();
  await vi.advanceTimersByTimeAsync(600);
  await done;
}

describe("VPN skip failed chapters + download-goal reconciliation", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value); },
      removeItem: (key: string) => { storage.delete(key); },
    });
    state.novels = [
      { id: 1, pluginId: "source", path: "/n/1", name: "Novel 1", lastReadAt: 900, goal: null },
      { id: 2, pluginId: "source", path: "/n/2", name: "Novel 2", lastReadAt: 800, goal: null },
    ];
    state.chapters = new Map([
      [1, [chapterRow(10, 1, { isDownloaded: true, contentBytes: 100, readAt: 50 }), chapterRow(11, 1), chapterRow(12, 1)]],
      [2, [chapterRow(20, 2, { isDownloaded: true, contentBytes: 100, readAt: 50 }), chapterRow(21, 2), chapterRow(22, 2)]],
    ]);
    state.ownedByVpn.clear();
    state.failures.clear();
    state.excluded.clear();
    state.submitted = [];
    state.events = [];
    state.excludeHook = null;
    useDownloadGoalSettingsStore.setState({
      automaticGoal: { kind: "all_remaining" },
      automaticActiveWindow: "unlimited",
      automaticOnMobileData: false,
    });
    useReaderStore.setState({ lastReadChapterByNovel: {} });
    await refreshChapterDownloadFailures();
    vi.clearAllMocks();
  });

  afterEach(() => {
    resetDownloadGoalsForTests();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("does not re-queue a skipped failed chapter when automatic all_remaining goals reconcile after failure clearing", async () => {
    state.failures.set(11, failureRow(11, "plan-1", "r-1"));
    state.failures.set(21, failureRow(21, "plan-2", "r-2"));
    await refreshChapterDownloadFailures();

    const coordinator = new VpnDownloadCoordinator(createHarnessRuntime([
      makePlan("plan-1", 1, [makeRange("r-1", [11, 12])]),
      makePlan("plan-2", 2, [makeRange("r-2", [21, 22])]),
    ]));
    coordinator.subscribe(() => syncOwnedChapters(coordinator));
    await coordinator.restore();
    syncOwnedChapters(coordinator);

    startDownloadGoals();
    await settleGoals();
    expect(state.submitted).toEqual([]);

    // Delay the exclusion DB write to verify failure clearing waits for exclusion persistence.
    let releaseExclude!: () => void;
    state.excludeHook = () => new Promise<void>((resolve) => { releaseExclude = resolve; });

    const skipping = coordinator.skipFailedChapter("plan-1", "r-1");
    await vi.waitFor(() => expect(state.events).toContain("exclude-start:11"));
    expect(state.failures.has(11)).toBe(true);
    expect(state.ownedByVpn.has(11)).toBe(true);

    releaseExclude();
    await skipping;
    await settleGoals();

    expect(state.excluded).toEqual(new Set([11]));
    expect(state.failures.has(11)).toBe(false);
    expect(state.ownedByVpn.has(11)).toBe(false);
    expect(state.ownedByVpn.has(12)).toBe(true);
    expect(state.events).toEqual([
      "exclude-start:11",
      "exclude-done:11",
      "clear-failures:11",
    ]);
    // No new download goal work is queued for skipped chapter 11.
    expect(state.submitted).toEqual([]);

    // Persisted exclusion continues to block re-queueing after a simulated restart.
    resetDownloadGoalsForTests();
    startDownloadGoals();
    await settleGoals();
    expect(state.submitted).toEqual([]);

    // Un-skipped failure clearing (e.g. Clear records) still reconciles and re-queues if unowned.
    state.ownedByVpn.delete(21);
    await forgetChapterDownloadFailures([21]);
    await settleGoals();
    expect(state.submitted).toHaveLength(1);
    const requeued = (await state.submitted[0]!.prepare(new AbortController().signal)).jobs;
    expect(requeued.map((job) => job.id)).toEqual([21]);
  });

  it("does not spawn duplicate plans when bulk-skipping failed chapters across duplicate plans and multiple works", async () => {
    state.failures.set(11, failureRow(11, "plan-1a", "r-1a"));
    state.failures.set(21, failureRow(21, "plan-2", "r-2"));
    await refreshChapterDownloadFailures();

    const coordinator = new VpnDownloadCoordinator(createHarnessRuntime([
      makePlan("plan-1a", 1, [makeRange("r-1a", [11])]),
      makePlan("plan-1b", 1, [makeRange("r-1b", [11, 12])]),
      makePlan("plan-2", 2, [makeRange("r-2", [21, 22])]),
    ]));
    coordinator.subscribe(() => syncOwnedChapters(coordinator));
    await coordinator.restore();
    syncOwnedChapters(coordinator);

    startDownloadGoals();
    await settleGoals();
    expect(state.submitted).toEqual([]);

    await coordinator.skipFailedChapters([
      { planId: "plan-1a", rangeId: "r-1a" },
      { planId: "plan-1b", rangeId: "r-1b" },
      { planId: "plan-2", rangeId: "r-2" },
    ]);
    await settleGoals();

    expect(state.excluded).toEqual(new Set([11, 21]));
    expect(state.failures.size).toBe(0);
    expect(state.submitted).toEqual([]);
    expect(state.events).toEqual([
      "exclude-start:11,21",
      "exclude-done:11,21",
      "clear-failures:11,21",
    ]);
  });

  it("does not re-queue a skipped chapter when persisting download-goal exclusions fails", async () => {
    state.failures.set(11, failureRow(11, "plan-1", "r-1"));
    await refreshChapterDownloadFailures();

    const coordinator = new VpnDownloadCoordinator(createHarnessRuntime([
      makePlan("plan-1", 1, [makeRange("r-1", [11, 12])]),
      makePlan("plan-2", 2, [makeRange("r-2", [21, 22])]),
    ]));
    coordinator.subscribe(() => syncOwnedChapters(coordinator));
    await coordinator.restore();
    syncOwnedChapters(coordinator);

    startDownloadGoals();
    await settleGoals();
    expect(state.submitted).toEqual([]);

    state.excludeHook = async () => { throw new Error("SQLite write error"); };
    await expect(coordinator.skipFailedChapter("plan-1", "r-1")).rejects.toThrow("SQLite write error");

    reconcileDownloadGoals([1]);
    await settleGoals();

    // Keeping the failure row intact prevents automatic goal reconciliation from re-queueing chapter 11.
    expect(state.failures.has(11)).toBe(true);
    expect(state.submitted).toEqual([]);
  });
});
