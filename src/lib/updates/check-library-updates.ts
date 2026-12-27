import { invokeDbQuery } from "../../db/ipc";
import {
  listLibraryUpdatesPage,
  type LibraryUpdateEntry,
  type LibraryUpdatesCursor,
} from "../../db/queries/chapter";
import { listLibraryNovelRefreshTargets, type LibraryNovelRefreshFilter } from "../../db/queries/novel";
import { countRecentChecksBySource, recordNovelCheck } from "../../db/queries/novel-freshness";
import { useBrowseStore } from "../../store/browse";
import { isAbortError } from "../abort";
import { getPluginBaseUrl } from "../plugins/base-url";
import { pluginManager } from "../plugins/manager";
import { sourceAccessScopeKey } from "../plugins/source-access";
import { syncNovelFromSource, type SyncNovelFromSourceResult } from "../plugins/sync-novel";
import { describeError } from "../errors";
import { LOCAL_PLUGIN_ID, type Plugin } from "../plugins/types";
import { runBoundedTaskBatch } from "../tasks/batch-window";
import { hasUnverifiedSourceAccessBlock } from "../tasks/source-access-gate";
import { enqueueSourceTask } from "../tasks/source-tasks";
import { taskScheduler, type TaskHandle, type TaskRunContext } from "../tasks/scheduler";
import { automaticCheckCooldownMs, SOURCE_CHECKS_PER_HOUR } from "./check-cadence";

export interface NovelForCheck {
  id: number;
  pluginId: string;
  path: string;
  name: string;
}

const LIBRARY_UPDATE_CHECK_KEY = "library.checkUpdates";
const HOUR_SECONDS = 60 * 60;
/** An automatic run stops checking a source after this many failed or slow checks in a row. */
const SOURCE_BACKOFF_STRIKES = 3;
/** A check that runs longer than this counts as the source slowing down. */
const SLOW_CHECK_MS = 30_000;

export interface UpdateCheckFailure {
  novelId: number;
  novelName: string;
  pluginId: string;
  pluginName?: string;
  reason:
    | { kind: "plugin-missing"; pluginId: string }
    | { kind: "error"; message: string };
}

export interface UpdateCheckResult {
  checkedNovels: number;
  /** Chapters the check inserted into novels that already had chapters. */
  newChapters: number;
  /** Novels left for later because their source used its hourly check budget. */
  deferredNovels: number;
  skippedNovels: number;
  failures: UpdateCheckFailure[];
  hasMoreUpdates: boolean;
  nextUpdateCursor: LibraryUpdatesCursor | null;
  updates: LibraryUpdateEntry[];
}

export interface NewChapterCheckOptions {
  /** Novels to check; every library novel when omitted, unless `filter` narrows the library. */
  novelIds?: readonly number[];
  filter?: LibraryNovelRefreshFilter;
  /** Rows of the Updates list returned with the result. */
  limit: number;
  aggregateTaskTitle?: string;
  /** A cadence run: a manual check started meanwhile joins it instead of waiting behind it. */
  automatic?: boolean;
  onProgress?: (progress: {
    current: number;
    detail?: string;
    total: number;
  }) => void;
  taskTitle?: (novel: NovelForCheck) => string;
}

async function listNovelsForCheck(options: NewChapterCheckOptions): Promise<NovelForCheck[]> {
  if (options.filter) return listLibraryNovelRefreshTargets(options.filter);
  return invokeDbQuery<NovelForCheck[]>(
    "db_novel_list_for_update_check",
    options.novelIds ? { novelIds: [...options.novelIds] } : {},
  );
}

/** One novel's check, shared by every entry point so a novel is never fetched twice at once. */
export function newChapterCheckDedupeKey(pluginId: string, path: string): string {
  return `source.checkLibraryUpdates:${pluginId}:${path}`;
}

/**
 * Checks one novel for new chapters: metadata plus chapters since the latest one, falling back
 * to the full list when the anchor is missing or inconsistent. Chapters it inserts into a novel
 * that already had chapters show in Updates, and the outcome is recorded for the check cadence.
 */
export function checkNovelForNewChapters(
  plugin: Pick<Plugin, "getBaseUrl" | "id" | "name">,
  novel: NovelForCheck,
  options: { priority?: "deferred" | "user"; title: string },
): TaskHandle<SyncNovelFromSourceResult> {
  return enqueueSourceTask({
    plugin,
    kind: "source.checkLibraryUpdates",
    priority: options.priority ?? "deferred",
    title: options.title,
    subject: { novelId: novel.id, novelName: novel.name, path: novel.path },
    dedupeKey: newChapterCheckDedupeKey(plugin.id, novel.path),
    run: async (context) => {
      try {
        const result = await syncNovelFromSource(
          pluginManager.getPluginForExecutor(novel.pluginId, context.executor ?? "immediate"),
          { name: novel.name, path: novel.path },
          {
            chapterRefreshMode: "since",
            markFoundByCheck: true,
            novelId: novel.id,
            preserveMissingMetadata: true,
            signal: context.signal,
          },
        );
        await recordNovelCheck(novel.id, { ok: true, newChapters: result.newChapters });
        return result;
      } catch (error) {
        if (!isAbortError(error) && !context.signal.aborted) {
          await recordNovelCheck(novel.id, { ok: false }).catch(() => undefined);
        }
        throw error;
      }
    },
  });
}

type CheckProgress = Parameters<NonNullable<NewChapterCheckOptions["onProgress"]>>[0];

/** One running library check; a manual check started during an automatic one joins it. */
interface CheckRun {
  automatic: boolean;
  /** Novels not handed to their source yet, in check order. */
  pending: NovelForCheck[];
  /** Every novel this run covers, by id. */
  covered: Map<number, NovelForCheck>;
  /** Handed to their source and not settled yet. */
  inFlight: Set<number>;
  /** Novels a user asked for, checked at user priority. */
  userRequested: Set<number>;
  /** Novels left for later: their source used its hourly budget, or kept failing or slowing down. */
  deferredNovels: number;
  /** Failed or slow checks in a row per source, in an automatic run. */
  strikes: Map<string, number>;
  /** Source check task per novel handed to its source. */
  taskIds: Map<number, string>;
  /** Callbacks notified when pending queue, pause state, blocks, or cancellation changes. */
  wakeWaiters: Set<() => void>;
  onProgress: Set<(progress: CheckProgress) => void>;
  taskTitle: (novel: NovelForCheck) => string;
  /** Settles once the run has listed its own novels. */
  listed: Promise<void>;
  promise: Promise<UpdateCheckResult> | null;
}

let activeRun: CheckRun | null = null;
/** Last finished automatic check timestamp per source, used to space consecutive checks. */
const lastAutomaticCheckFinishedAt = new Map<string, number>();

/** Test hook: forget recorded per-source automatic check cooldown timestamps. */
export function resetAutomaticCheckPacingForTests(): void {
  lastAutomaticCheckFinishedAt.clear();
}

/**
 * The novels a manual check may add, within each source's hourly budget: checks recorded in the
 * last hour plus the ones the running check has not recorded yet.
 */
async function withinSourceBudget(
  novels: readonly NovelForCheck[],
  unrecorded: Iterable<NovelForCheck>,
): Promise<NovelForCheck[]> {
  const used = await countRecentChecksBySource(Math.floor(Date.now() / 1000) - HOUR_SECONDS);
  for (const novel of unrecorded) used.set(novel.pluginId, (used.get(novel.pluginId) ?? 0) + 1);
  return novels.filter((novel) => {
    if (novel.pluginId === LOCAL_PLUGIN_ID) return true;
    const count = used.get(novel.pluginId) ?? 0;
    if (count >= SOURCE_CHECKS_PER_HOUR) return false;
    used.set(novel.pluginId, count + 1);
    return true;
  });
}

function unrecordedNovels(run: CheckRun): NovelForCheck[] {
  return [...run.pending, ...[...run.inFlight].map((id) => run.covered.get(id)!)];
}

/**
 * Adds a manual check to a running automatic one: novels it already checked are not checked
 * again, its remaining requested novels move to the front at user priority, and novels outside
 * it are added within their source's hourly budget.
 */
async function joinRun(run: CheckRun, options: NewChapterCheckOptions): Promise<boolean> {
  await run.listed;
  const requested = await listNovelsForCheck(options);
  const outside = requested.filter((novel) => !run.covered.has(novel.id));
  const budgeted = await withinSourceBudget(outside, unrecordedNovels(run));
  if (activeRun !== run) return false;
  run.deferredNovels += outside.length - budgeted.length;
  const fresh = budgeted.filter((novel) => !run.covered.has(novel.id));
  const requestedIds = new Set(requested.map((novel) => novel.id));
  const promoted = run.pending.filter((novel) => requestedIds.has(novel.id));
  run.pending = [...promoted, ...fresh, ...run.pending.filter((novel) => !requestedIds.has(novel.id))];
  for (const novel of [...promoted, ...fresh]) {
    run.covered.set(novel.id, novel);
    run.userRequested.add(novel.id);
  }
  for (const id of run.inFlight) {
    const novel = run.covered.get(id)!;
    const plugin = requestedIds.has(id) ? pluginManager.getPlugin(novel.pluginId) : undefined;
    const queued = taskScheduler.getTaskByDedupeKey(newChapterCheckDedupeKey(novel.pluginId, novel.path))?.status === "queued";
    // Enqueueing the same check again at user priority moves its queued source task forward.
    if (plugin && queued) {
      checkNovelForNewChapters(plugin, novel, { priority: "user", title: run.taskTitle(novel) }).promise.catch(() => undefined);
    }
  }
  if (options.onProgress) run.onProgress.add(options.onProgress);
  for (const wake of [...run.wakeWaiters]) wake();
  return true;
}

async function runNewChapterCheck(
  options: NewChapterCheckOptions,
  context?: TaskRunContext,
): Promise<UpdateCheckResult> {
  let finishListing!: () => void;
  const run: CheckRun = {
    automatic: options.automatic ?? false,
    pending: [],
    covered: new Map(),
    inFlight: new Set(),
    userRequested: new Set(),
    deferredNovels: 0,
    strikes: new Map(),
    taskIds: new Map(),
    wakeWaiters: new Set(),
    onProgress: new Set(options.onProgress ? [options.onProgress] : []),
    taskTitle: (novel) => options.taskTitle?.(novel) ?? novel.name,
    listed: new Promise((resolve) => { finishListing = resolve; }),
    promise: null,
  };
  // Registered before the first await, so a check started while this one lists its novels joins it.
  activeRun = run;
  try {
    const listed = await listNovelsForCheck(options);
    const novels = run.automatic ? listed : await withinSourceBudget(listed, []);
    run.pending = [...novels];
    for (const novel of novels) {
      run.covered.set(novel.id, novel);
      if (!run.automatic) run.userRequested.add(novel.id);
    }
    run.deferredNovels = listed.length - novels.length;
  } catch (error) {
    if (activeRun === run) activeRun = null;
    throw error;
  } finally {
    finishListing();
  }
  const failures: UpdateCheckFailure[] = [];
  let checkedNovels = 0;
  let newChapters = 0;
  let processedNovels = 0;
  let skippedNovels = 0;

  const reportProgress = (detail?: string) => {
    const progress = { current: processedNovels, detail, total: run.covered.size };
    for (const listener of run.onProgress) listener(progress);
    context?.setProgress({
      current: processedNovels,
      total: run.covered.size,
    });
    if (detail) context?.setDetail(detail);
  };

  const backedOff = (novel: NovelForCheck) =>
    run.automatic && !run.userRequested.has(novel.id) && (run.strikes.get(novel.pluginId) ?? 0) >= SOURCE_BACKOFF_STRIKES;

  const pluginScopeKey = (pluginId: string): string | undefined => {
    const plugin = pluginManager.getPlugin(pluginId);
    if (!plugin) return undefined;
    try {
      return sourceAccessScopeKey(getPluginBaseUrl(plugin), pluginId);
    } catch {
      return undefined;
    }
  };

  const sourceAccessBlocked = (pluginId: string): boolean =>
    hasUnverifiedSourceAccessBlock(
      taskScheduler.getSnapshot().sourceAccessBlocks,
      pluginId,
      pluginScopeKey(pluginId),
    );

  const isUpdateCheckGroupPaused = (): boolean =>
    Boolean(taskScheduler.getSnapshot().pausedTaskGroups?.includes("libraryUpdates"));

  const remainingSourceCooldownMs = (sourceId: string): number => {
    const cooldownMs = automaticCheckCooldownMs(
      useBrowseStore.getState().chapterDownloadCooldownSeconds,
    );
    if (cooldownMs <= 0) return 0;
    const lastFinishedAt = lastAutomaticCheckFinishedAt.get(sourceId);
    if (lastFinishedAt === undefined) return 0;
    const now = Date.now();
    if (lastFinishedAt > now) {
      lastAutomaticCheckFinishedAt.delete(sourceId);
      return 0;
    }
    const elapsed = now - lastFinishedAt;
    return elapsed < cooldownMs ? cooldownMs - elapsed : 0;
  };

  const shouldPaceNovelCheck = (novel: NovelForCheck): boolean => {
    if (!run.automatic || run.userRequested.has(novel.id)) return false;
    if (novel.pluginId === LOCAL_PLUGIN_ID) return false;
    if (!pluginManager.getPlugin(novel.pluginId)) return false;
    if (backedOff(novel) || sourceAccessBlocked(novel.pluginId)) return false;
    return isUpdateCheckGroupPaused() || remainingSourceCooldownMs(novel.pluginId) > 0;
  };

  const cancelQueuedInFlightChecks = () => {
    for (const queuedTaskId of run.taskIds.values()) {
      if (taskScheduler.getTask(queuedTaskId)?.status === "queued") {
        taskScheduler.cancel(queuedTaskId);
      }
    }
  };

  const notifyWaiters = () => {
    for (const wake of [...run.wakeWaiters]) wake();
  };

  const cancelBlockedInFlightChecks = () => {
    const blocks = taskScheduler.getSnapshot().sourceAccessBlocks;
    if (!blocks || blocks.length === 0) return;
    for (const id of run.inFlight) {
      const inFlightNovel = run.covered.get(id);
      const queuedTaskId = run.taskIds.get(id);
      if (!inFlightNovel || !queuedTaskId) continue;
      if (
        !hasUnverifiedSourceAccessBlock(
          blocks,
          inFlightNovel.pluginId,
          pluginScopeKey(inFlightNovel.pluginId),
        )
      ) {
        continue;
      }
      if (taskScheduler.getTask(queuedTaskId)?.status === "queued") {
        taskScheduler.cancel(queuedTaskId);
      }
    }
  };

  /**
   * Spec F2 backoff: after 3 failed or slow checks of a source in a row, an automatic run leaves
   * that source's remaining novels for a later run, cancelling the ones still queued.
   */
  const recordSourceOutcome = (novel: NovelForCheck, taskId: string, ok: boolean) => {
    const task = taskScheduler.getTask(taskId);
    const slow = task?.startedAt !== undefined && task.finishedAt !== undefined && task.finishedAt - task.startedAt > SLOW_CHECK_MS;
    const strikes = ok && !slow ? 0 : (run.strikes.get(novel.pluginId) ?? 0) + 1;
    run.strikes.set(novel.pluginId, strikes);
    if (strikes !== SOURCE_BACKOFF_STRIKES || !run.automatic) return;
    for (const id of run.inFlight) {
      const queued = run.covered.get(id)!;
      const queuedTaskId = run.taskIds.get(id);
      if (queued.pluginId !== novel.pluginId || run.userRequested.has(id) || !queuedTaskId) continue;
      if (taskScheduler.getTask(queuedTaskId)?.status === "queued") taskScheduler.cancel(queuedTaskId);
    }
  };

  const checkNovel = async (novel: NovelForCheck) => {
    if (backedOff(novel)) {
      run.deferredNovels += 1;
      processedNovels += 1;
      reportProgress(novel.name);
      return;
    }
    if (novel.pluginId === LOCAL_PLUGIN_ID) {
      skippedNovels += 1;
      processedNovels += 1;
      reportProgress(novel.name);
      return;
    }

    const plugin = pluginManager.getPlugin(novel.pluginId);
    if (!plugin) {
      failures.push({
        novelId: novel.id,
        novelName: novel.name,
        pluginId: novel.pluginId,
        reason: { kind: "plugin-missing", pluginId: novel.pluginId },
      });
      processedNovels += 1;
      reportProgress(novel.name);
      return;
    }

    if (sourceAccessBlocked(novel.pluginId)) {
      if (run.automatic && !run.userRequested.has(novel.id)) {
        run.deferredNovels += 1;
      } else {
        failures.push({
          novelId: novel.id,
          novelName: novel.name,
          pluginId: novel.pluginId,
          pluginName: plugin.name,
          reason: {
            kind: "error",
            message: "Source access verification is required.",
          },
        });
      }
      processedNovels += 1;
      reportProgress(novel.name);
      return;
    }

    run.inFlight.add(novel.id);
    const handle = checkNovelForNewChapters(plugin, novel, {
      priority: run.userRequested.has(novel.id) ? "user" : "deferred",
      title: run.taskTitle(novel),
    });
    run.taskIds.set(novel.id, handle.id);
    let attemptedSourceRequest = true;
    try {
      const result = await handle.promise;
      checkedNovels += 1;
      newChapters += result.newChapters;
      recordSourceOutcome(novel, handle.id, true);
    } catch (error) {
      if (isAbortError(error) && !context?.signal.aborted) {
        if (backedOff(novel)) {
          attemptedSourceRequest = false;
          run.deferredNovels += 1;
          return;
        }
        if (sourceAccessBlocked(novel.pluginId)) {
          attemptedSourceRequest = false;
          if (run.automatic && !run.userRequested.has(novel.id)) {
            run.deferredNovels += 1;
            return;
          }
          failures.push({
            novelId: novel.id,
            novelName: novel.name,
            pluginId: novel.pluginId,
            pluginName: plugin.name,
            reason: {
              kind: "error",
              message: "Source access verification is required.",
            },
          });
          return;
        }
      }
      if (isAbortError(error)) {
        attemptedSourceRequest = false;
      } else {
        recordSourceOutcome(novel, handle.id, false);
      }
      failures.push({
        novelId: novel.id,
        novelName: novel.name,
        pluginId: novel.pluginId,
        pluginName: plugin.name,
        reason: { kind: "error", message: describeError(error) },
      });
    } finally {
      if (attemptedSourceRequest && run.automatic) {
        lastAutomaticCheckFinishedAt.set(novel.pluginId, Date.now());
      }
      run.inFlight.delete(novel.id);
      run.taskIds.delete(novel.id);
      processedNovels += 1;
      reportProgress(novel.name);
    }
  };

  // Isolate per source so one blocked or slow source cannot fill the shared batch window
  // and starve healthy sources. Novels added by a joining check are picked up by their
  // running source worker or by the next outer iteration.
  const activeSources = new Set<string>();
  const peekNextPendingForSource = (sourceId: string): NovelForCheck | undefined =>
    run.pending.find((novel) => novel.pluginId === sourceId);
  const shiftNextPendingForSource = (sourceId: string): NovelForCheck | undefined => {
    const index = run.pending.findIndex((novel) => novel.pluginId === sourceId);
    if (index < 0) return undefined;
    return run.pending.splice(index, 1)[0];
  };
  const waitForSourceCooldown = (sourceId: string): Promise<void> =>
    new Promise<void>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let scheduledUntil = 0;

      const finish = () => {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        scheduledUntil = 0;
        run.wakeWaiters.delete(evaluate);
        resolve();
      };

      const evaluate = () => {
        if (settled) return;
        if (context?.signal.aborted) {
          finish();
          return;
        }
        const nextNovel = peekNextPendingForSource(sourceId);
        if (!nextNovel || !shouldPaceNovelCheck(nextNovel)) {
          finish();
          return;
        }
        if (isUpdateCheckGroupPaused()) {
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
          scheduledUntil = 0;
          return;
        }
        const delayMs = remainingSourceCooldownMs(sourceId);
        if (delayMs <= 0) {
          finish();
          return;
        }
        const targetUntil = Date.now() + delayMs;
        if (timer !== null && Math.abs(targetUntil - scheduledUntil) <= 10) return;
        if (timer !== null) clearTimeout(timer);
        scheduledUntil = targetUntil;
        timer = setTimeout(() => {
          timer = null;
          scheduledUntil = 0;
          evaluate();
        }, delayMs);
      };

      run.wakeWaiters.add(evaluate);
      evaluate();
    });

  function* takePendingSources(): Generator<string> {
    while (!context?.signal.aborted) {
      const next = run.pending.find((novel) => !activeSources.has(novel.pluginId));
      if (!next) return;
      activeSources.add(next.pluginId);
      yield next.pluginId;
    }
  }
  const drainSource = async (sourceId: string) => {
    try {
      while (!context?.signal.aborted) {
        const nextNovel = peekNextPendingForSource(sourceId);
        if (!nextNovel) break;
        if (shouldPaceNovelCheck(nextNovel)) {
          await waitForSourceCooldown(sourceId);
          if (context?.signal.aborted) break;
          continue;
        }
        const novel = shiftNextPendingForSource(sourceId);
        if (!novel) break;
        await checkNovel(novel);
      }
    } finally {
      activeSources.delete(sourceId);
    }
  };

  const onAbort = () => {
    cancelQueuedInFlightChecks();
    notifyWaiters();
  };
  context?.signal.addEventListener("abort", onAbort, { once: true });
  const unsubscribeEvents = taskScheduler.subscribeEvents?.((event) => {
    if (event.task.status === "queued") cancelBlockedInFlightChecks();
    notifyWaiters();
  });
  const unsubscribeSnapshot = taskScheduler.subscribe?.(() => {
    cancelBlockedInFlightChecks();
    notifyWaiters();
  });

  try {
    reportProgress();
    while (run.pending.length > 0 && !context?.signal.aborted) {
      await runBoundedTaskBatch({
        items: takePendingSources(),
        shouldContinue: () => !context?.signal.aborted,
        materialize: drainSource,
      });
    }
  } finally {
    context?.signal.removeEventListener("abort", onAbort);
    unsubscribeEvents?.();
    unsubscribeSnapshot?.();
    notifyWaiters();
    if (activeRun === run) activeRun = null;
  }

  if (context?.signal.aborted) {
    throw context.signal.reason ?? new DOMException("Task was cancelled.", "AbortError");
  }

  const updatesPage = await listLibraryUpdatesPage(options.limit);

  return {
    checkedNovels,
    deferredNovels: run.deferredNovels,
    newChapters,
    skippedNovels,
    failures,
    hasMoreUpdates: updatesPage.hasMore,
    nextUpdateCursor: updatesPage.nextCursor,
    updates: updatesPage.updates,
  };
}

/**
 * "Check for new chapters" for the library, a filtered part of it, or chosen novels such as the
 * ones that failed last time. Sources run in parallel and each source stays serial. A manual
 * check ignores the cadence but not each source's hourly budget; started during an automatic
 * check, it joins that check instead of waiting behind it.
 */
export async function checkForNewChapters(options: NewChapterCheckOptions): Promise<UpdateCheckResult> {
  const running = activeRun;
  if (!options.automatic && running?.automatic && running.promise && await joinRun(running, options)) {
    const result = await running.promise!;
    const updatesPage = await listLibraryUpdatesPage(options.limit);
    return {
      ...result,
      hasMoreUpdates: updatesPage.hasMore,
      nextUpdateCursor: updatesPage.nextCursor,
      updates: updatesPage.updates,
    };
  }
  const scope = options.novelIds ? { novelIds: [...options.novelIds].sort((left, right) => left - right) }
    : options.filter ? { filter: options.filter } : null;
  const handle = taskScheduler.enqueueMain<UpdateCheckResult>({
    kind: "library.checkUpdates",
    priority: "deferred",
    title: options.aggregateTaskTitle ?? "Check for new chapters",
    dedupeKey: scope ? `${LIBRARY_UPDATE_CHECK_KEY}:${JSON.stringify(scope)}` : LIBRARY_UPDATE_CHECK_KEY,
    run: (context) => {
      const promise = runNewChapterCheck(options, context);
      if (activeRun) activeRun.promise = promise;
      return promise;
    },
  });
  return handle.promise;
}

/**
 * Cancels running checks for new chapters. Novels already handed to their
 * source finish their check; the remaining novels are not started.
 */
export function cancelLibraryUpdateCheck(): boolean {
  let cancelled = false;
  for (const record of taskScheduler.getSnapshot().records) {
    if (record.kind === "library.checkUpdates" && (record.status === "queued" || record.status === "running")) {
      cancelled = taskScheduler.cancel(record.id) || cancelled;
    }
  }
  return cancelled;
}
