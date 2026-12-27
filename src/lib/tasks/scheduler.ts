/**
 * Source task dispatch design
 *
 * Keep logical source queues separate from physical scraper executors.
 *
 * Logical source queues protect sites from noisy access patterns:
 * - Keep one queue per source id.
 * - Gate queued downloads with pause, cooldown, backoff, and an active lease.
 * - Dispatch source queues through a source lane so queued work for one source
 *   does not spread across multiple hidden WebViews.
 * - UI interactions use a separate executor and ignore download queue settings.
 *   They neither wait for nor extend a download cooldown. Network availability
 *   and source authentication still apply to every request.
 *
 * Physical scraper executors own WebViews:
 * - `immediate` owns the foreground/site-browser WebView and is reserved for
 *   UI-responsive work such as opening a site or manual challenge clearing.
 * - `pool:0..N-1` own hidden worker WebViews. N is the user-configured
 *   concurrent source work setting.
 * - `search:0..2` run global search independently of download slots.
 * - WebViews assigned to the same source id use one browser profile across
 *   executors. Different source ids use isolated cookies, storage, and cache.
 *
 * Dispatcher loop:
 * 1. Drain main app work.
 * 2. Drain the immediate executor with UI-responsive eligible work only.
 * 3. For each free pool executor, walk source queues in the user-visible
 *    order and assign the first eligible queued task from each source.
 * 4. Mark a task running only after assigning an executor. Pass that executor
 *    id through TaskRunContext so plugin fetch/extract calls use the same
 *    WebView for the task lifetime.
 * 5. Release the executor and source lease only after the task and its native
 *    scraper work have actually settled. Cancellation must stop or settle the
 *    native scraper request before the WebView is reused.
 *
 * Route affinity is an optimization, not a queue type. A source that benefits
 * from repeated access through the same WebView may request a short sticky
 * executor lease via a route key, but executors should return to the shared
 * pool when that lease expires.
 */
import {
  runWithScraperExecutor,
  type ScraperExecutorId,
} from "./scraper-queue";
import {
  isOpenSiteSourceKind,
  isUiInteraction,
  usesSearchExecutor,
  isInterruptibleDownloadKind,
  shouldUseImmediateExecutor,
  canUsePoolExecutorForImmediateInteraction,
} from "./executor-policy";
import { isAbortError } from "../abort";
import { isDownloadQueueOwnershipConflictError } from "../chapter-storage-error";
import { LOCAL_PLUGIN_ID } from "../plugins/types";
import { isNetworkUnavailableError } from "../network";
import { isAndroidRuntime } from "../tauri-runtime";
import { TaskUserCancelledError } from "./task-errors";
import { describeError } from "../errors";
import { isHttpNotFoundError } from "../http/status-error";
import {
  CONSECUTIVE_SOURCE_DOWNLOAD_FAILURE_LIMIT,
  classifyDownloadFailure,
  isImmediateSourceStopFailure,
  isSkippableIncompleteMediaFailure,
} from "./download-failure";
import type { DownloadFailureStops } from "./download-failure-stop";
import { downloadRecovery, downloadRecoveryKey, isDownloadRecoveryHold, isDownloadRecoveryNextProfile } from "./download-recovery";
import { recordPerformanceObservation } from "../observability";
import {
  normalizeSourceAccessRequiredError,
  sourceAccessScopeKey,
  type SourceAccessChallenge,
  type SourceAccessRequiredErrorShape,
} from "../plugins/source-access";
import { isVpnDownloadWorkerSlot, MAX_VPN_DOWNLOAD_WORKERS, type VpnDownloadWorkerRef, type VpnDownloadWorkerSlot } from "./vpn-download-types";
import { redactUrlsForLog } from "../url-log";
import { SourceExecutorLeases } from "./source-executor-leases";
import { TaskHistory } from "./task-history";
import {
  isChapterStorageBlockedForSource,
  runExclusiveChapterStorageOperation,
  subscribeChapterStorageOperations,
} from "./chapter-storage-operation";
import { SourceCooldowns } from "./source-cooldown";
import {
  SourceAccessGate,
  normalizedSourceAccessTaskKey,
  normalizedSourceAccessUrl,
  type SourceAccessBlock,
  type SourceAccessBlockState,
} from "./source-access-gate";
import { taskNotificationGroupForKind } from "./task-types";
import type {
  MainTaskSpec,
  SourceQueueSortMode,
  SourceTaskSpec,
  TaskCancelOptions,
  TaskEvent,
  TaskHandle,
  TaskKind,
  TaskMoveTarget,
  TaskNotificationGroupKey,
  TaskPriority,
  TaskQueueSortMode,
  TaskRecord,
  TaskRunContext,
  TaskSnapshot,
  TaskSourceRoute,
  TaskSpec,
  TaskStatus,
  TaskSubject,
} from "./task-types";

export type { SourceAccessBlock } from "./source-access-gate";
export type * from "./task-types";

/** A blocked scope whose verification canary proved access, matched by revision. */
export interface SourceAccessConfirmation {
  rangeId?: string;
  revision: number;
  scopeKey: string;
  sourceId: string;
}

const TASK_BULK_EVENT_CHUNK_SIZE = 250;
const SNAPSHOT_FLUSH_FALLBACK_MS = 100;
// Each publication rebuilds every materialized record and wakes every snapshot
// subscriber, so a busy queue publishes at most four times per second.
export const SNAPSHOT_FLUSH_MIN_INTERVAL_MS = 250;

export function taskWorkQueueKey(subject: TaskSubject | undefined): string | null {
  if (!subject) return null;
  if (subject.novelId !== undefined) return `novel:${subject.novelId}`;
  const novelPath = subject.novelPath?.trim();
  if (novelPath) return `path:${novelPath}`;
  const novelName = subject.novelName?.trim();
  if (novelName) return `name:${novelName}`;
  return null;
}

interface TaskEntry {
  activeReleased: boolean;
  controller: AbortController;
  dedupeKey?: string;
  exclusive: boolean;
  pauseRequested?: boolean;
  retryAttempt?: number;
  retryTimer?: ReturnType<typeof setTimeout>;
  promise: Promise<unknown>;
  record: TaskRecord;
  reject: (error: unknown) => void;
  resolve: (value: unknown) => void;
  sourceExecutorId?: ScraperExecutorId;
  sourceAccessDeferred?: boolean;
  pendingSourceRoute?: TaskSourceRoute;
  sourceAccessPauseRequested?: boolean;
  sourceAccessStarted?: boolean;
  /** Local verification and repacking retain the last acquisition origin. */
  chapterDownloadOrigin?: "server" | "source";
  sourceAccessUrl?: string;
  sourceAccessVerificationRevision?: number;
  /** Set once the server lane handed the task to its source route. */
  serverLaneDone?: boolean;
  spec: TaskSpec<unknown>;
}

const DEFAULT_SOURCE_FOREGROUND_CONCURRENCY = 3;
/** Concurrent app-owned transfers from the user's content server. */
export const SERVER_LANE_CONCURRENCY = 3;
/** Every server-lane lease shares this key, so it never occupies a source's serial slot. */
const SERVER_LANE_LEASE_KEY = "content-server-lane";

export const TASK_PAUSE_ABORT_MESSAGE = "Task was paused.";

function priorityRank(priority: TaskPriority): number {
  switch (priority) {
    case "interactive":
      return 0;
    case "user":
      return 1;
    case "normal":
      return 2;
    case "deferred":
      return 3;
    case "background":
      return 4;
  }
}

function isBackgroundPriority(priority: TaskPriority): boolean {
  return priority === "background";
}

function isSourceBarrierMainKind(kind: TaskKind): boolean {
  return kind === "maintenance.clearWebViewCache";
}

function taskCanCancel(kind: TaskKind, requested: boolean | undefined): boolean {
  return !isSourceBarrierMainKind(kind) && (requested ?? true);
}

function canVerifySourceAccess(kind: TaskKind, isOriginTask: boolean): boolean {
  return (
    !isOpenSiteSourceKind(kind) &&
    kind !== "source.clearCookies" &&
    (kind !== "chapter.repairMedia" || isOriginTask)
  );
}

function makeTaskId(): string {
  return `task-${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 9)}`;
}

function describeTaskError(error: unknown): string {
  return redactUrlsForLog(describeError(error));
}

export class TaskScheduler {
  private readonly activeDedupeByKey = new Map<string, string>();
  private readonly entries = new Map<string, TaskEntry>();
  private readonly eventListeners = new Set<(event: TaskEvent) => void>();
  private readonly history: TaskHistory;
  private readonly mainQueue: string[] = [];
  private readonly pausedSourceIds = new Set<string>();
  private readonly pausedTaskGroups = new Set<TaskNotificationGroupKey>();
  private ordinaryChapterDownloadHolds = 0;
  private automaticWorkPaused = false;
  private readonly snapshotListeners = new Set<() => void>();
  private readonly sourceAccessConfirmedListeners = new Set<
    (confirmation: SourceAccessConfirmation) => void
  >();
  private readonly sourceTaskSettlementWaiters = new Map<
    string,
    Set<() => void>
  >();
  private readonly sourceCooldowns = new SourceCooldowns(() => this.drain());
  private readonly sourceAccess = new SourceAccessGate();
  private readonly sourceExecutors: SourceExecutorLeases;
  private readonly sourceQueueOrder: string[] = [];
  private readonly sourceQueues = new Map<string, string[]>();
  private sourceForegroundConcurrency: number;
  private sourceBackgroundConcurrency: number;
  private readonly sourceBackgroundConcurrencyFollowsForeground: boolean;
  private readonly serialSiteDispatchOverride?: boolean;
  private sourceQueuesPaused: boolean;
  private downloadFailureStops: DownloadFailureStops = { sourceErrors: {} };
  private readonly consecutiveDownloadFailures = new Map<string, number>();
  private backgroundExecutionSuspended = false;
  private backgroundExecutionDetail: string | undefined;
  private networkAvailable = true;
  private networkWaitingDetail: string | undefined;
  private activeMainTaskId: string | null = null;
  private batchDepth = 0;
  private drainAfterBatch = false;
  private publishSnapshotAfterBatch = false;
  private taskEventsAfterBatch: TaskEvent[] = [];
  private snapshotDirty = false;
  private snapshotFlushScheduled = false;
  private snapshotRafHandle: number | null = null;
  private snapshotTimeoutHandle: ReturnType<typeof setTimeout> | null = null;
  private lastSnapshotFlushAt = Number.NEGATIVE_INFINITY;
  private readonly sourceLastServedAt = new Map<string, number>();
  private snapshotRecordIndexes = new Map<string, number>();
  private snapshot: TaskSnapshot = {
    pausedSourceIds: [],
    pausedTaskGroups: [],
    records: [],
    recordLimit: 0,
    recordsTruncated: false,
    sourceQueueLimit: 0,
    sourceQueueOrder: [],
    sourceQueuesTotal: 0,
    sourceQueuesTruncated: false,
    sourceQueuesPaused: false,
    sourceAccessBlocks: [],
    total: 0,
    running: 0,
    queued: 0,
    failed: 0,
    succeeded: 0,
    cancelled: 0,
  };

  constructor(options: {
    sourceForegroundConcurrency?: number;
    sourceBackgroundConcurrency?: number;
    sourceQueuesPaused?: boolean;
    terminalTaskRetentionMs?: number;
    serialSiteDispatch?: boolean;
  } = {}) {
    this.serialSiteDispatchOverride = options.serialSiteDispatch;
    this.sourceQueuesPaused = options.sourceQueuesPaused ?? false;
    this.history = new TaskHistory(options.terminalTaskRetentionMs, (id) => {
      const current = this.entries.get(id);
      if (
        !current ||
        (current.record.status !== "succeeded" && current.record.status !== "cancelled")
      ) {
        return;
      }
      this.deleteEntry(current);
      this.publishSnapshot();
    });
    this.sourceForegroundConcurrency = Math.max(
      1,
      options.sourceForegroundConcurrency ??
        DEFAULT_SOURCE_FOREGROUND_CONCURRENCY,
    );
    this.sourceBackgroundConcurrencyFollowsForeground =
      options.sourceBackgroundConcurrency === undefined;
    this.sourceBackgroundConcurrency =
      this.sourceBackgroundConcurrencyFollowsForeground
        ? this.sourceForegroundConcurrency
        : Math.max(1, options.sourceBackgroundConcurrency ?? 1);
    this.sourceExecutors = new SourceExecutorLeases(
      this.sourceForegroundConcurrency,
    );
    subscribeChapterStorageOperations(() => this.requestDrain());
    this.snapshot = this.buildSnapshot();
  }

  private debug(
    message: string,
    entry?: TaskEntry,
    extra?: Record<string, unknown>,
  ): void {
    recordPerformanceObservation("scheduler.event", {
      activeBackgroundCount: this.sourceExecutors.activeBackgroundCount,
      activeImmediateTaskId: this.sourceExecutors.activeImmediateTaskId,
      activePoolTaskIdsByExecutor: Object.fromEntries(
        this.sourceExecutors.activePoolTasks,
      ),
      activeMainTaskId: this.activeMainTaskId,
      exclusive: entry?.exclusive,
      kind: entry?.record.kind,
      lane: entry?.record.lane,
      mainQueueLength: this.mainQueue.length,
      pausedSourceIds: [...new Set([...this.pausedSourceIds, ...Object.keys(this.downloadFailureStops.sourceErrors)])].sort(),
      pausedTaskGroups: this.snapshotPausedTaskGroups(),
      priority: entry?.record.priority,
      sourceAccessScopeKey: entry?.spec.sourceAccessScopeKey,
      sourceAccessScopesBlocked: this.sourceAccess.size,
      sourceId: entry?.record.source?.id,
      sourceName: entry?.record.source?.name,
      sourceQueueLength: entry?.record.source
        ? this.sourceQueues.get(entry.record.source.id)?.length ?? 0
        : undefined,
      sourceQueuesPaused: this.sourceQueuesPaused,
      status: entry?.record.status,
      taskId: entry?.record.id,
      message,
      ...extra,
    });
  }

  enqueueMain<T>(spec: MainTaskSpec<T>): TaskHandle<T> {
    return this.enqueue({ ...spec, lane: "main" });
  }

  enqueueSource<T>(spec: SourceTaskSpec<T>): TaskHandle<T> {
    return this.enqueue({ ...spec, lane: "source" });
  }

  enqueue<T>(spec: TaskSpec<T>): TaskHandle<T> {
    if (spec.lane === "source" && !spec.source?.id) {
      throw new Error("Source tasks require a source id.");
    }
    if (spec.vpnWorker && (spec.lane !== "source" ||
        !isVpnDownloadWorkerSlot(spec.vpnWorker.slot) || !spec.vpnWorker.rangeId.trim() ||
        spec.vpnWorker.rangeId.length > 128 || !Number.isSafeInteger(spec.vpnWorker.generation) ||
        spec.vpnWorker.generation <= 0)) {
      throw new Error("VPN worker identity is invalid.");
    }

    if (spec.dedupeKey && spec.kind !== "source.openSite") {
      const activeId = this.activeDedupeByKey.get(spec.dedupeKey);
      const activeEntry = activeId ? this.entries.get(activeId) : undefined;
      if (activeEntry) {
        const owner = activeEntry.spec.vpnWorker;
        if (owner?.rangeId !== spec.vpnWorker?.rangeId || owner?.slot !== spec.vpnWorker?.slot ||
            owner?.generation !== spec.vpnWorker?.generation) {
          throw new Error("Active task VPN worker ownership does not match the requested route.");
        }
        const requestedPriority = spec.priority ?? "normal";
        if (activeEntry.spec.automatic && !spec.automatic) {
          activeEntry.spec = { ...activeEntry.spec, automatic: false };
          activeEntry.record = { ...activeEntry.record };
          delete activeEntry.record.automatic;
          this.publishSnapshot();
          this.requestDrain();
        }
        this.promoteQueuedEntryPriority(activeEntry, requestedPriority, {
          yieldRunning: true,
        });
        return {
          id: activeEntry.record.id,
          promise: activeEntry.promise as Promise<T>,
        };
      }
    }

    const id = makeTaskId();
    const controller = new AbortController();
    let resolve!: (value: unknown) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<unknown>((promiseResolve, promiseReject) => {
      resolve = promiseResolve;
      reject = promiseReject;
    });
    const entry: TaskEntry = {
      controller,
      dedupeKey: spec.dedupeKey,
      exclusive: spec.exclusive ?? false,
      activeReleased: true,
      promise,
      reject,
      resolve,
      spec: spec as TaskSpec<unknown>,
      record: {
        id,
        lane: spec.lane,
        kind: spec.kind,
        priority: spec.priority ?? "normal",
        title: spec.title,
        source: spec.source,
        ...(spec.vpnWorker ? { vpnWorker: { ...spec.vpnWorker } } : {}),
        subject: spec.subject,
        ...(spec.automatic ? { automatic: true } : {}),
        status: "queued",
        createdAt: Date.now(),
        canCancel: taskCanCancel(spec.kind, spec.canCancel),
        canRetry: false,
      },
    };

    this.entries.set(id, entry);
    const retryDelay = spec.notBefore === undefined ? 0 : spec.notBefore - Date.now();
    if (spec.lane === "source" && Number.isFinite(retryDelay) && retryDelay > 0) {
      entry.record.retryAt = spec.notBefore;
      entry.retryTimer = setTimeout(() => {
        entry.retryTimer = undefined;
        if (this.entries.get(id) !== entry || entry.record.status !== "queued" || entry.record.retryAt === undefined) return;
        entry.record = { ...entry.record };
        delete entry.record.retryAt;
        this.publish(entry, entry.record.status);
        this.drain();
      }, Math.min(2_147_483_647, Math.ceil(retryDelay)));
    }
    if (!this.networkAvailable && this.requiresNetwork(entry)) {
      entry.record.waitingForNetwork = true;
      entry.record.detail = this.networkWaitingDetail;
    }
    if (spec.dedupeKey) {
      this.activeDedupeByKey.set(spec.dedupeKey, id);
      this.history.rememberLatest(spec.dedupeKey, id);
    }

    if (spec.lane === "main") {
      this.mainQueue.push(id);
    } else {
      const sourceId = spec.source!.id;
      this.ensureSourceQueueOrder(sourceId);
      const queue = this.sourceQueues.get(sourceId) ?? [];
      this.insertSourceQueueEntry(queue, entry);
      this.sourceQueues.set(sourceId, queue);
      this.handleUiResponsiveSourceEnqueue(entry);
    }

    if (spec.kind === "source.openSite") {
      this.cancelOtherOpenSiteTasks(id);
    }

    this.debug("queued", entry, { dedupeKey: entry.dedupeKey });
    this.publish(entry, null);
    if (spec.vpnWorker) queueMicrotask(() => this.requestDrain());
    else this.requestDrain();
    return { id, promise: promise as Promise<T> };
  }

  cancel(id: string): boolean {
    const entry = this.entries.get(id);
    if (!entry || !entry.record.canCancel) return false;

    if (entry.record.status === "running") {
      return this.cancelRunningEntry(entry);
    }

    if (entry.record.status !== "queued") return false;
    this.debug("cancel requested", entry);

    if (entry.record.lane === "main") {
      this.removeQueuedId(this.mainQueue, id);
    } else if (entry.record.source) {
      const queue = this.sourceQueues.get(entry.record.source.id);
      if (queue) this.removeQueuedId(queue, id);
    }

    this.finishQueuedAsCancelled(entry);
    this.requestDrain();
    return true;
  }

  cancelActiveTasks(options: TaskCancelOptions = {}): number {
    const cancellableEntries = this.cancellableActiveEntries(options);
    let cancelled = 0;

    this.batch(() => {
      cancelled += this.cancelQueuedEntries(
        cancellableEntries.queued,
        options.discardQueued === true,
      );
      for (const entry of cancellableEntries.running) {
        if (this.cancelRunningEntry(entry)) cancelled += 1;
      }
    });

    return cancelled;
  }

  requeueRunningInterruptibleDownloads(): number {
    const requeued = this.pauseRunningSourceTasks(undefined, (entry) =>
      isInterruptibleDownloadKind(entry.record.kind),
    );
    if (requeued > 0) {
      this.debug("requeued running interruptible downloads", undefined, {
        requeued,
      });
    }
    return requeued;
  }

  yieldRunningInterruptibleDownloads(): number {
    const yielded = this.yieldRunningSourceTasks(
      undefined,
      (entry) => isInterruptibleDownloadKind(entry.record.kind),
    );
    if (yielded > 0) {
      this.debug("yielded running interruptible downloads", undefined, {
        yielded,
      });
    }
    return yielded;
  }

  moveQueuedTask(id: string, target: TaskMoveTarget): boolean {
    const entry = this.entries.get(id);
    if (!entry || entry.record.status !== "queued") return false;
    const queue = this.queueForEntry(entry);
    if (!queue) return false;

    const currentIndex = queue.indexOf(id);
    if (currentIndex < 0) return false;

    const nextIndex = this.moveTargetIndex(currentIndex, queue.length, target);
    if (nextIndex === currentIndex) return false;

    queue.splice(currentIndex, 1);
    queue.splice(nextIndex, 0, id);
    this.debug("queued task moved", entry, {
      queueIndex: nextIndex,
      target,
    });
    this.publishSnapshot();
    this.drain();
    return true;
  }

  moveQueuedTaskBefore(id: string, beforeId: string | null): boolean {
    const entry = this.entries.get(id);
    if (!entry || entry.record.status !== "queued") return false;
    const queue = this.queueForEntry(entry);
    if (!queue) return false;

    const currentIndex = queue.indexOf(id);
    if (currentIndex < 0) return false;

    let nextIndex = queue.length - 1;
    if (beforeId !== null) {
      const beforeEntry = this.entries.get(beforeId);
      if (
        !beforeEntry ||
        beforeEntry.record.status !== "queued" ||
        this.queueForEntry(beforeEntry) !== queue
      ) {
        return false;
      }
      nextIndex = queue.indexOf(beforeId);
      if (nextIndex < 0) return false;
      if (currentIndex < nextIndex) nextIndex -= 1;
    }

    if (nextIndex === currentIndex) return false;
    queue.splice(currentIndex, 1);
    queue.splice(nextIndex, 0, id);
    this.debug("queued task reordered", entry, {
      beforeId,
      queueIndex: nextIndex,
    });
    this.publishSnapshot();
    this.drain();
    return true;
  }

  moveSourceQueue(sourceId: string, target: TaskMoveTarget): boolean {
    const currentIndex = this.sourceQueueOrder.indexOf(sourceId);
    if (currentIndex < 0) return false;
    const nextIndex = this.moveTargetIndex(
      currentIndex,
      this.sourceQueueOrder.length,
      target,
    );
    if (nextIndex === currentIndex) return false;
    this.sourceQueueOrder.splice(currentIndex, 1);
    this.sourceQueueOrder.splice(nextIndex, 0, sourceId);
    this.debug("source queue moved", undefined, { sourceId, target });
    this.publishSnapshot();
    this.drain();
    return true;
  }

  moveSourceQueueBefore(
    sourceId: string,
    beforeSourceId: string | null,
  ): boolean {
    const currentIndex = this.sourceQueueOrder.indexOf(sourceId);
    if (currentIndex < 0) return false;

    let nextIndex = this.sourceQueueOrder.length - 1;
    if (beforeSourceId !== null) {
      nextIndex = this.sourceQueueOrder.indexOf(beforeSourceId);
      if (nextIndex < 0) return false;
      if (currentIndex < nextIndex) nextIndex -= 1;
    }

    if (nextIndex === currentIndex) return false;
    this.sourceQueueOrder.splice(currentIndex, 1);
    this.sourceQueueOrder.splice(nextIndex, 0, sourceId);
    this.debug("source queue reordered", undefined, {
      beforeSourceId,
      sourceId,
    });
    this.publishSnapshot();
    this.drain();
    return true;
  }

  moveSourceWorkQueue(
    sourceId: string,
    workKey: string,
    target: TaskMoveTarget,
  ): boolean {
    const queue = this.sourceQueues.get(sourceId);
    if (!queue) return false;

    const selectedIds = new Set<string>();
    for (const id of queue) {
      const entry = this.entries.get(id);
      if (
        (entry?.record.status === "queued" || entry?.record.status === "running") &&
        taskWorkQueueKey(entry.record.subject) === workKey
      ) {
        selectedIds.add(id);
      }
    }
    if (selectedIds.size === 0) return false;

    const selected = queue.filter((id) => selectedIds.has(id));
    const remaining = queue.filter((id) => !selectedIds.has(id));
    const firstSelectedIndex = queue.findIndex((id) => selectedIds.has(id));
    const currentIndex = queue
      .slice(0, firstSelectedIndex)
      .filter((id) => !selectedIds.has(id)).length;
    const nextIndex = this.moveTargetIndex(
      currentIndex,
      remaining.length + 1,
      target,
    );
    const reordered = [
      ...remaining.slice(0, nextIndex),
      ...selected,
      ...remaining.slice(nextIndex),
    ];
    if (
      queue.length === reordered.length &&
      queue.every((id, index) => id === reordered[index])
    ) {
      return false;
    }

    this.sourceQueues.set(sourceId, reordered);
    this.debug("source work queue moved", undefined, {
      sourceId,
      target,
      workKey,
    });
    this.publishSnapshot();
    this.requestDrain();
    return true;
  }

  sortQueuedTasks(mode: TaskQueueSortMode): boolean {
    let changed = this.sortQueue(this.mainQueue, mode);
    for (const queue of this.sourceQueues.values()) {
      changed = this.sortQueue(queue, mode) || changed;
    }
    if (!changed) return false;
    this.debug("queued tasks sorted", undefined, { mode });
    this.publishSnapshot();
    this.drain();
    return true;
  }

  sortSourceQueues(mode: SourceQueueSortMode): boolean {
    const before = this.sourceQueueOrder.join("\u0000");
    this.sourceQueueOrder.sort((left, right) =>
      this.compareSourceQueueOrder(left, right, mode),
    );
    if (this.sourceQueueOrder.join("\u0000") === before) return false;
    this.debug("source queues sorted", undefined, { mode });
    this.publishSnapshot();
    this.drain();
    return true;
  }

  private matchesSourceAccessBlock(
    entry: TaskEntry,
    block: SourceAccessBlockState,
  ): boolean {
    const entryScopeKey = entry.spec.sourceAccessScopeKey?.trim();
    return (
      !this.awaitsServerLane(entry) &&
      entry.record.source?.id === block.sourceId &&
      entry.spec.vpnWorker?.rangeId === block.rangeId &&
      (!entryScopeKey || entryScopeKey === block.scopeKey)
    );
  }

  private isSourceAccessBlocked(entry: TaskEntry): boolean {
    return (
      !this.awaitsServerLane(entry) &&
      this.sourceAccess.isBlocked(
        entry.record.source?.id,
        entry.spec.vpnWorker?.rangeId,
        entry.spec.sourceAccessScopeKey,
      )
    );
  }

  private setSourceAccessUrlForEntry(entry: TaskEntry, url: string): boolean {
    if (entry.sourceExecutorId?.startsWith("server:") || entry.record.status !== "running" || entry.pauseRequested) return false;
    const sourceId = entry.record.source?.id;
    if (!sourceId) return false;
    let scopeKey: string;
    try {
      scopeKey = sourceAccessScopeKey(url, sourceId, entry.spec.vpnWorker?.rangeId);
    } catch {
      return false;
    }

    const configuredScopeKey = entry.spec.sourceAccessScopeKey?.trim();
    if (
      configuredScopeKey &&
      configuredScopeKey !== scopeKey &&
      entry.sourceAccessVerificationRevision !== undefined
    ) {
      return false;
    }
    if (configuredScopeKey !== scopeKey) {
      entry.spec = { ...entry.spec, sourceAccessScopeKey: scopeKey };
    }
    entry.sourceAccessUrl = url;

    const block = this.sourceAccess.get(scopeKey);
    if (!block || entry.sourceAccessVerificationRevision !== undefined) {
      return true;
    }
    entry.sourceAccessPauseRequested = true;
    entry.pauseRequested = true;
    entry.controller.abort(
      new DOMException(TASK_PAUSE_ABORT_MESSAGE, "AbortError"),
    );
    this.publishSnapshot();
    return false;
  }

  private recordSourceAccessChallenge(
    entry: TaskEntry,
    error: SourceAccessRequiredErrorShape,
  ): boolean {
    const sourceId = entry.record.source?.id;
    if (!sourceId) return false;
    const challengeScopeKey = sourceAccessScopeKey(error.challenge.url, sourceId, entry.spec.vpnWorker?.rangeId);
    const configuredScopeKey = entry.spec.sourceAccessScopeKey?.trim();
    if (!configuredScopeKey || configuredScopeKey !== challengeScopeKey) {
      return false;
    }
    const scopeKey = configuredScopeKey;

    const { block, revokedVerificationTaskId } = this.sourceAccess.recordChallenge(
      scopeKey,
      error.challenge,
      {
        sourceId,
        ...(entry.spec.vpnWorker ? {
          rangeId: entry.spec.vpnWorker.rangeId,
          workerGeneration: entry.spec.vpnWorker.generation,
        } : {}),
        taskId: entry.record.id,
        taskKey: entry.spec.sourceAccessVerificationKey,
      },
      describeTaskError(error),
    );
    if (revokedVerificationTaskId) {
      const verificationEntry = this.entries.get(revokedVerificationTaskId);
      if (verificationEntry) {
        verificationEntry.sourceAccessVerificationRevision = undefined;
      }
    }
    this.publishSnapshot();

    this.pauseRunningSourceTasks(
      undefined,
      (candidate) => this.matchesSourceAccessBlock(candidate, block),
      { includeNonCancellable: true, sourceAccess: true },
    );
    if (!entry.pauseRequested) {
      entry.pauseRequested = true;
      entry.controller.abort(
        new DOMException(TASK_PAUSE_ABORT_MESSAGE, "AbortError"),
      );
    }
    this.debug("source access required", entry, {
      challengeKind: error.challenge.kind,
      scopeKey,
      sourceAccessRevision: block.revision,
    });
    this.requeuePausedRunningAfterSettlement(entry);
    return true;
  }

  private hasRunningSourceAccessTask(scopeKey: string): boolean {
    const block = this.sourceAccess.get(scopeKey);
    if (!block) return false;
    for (const entry of this.entries.values()) {
      if (
        entry.record.lane === "source" &&
        entry.record.status === "running" &&
        this.matchesSourceAccessBlock(entry, block)
      ) {
        return true;
      }
    }
    return false;
  }

  private sourceAccessVerificationCandidates(
    scopeKey: string,
    block: SourceAccessBlockState,
  ): TaskEntry[] {
    return [...this.entries.values()].filter(
      (entry) => {
        const entryScopeKey = entry.spec.sourceAccessScopeKey;
        return (
          entry.record.lane === "source" &&
          entry.record.status === "queued" &&
          entry.record.source?.id === block.sourceId &&
          (entry.record.canCancel || entry.record.id === block.originTaskId) &&
          canVerifySourceAccess(
            entry.record.kind,
            entry.record.id === block.originTaskId,
          ) &&
          this.matchesSourceAccessBlock(entry, block) &&
          (!entryScopeKey || entryScopeKey === scopeKey)
        );
      },
    );
  }

  private preferredSourceAccessVerificationCandidate(
    scopeKey: string,
    block: SourceAccessBlockState,
  ): TaskEntry | null {
    const candidates = this.sourceAccessVerificationCandidates(
      scopeKey,
      block,
    );
    const origin = block.originTaskId
      ? candidates.find((entry) => entry.record.id === block.originTaskId)
      : undefined;
    const persistedOrigin = block.originTaskKey
      ? candidates.find(
          (entry) =>
            normalizedSourceAccessTaskKey(
              entry.spec.sourceAccessVerificationKey,
            ) === block.originTaskKey,
        )
      : undefined;
    candidates.sort((left, right) => this.compareTaskOrder(left, right));
    return origin ?? persistedOrigin ?? candidates[0] ?? null;
  }

  private prepareSourceAccessVerificationTask(): TaskEntry | null {
    for (const block of this.sourceAccess.values()) {
      const { scopeKey } = block;
      if (
        !block.verificationRequested ||
        block.verificationTaskId ||
        this.hasRunningSourceAccessTask(scopeKey)
      ) {
        continue;
      }

      const entry = this.preferredSourceAccessVerificationCandidate(
        scopeKey,
        block,
      );
      if (!entry) {
        this.sourceAccess.prepareVerification(scopeKey, undefined);
        this.debug("source access verification request reset", undefined, {
          scopeKey,
          sourceAccessRevision: block.revision,
        });
        this.publishSnapshot();
        continue;
      }
      if (this.backgroundExecutionSuspended ||
        (!this.networkAvailable && this.requiresNetwork(entry)) ||
        (this.downloadFailureStops.globalError &&
          (entry.record.kind === "chapter.download" || entry.record.kind === "chapter.repairMedia"))) continue;
      if (entry.spec.vpnWorker && this.vpnWorkerSlotBusy(entry.spec.vpnWorker.slot)) continue;

      if (!entry.spec.sourceAccessScopeKey) {
        entry.spec = { ...entry.spec, sourceAccessScopeKey: scopeKey };
      }
      entry.sourceAccessVerificationRevision = block.revision;
      this.sourceAccess.prepareVerification(scopeKey, entry.record.id);
      this.debug("source access verification started", entry, {
        scopeKey,
        sourceAccessRevision: block.revision,
      });
      this.publishSnapshot();
      return entry;
    }
    return null;
  }

  private confirmSourceAccessForEntry(
    entry: TaskEntry,
    expectedRevision: number | undefined,
  ): boolean {
    const scopeKey = entry.spec.sourceAccessScopeKey;
    if (
      !scopeKey ||
      expectedRevision === undefined ||
      entry.record.status !== "running" ||
      entry.controller.signal.aborted ||
      entry.pauseRequested
    ) {
      return false;
    }
    if (
      entry.sourceAccessVerificationRevision !== expectedRevision ||
      !this.sourceAccess.matchesVerification(
        scopeKey,
        entry.record.id,
        expectedRevision,
      )
    ) {
      return false;
    }

    // Authentication is proven by the source response, not later media or
    // storage work. Keep the running canary pinned to its verified hostname.
    const block = this.sourceAccess.get(scopeKey);
    this.sourceAccess.clear(scopeKey);
    this.debug("source access verified", entry, {
      scopeKey,
      sourceAccessRevision: expectedRevision,
    });
    this.publishSnapshot();
    this.requestDrain();
    if (block) {
      const confirmation: SourceAccessConfirmation = {
        ...(block.rangeId ? { rangeId: block.rangeId } : {}),
        revision: expectedRevision,
        scopeKey,
        sourceId: block.sourceId,
      };
      for (const listener of this.sourceAccessConfirmedListeners) listener(confirmation);
    }
    return true;
  }

  private requeueFailedSourceAccessVerification(
    entry: TaskEntry,
    error: unknown,
  ): boolean {
    const scopeKey = entry.spec.sourceAccessScopeKey;
    const revision = entry.sourceAccessVerificationRevision;
    if (!scopeKey || revision === undefined) return false;
    if (
      !this.sourceAccess.matchesVerification(scopeKey, entry.record.id, revision)
    ) {
      return false;
    }

    const nextRevision = this.sourceAccess.stopVerification(
      scopeKey,
      describeTaskError(error),
    );
    entry.sourceAccessVerificationRevision = undefined;
    entry.pauseRequested = true;
    this.debug("source access verification failed", entry, {
      error: describeTaskError(error),
      scopeKey,
      sourceAccessRevision: nextRevision,
    });
    this.publishSnapshot();
    this.requeuePausedRunningAfterSettlement(entry);
    return true;
  }

  private revokeSourceAccessVerificationForEntry(entry: TaskEntry): void {
    const scopeKey = entry.spec.sourceAccessScopeKey;
    const revision = entry.sourceAccessVerificationRevision;
    entry.sourceAccessVerificationRevision = undefined;
    if (!scopeKey || revision === undefined) return;
    if (
      !this.sourceAccess.matchesVerification(scopeKey, entry.record.id, revision)
    ) {
      return;
    }

    this.sourceAccess.stopVerification(scopeKey);
    this.publishSnapshot();
  }

  private pauseRunningSourceTasks(
    sourceId?: string,
    shouldPause: (entry: TaskEntry) => boolean = () => true,
    options: {
      includeNonCancellable?: boolean;
      sourceAccess?: boolean;
    } = {},
  ): number {
    let paused = 0;
    for (const entry of this.entries.values()) {
      if (
        (!options.includeNonCancellable && !entry.record.canCancel) ||
        entry.record.lane !== "source" ||
        entry.record.status !== "running" ||
        entry.record.kind === "source.openSite" ||
        (options.sourceAccess &&
          entry.spec.canCompleteWithoutSourceAccess === true &&
          entry.sourceAccessStarted !== true &&
          entry.sourceAccessVerificationRevision === undefined) ||
        (sourceId && entry.record.source?.id !== sourceId) ||
        !shouldPause(entry)
      ) {
        continue;
      }
      if (!entry.pauseRequested) {
        paused += 1;
      }
      if (options.sourceAccess) {
        entry.sourceAccessPauseRequested = true;
      }
      entry.pauseRequested = true;
      entry.controller.abort(
        new DOMException(TASK_PAUSE_ABORT_MESSAGE, "AbortError"),
      );
    }
    return paused;
  }

  private yieldRunningSourceTasks(
    sourceId?: string,
    shouldYield: (entry: TaskEntry) => boolean = () => true,
  ): number {
    let yielded = 0;
    for (const entry of this.entries.values()) {
      if (
        !entry.record.canCancel ||
        entry.record.lane !== "source" ||
        entry.record.status !== "running" ||
        entry.record.kind === "source.openSite" ||
        (sourceId && entry.record.source?.id !== sourceId) ||
        !shouldYield(entry)
      ) {
        continue;
      }
      if (!entry.pauseRequested) {
        yielded += 1;
      }
      entry.pauseRequested = true;
    }
    return yielded;
  }

  private usesSerialSiteDispatch(): boolean {
    return this.serialSiteDispatchOverride ?? isAndroidRuntime();
  }

  private hasActiveInteractiveSourceTask(): boolean {
    const immediateId = this.sourceExecutors.activeImmediateTaskId;
    if (immediateId) {
      const activeImmediate = this.entries.get(immediateId);
      if (
        activeImmediate &&
        activeImmediate.record.status === "running" &&
        (isOpenSiteSourceKind(activeImmediate.record.kind) ||
          activeImmediate.record.priority === "interactive")
      ) {
        return true;
      }
      for (const queue of this.sourceQueues.values()) {
        for (const id of queue) {
          const candidate = this.entries.get(id);
          if (
            candidate?.record.status === "queued" &&
            isOpenSiteSourceKind(candidate.record.kind)
          ) {
            return true;
          }
        }
      }
    }
    for (const taskId of this.sourceExecutors.activePoolTasks.values()) {
      const activePool = this.entries.get(taskId);
      if (
        activePool &&
        activePool.record.status === "running" &&
        !activePool.spec.vpnWorker &&
        activePool.record.priority === "interactive"
      ) {
        return true;
      }
    }
    return false;
  }

  /** Promotes an already-queued task (by dedupe key) to a higher priority and front-of-queue position. */
  promoteTaskPriority(
    dedupeKey: string,
    priority: TaskPriority,
    options: { yieldRunning?: boolean } = {},
  ): boolean {
    const activeId = this.activeDedupeByKey.get(dedupeKey);
    const activeEntry = activeId ? this.entries.get(activeId) : undefined;
    if (!activeEntry) return false;
    return this.promoteQueuedEntryPriority(activeEntry, priority, {
      yieldRunning: options.yieldRunning ?? false,
    });
  }

  private promoteQueuedEntryPriority(
    entry: TaskEntry,
    requestedPriority: TaskPriority,
    options: { yieldRunning: boolean },
  ): boolean {
    if (
      entry.record.status !== "queued" ||
      priorityRank(requestedPriority) >= priorityRank(entry.record.priority)
    ) {
      return false;
    }
    entry.spec = { ...entry.spec, priority: requestedPriority };
    entry.record = {
      ...entry.record,
      priority: requestedPriority,
    };
    if (isUiInteraction(entry) || entry.record.retryAt !== undefined) {
      this.clearTaskRetry(entry);
    }
    const queue = this.queueForEntry(entry);
    if (queue && entry.record.lane === "source") {
      this.removeQueuedId(queue, entry.record.id);
      this.insertSourceQueueEntry(queue, entry);
    }
    this.handleUiResponsiveSourceEnqueue(entry, options);
    this.publishSnapshot();
    this.requestDrain();
    return true;
  }

  private yieldRunningInterruptibleDownloadsForUi(entry: TaskEntry): number {
    if (!this.shouldPromoteForUiResponsiveness(entry) || entry.spec.automatic) return 0;
    let yielded = 0;
    // Android serializes every site WebView operation behind one global
    // dispatch lease, so an active 35s pool extraction would stall interactive
    // navigation or browsing unless preempted back to the queue.
    if (
      this.usesSerialSiteDispatch() &&
      (isOpenSiteSourceKind(entry.record.kind) ||
        entry.record.priority === "interactive")
    ) {
      const preempted = this.pauseRunningSourceTasks(
        undefined,
        (candidate) =>
          isInterruptibleDownloadKind(candidate.record.kind) &&
          !isUiInteraction(candidate) &&
          !candidate.spec.vpnWorker &&
          candidate.sourceExecutorId?.startsWith("pool:") === true,
      );
      if (preempted > 0) {
        this.debug("preempted pool downloads for interactive UI work", entry, {
          preempted,
        });
      }
      yielded += preempted;
    }
    if (canUsePoolExecutorForImmediateInteraction(entry) || usesSearchExecutor(entry)) return yielded;
    const requiresImmediateExecutor = shouldUseImmediateExecutor(entry);
    const immediateYielded = this.yieldRunningSourceTasks(undefined, (candidate) => {
      if (!isInterruptibleDownloadKind(candidate.record.kind)) return false;
      return (
        !requiresImmediateExecutor ||
        candidate.sourceExecutorId === "immediate"
      );
    });
    if (immediateYielded > 0) {
      this.debug("yielded interruptible downloads for UI work", entry, {
        yielded: immediateYielded,
      });
    }
    return yielded + immediateYielded;
  }

  private handleUiResponsiveSourceEnqueue(
    entry: TaskEntry,
    options: { yieldRunning?: boolean } = {},
  ): void {
    if (!this.shouldPromoteForUiResponsiveness(entry)) return;
    this.promoteQueuedUiSourceEntry(entry);
    if (options.yieldRunning !== false) {
      this.yieldRunningInterruptibleDownloadsForUi(entry);
    }
  }

  private shouldPromoteForUiResponsiveness(entry: TaskEntry): boolean {
    return (
      entry.record.lane === "source" &&
      entry.record.status === "queued" &&
      isUiInteraction(entry)
    );
  }

  /**
   * A requested download (for example a single tapped chapter) goes ahead of queued
   * downloads with a lower priority from the same source; other work keeps arrival order.
   */
  private insertSourceQueueEntry(queue: string[], entry: TaskEntry): void {
    if (!isInterruptibleDownloadKind(entry.record.kind) || entry.spec.vpnWorker || isBackgroundPriority(entry.record.priority)) {
      queue.push(entry.record.id);
      return;
    }
    const rank = priorityRank(entry.record.priority);
    // Scan back over the trailing lower-priority downloads only, so same-priority arrivals stay O(1).
    let index = queue.length;
    while (index > 0) {
      const queued = this.entries.get(queue[index - 1]!);
      if (!queued || queued.record.status !== "queued" || queued.spec.vpnWorker ||
          !isInterruptibleDownloadKind(queued.record.kind) || priorityRank(queued.record.priority) <= rank) break;
      index -= 1;
    }
    queue.splice(index, 0, entry.record.id);
  }

  private promoteQueuedUiSourceEntry(entry: TaskEntry): void {
    const queue = this.queueForEntry(entry);
    if (!queue) return;
    this.removeQueuedId(queue, entry.record.id);
    const insertIndex = this.sourceQueueUiInsertIndex(queue, entry);
    queue.splice(insertIndex, 0, entry.record.id);
  }

  private sourceQueueUiInsertIndex(queue: string[], incoming: TaskEntry): number {
    const incomingAutomatic = incoming.spec.automatic ? 1 : 0;
    let index = 0;
    while (index < queue.length) {
      const entry = this.entries.get(queue[index]!);
      if (!entry || !this.shouldPromoteForUiResponsiveness(entry)) break;
      const entryAutomatic = entry.spec.automatic ? 1 : 0;
      if (entryAutomatic > incomingAutomatic) break;
      index += 1;
    }
    return index;
  }

  private cancelOtherOpenSiteTasks(taskId: string): void {
    for (const entry of [...this.entries.values()]) {
      if (
        entry.record.id !== taskId &&
        entry.record.kind === "source.openSite" &&
        (entry.record.status === "queued" || entry.record.status === "running")
      ) {
        this.cancel(entry.record.id);
      }
    }
  }

  private isCancellableActiveEntry(
    entry: TaskEntry,
    options: TaskCancelOptions,
  ): boolean {
    if (!entry.record.canCancel) return false;
    if (entry.record.status !== "queued" && entry.record.status !== "running") {
      return false;
    }
    if (options.sourceId) {
      if (
        entry.record.lane !== "source" ||
        entry.record.source?.id !== options.sourceId
      ) {
        return false;
      }
    }
    if (!options.workKey) return true;
    return taskWorkQueueKey(entry.record.subject) === options.workKey;
  }

  private cancellableActiveEntries(options: TaskCancelOptions): {
    queued: TaskEntry[];
    running: TaskEntry[];
  } {
    const queued: TaskEntry[] = [];
    const running: TaskEntry[] = [];

    for (const entry of this.entries.values()) {
      if (!this.isCancellableActiveEntry(entry, options)) continue;
      if (entry.record.status === "queued") {
        queued.push(entry);
      } else {
        running.push(entry);
      }
    }

    return { queued, running };
  }

  retry(id: string): TaskHandle<unknown> | null {
    const entry = this.entries.get(id);
    if (!entry) return null;
    if (entry.record.status !== "failed" && entry.record.status !== "cancelled") {
      return null;
    }
    const { spec } = entry;
    const retried = spec.retryManually?.() ?? this.enqueue({ ...spec, dedupeKey: spec.dedupeKey });
    this.sourceAccess.replaceOriginTaskId(entry.record.id, retried.id);
    if (entry.record.kind === "chapter.download" || entry.record.kind === "chapter.repairMedia") {
      if (classifyDownloadFailure(entry.record.error).failureClass === "storage") this.resumeSourceQueue();
      else if (!this.isServerDownloadOrigin(entry)) this.resumeSourceQueue(entry.record.source?.id);
    }
    this.publishSnapshot();
    this.requestDrain();
    return retried;
  }

  /** Drops one settled failed or cancelled record, for example after its automatic retry was queued. */
  forgetSettledTask(id: string): boolean {
    const entry = this.entries.get(id);
    if (!entry || (entry.record.status !== "failed" && entry.record.status !== "cancelled")) return false;
    this.deleteEntry(entry);
    this.publishSnapshot();
    return true;
  }

  clearFailedTasks(): number {
    const failedEntries = [...this.entries.values()].filter(
      (entry) => entry.record.status === "failed",
    );
    for (const entry of failedEntries) {
      this.deleteEntry(entry);
    }
    if (failedEntries.length > 0) this.publishSnapshot();
    return failedEntries.length;
  }

  private requiresNetwork(entry: TaskEntry): boolean {
    return entry.record.lane === "source" &&
      entry.record.kind !== "source.clearCookies" &&
      entry.record.kind !== "chapter.deleteDownload";
  }

  setNetworkAvailable(available: boolean, detail?: string): void {
    if (this.networkAvailable === available) return;
    this.networkAvailable = available;
    const previousDetail = this.networkWaitingDetail;
    this.networkWaitingDetail = available ? undefined : detail;
    for (const entry of this.entries.values()) {
      if (!this.requiresNetwork(entry) ||
          (entry.record.status !== "queued" && entry.record.status !== "running")) continue;
      if (available) {
        delete entry.record.waitingForNetwork;
        if (entry.record.detail === previousDetail) delete entry.record.detail;
      } else {
        this.clearTaskRetry(entry);
        entry.record.waitingForNetwork = true;
        entry.record.detail = detail;
        if (entry.record.status === "running" &&
            !(entry.spec.canCompleteWithoutSourceAccess && !entry.sourceAccessStarted)) {
          if (entry.record.kind === "chapter.download" || entry.record.kind === "chapter.repairMedia") {
            const failure = new Error(detail ?? "Network connection was lost.");
            try {
              const chapterId = entry.record.subject?.chapterId;
              const action = !entry.spec.vpnWorker && chapterId !== undefined
                ? downloadRecovery.networkLost(downloadRecoveryKey({ id: chapterId }), failure, { url: entry.sourceAccessUrl })
                : null;
              if (!action || action === "pause") this.reportDownloadFailure(failure, entry.record.source?.id, entry.spec.vpnWorker, entry.record.id);
            } catch (error) { this.reportDownloadFailure(error, entry.record.source?.id, entry.spec.vpnWorker, entry.record.id); }
          }
          entry.pauseRequested = true;
          entry.controller.abort(new DOMException(TASK_PAUSE_ABORT_MESSAGE, "AbortError"));
        }
      }
    }
    this.publishSnapshot();
    if (available) this.requestDrain();
  }

  setBackgroundExecutionSuspended(suspended: boolean, detail?: string): void {
    if (this.backgroundExecutionSuspended === suspended) return;
    this.backgroundExecutionSuspended = suspended;
    if (suspended) this.pauseRunningSourceTasks();
    for (const entry of this.entries.values()) {
      if (entry.record.lane !== "source" ||
          (entry.record.status !== "queued" && entry.record.status !== "running")) continue;
      if (suspended) entry.record.detail = detail;
      else if (entry.record.detail === this.backgroundExecutionDetail) delete entry.record.detail;
    }
    this.backgroundExecutionDetail = suspended ? detail : undefined;
    this.publishSnapshot();
    if (!suspended) this.requestDrain();
  }

  private snapshotPausedTaskGroups(): TaskNotificationGroupKey[] {
    const groups = new Set(this.pausedTaskGroups);
    if (this.sourceQueuesPaused) groups.add("downloads");
    return [...groups].sort();
  }

  pauseTaskGroup(group: TaskNotificationGroupKey): boolean {
    if (group === "downloads") return this.pauseSourceQueue();
    if (this.pausedTaskGroups.has(group)) return false;
    this.pausedTaskGroups.add(group);
    this.pauseRunningSourceTasks(undefined, entry => this.isTaskGroupPaused(entry));
    this.debug("task group paused", undefined, { group });
    this.publishSnapshot();
    this.requestDrain();
    return true;
  }

  resumeTaskGroup(group: TaskNotificationGroupKey): boolean {
    if (group === "downloads") return this.resumeSourceQueue();
    if (!this.pausedTaskGroups.delete(group)) return false;
    this.debug("task group resumed", undefined, { group });
    this.publishSnapshot();
    this.requestDrain();
    return true;
  }

  private isTaskGroupPaused(entry: TaskEntry): boolean {
    if (entry.sourceAccessVerificationRevision !== undefined) return false;
    const group = taskNotificationGroupForKind(entry.record.kind);
    if (group === null) return false;
    if (group === "downloads") return !isUiInteraction(entry) && this.sourceQueuesPaused;
    return this.pausedTaskGroups.has(group);
  }

  getDownloadFailureStops(): DownloadFailureStops {
    return { ...this.downloadFailureStops, sourceErrors: { ...this.downloadFailureStops.sourceErrors } };
  }

  hydrateDownloadFailureStops(stops: DownloadFailureStops): void {
    this.downloadFailureStops = { ...stops, sourceErrors: { ...stops.sourceErrors } };
    if (stops.globalError) this.sourceQueuesPaused = true;
    this.publishSnapshot();
  }

  /** Stops subsequent downloads before the failing executor is released. */
  reportDownloadFailure(
    error: unknown,
    sourceId?: string,
    worker?: VpnDownloadWorkerRef,
    failedTaskId?: string,
    options?: { allowConsecutiveTolerance?: boolean },
  ): void {
    if (
      isAbortError(error) ||
      isDownloadRecoveryNextProfile(error) ||
      isDownloadQueueOwnershipConflictError(error) ||
      ((isHttpNotFoundError(error) || isSkippableIncompleteMediaFailure(error)) && !isDownloadRecoveryHold(error))
    ) {
      return;
    }
    const failure = classifyDownloadFailure(error);
    if (failure.failureClass === "storage" || !sourceId) {
      this.downloadFailureStops = { ...this.downloadFailureStops, globalError: failure.summary };
      this.sourceQueuesPaused = true;
      this.pauseRunningSourceTasks(undefined, candidate => candidate.record.id !== failedTaskId &&
        (candidate.record.kind === "chapter.download" || candidate.record.kind === "chapter.repairMedia"));
    } else if (!worker) {
      if (
        options?.allowConsecutiveTolerance &&
        !isImmediateSourceStopFailure(error) &&
        !isDownloadRecoveryHold(error)
      ) {
        const consecutive = (this.consecutiveDownloadFailures.get(sourceId) ?? 0) + 1;
        this.consecutiveDownloadFailures.set(sourceId, consecutive);
        if (consecutive < CONSECUTIVE_SOURCE_DOWNLOAD_FAILURE_LIMIT) {
          const chapterId = failedTaskId
            ? this.entries.get(failedTaskId)?.record.subject?.chapterId
            : undefined;
          if (chapterId !== undefined) {
            try {
              downloadRecovery.forget([downloadRecoveryKey({ id: chapterId })]);
            } catch (recoveryError) {
              this.reportDownloadFailure(recoveryError, undefined, worker, failedTaskId);
            }
          }
          return;
        }
      }
      this.consecutiveDownloadFailures.delete(sourceId);
      this.downloadFailureStops = { ...this.downloadFailureStops, sourceErrors: {
        ...this.downloadFailureStops.sourceErrors, [sourceId]: failure.summary,
      } };
      this.pauseRunningSourceTasks(sourceId, candidate => candidate.record.id !== failedTaskId &&
        !candidate.spec.vpnWorker && !this.awaitsServerLane(candidate) && (candidate.record.kind === "chapter.download" || candidate.record.kind === "chapter.repairMedia"));
    } else return;
    this.publishSnapshot();
  }

  pauseSourceQueue(sourceId?: string): boolean {
    const paused = this.pauseRunningSourceTasks(
      sourceId,
      entry =>
        isInterruptibleDownloadKind(entry.record.kind) &&
        !isUiInteraction(entry) &&
        entry.sourceAccessVerificationRevision === undefined,
    );
    if (!sourceId) {
      if (this.sourceQueuesPaused) return paused > 0;
      this.sourceQueuesPaused = true;
      this.debug("all source queues paused");
      this.publishSnapshot();
      return true;
    }

    if (this.pausedSourceIds.has(sourceId)) return paused > 0;
    this.pausedSourceIds.add(sourceId);
    this.debug("source queue paused", undefined, { sourceId });
    this.publishSnapshot();
    return true;
  }

  resumeSourceQueue(sourceId?: string): boolean {
    if (!sourceId) {
      this.consecutiveDownloadFailures.clear();
      if (
        !this.sourceQueuesPaused &&
        this.pausedSourceIds.size === 0 &&
        !this.downloadFailureStops.globalError &&
        Object.keys(this.downloadFailureStops.sourceErrors).length === 0
      ) {
        return false;
      }
      downloadRecovery.resume();
      this.sourceQueuesPaused = false;
      this.pausedSourceIds.clear();
      this.downloadFailureStops = { sourceErrors: {} };
      this.debug("all source queues resumed");
      this.publishSnapshot();
      this.drain();
      return true;
    }

    this.consecutiveDownloadFailures.delete(sourceId);
    const paused = this.pausedSourceIds.has(sourceId);
    if (!paused && !Object.hasOwn(this.downloadFailureStops.sourceErrors, sourceId)) return false;
    downloadRecovery.resume(sourceId);
    this.pausedSourceIds.delete(sourceId);
    const sourceErrors = { ...this.downloadFailureStops.sourceErrors };
    delete sourceErrors[sourceId];
    this.downloadFailureStops = { ...this.downloadFailureStops, sourceErrors };
    this.debug("source queue resumed", undefined, { sourceId });
    this.publishSnapshot();
    this.drain();
    return true;
  }

  /** Clears a persisted source-level download failure stop without unpausing manual pauses. */
  clearSourceDownloadFailureStop(sourceId: string): boolean {
    if (!Object.hasOwn(this.downloadFailureStops.sourceErrors, sourceId)) {
      return false;
    }
    this.consecutiveDownloadFailures.delete(sourceId);
    const sourceErrors = { ...this.downloadFailureStops.sourceErrors };
    delete sourceErrors[sourceId];
    this.downloadFailureStops = { ...this.downloadFailureStops, sourceErrors };
    this.debug("cleared source download failure stop", undefined, { sourceId });
    this.publishSnapshot();
    this.requestDrain();
    return true;
  }

  /** Clears stale blocks whose scope hostname no longer matches the plugin's current base URL. */
  reconcileSourceOrigin(
    sourceId: string,
    currentBaseUrl: string,
  ): SourceAccessBlock[] {
    const cleared = this.sourceAccess.clearMismatchedOriginBlocks(
      sourceId,
      currentBaseUrl,
    );
    if (cleared.length === 0) return [];

    const replacementScopeByStale = new Map<string, string>();
    for (const block of cleared) {
      if (block.verificationTaskId) {
        const verificationEntry = this.entries.get(block.verificationTaskId);
        if (verificationEntry) {
          verificationEntry.sourceAccessVerificationRevision = undefined;
        }
      }
      replacementScopeByStale.set(
        block.scopeKey,
        sourceAccessScopeKey(currentBaseUrl, block.sourceId, block.rangeId),
      );
    }

    for (const entry of this.entries.values()) {
      if (
        entry.record.lane !== "source" ||
        entry.record.source?.id !== sourceId ||
        entry.record.status !== "queued"
      ) {
        continue;
      }
      const currentScopeKey = entry.spec.sourceAccessScopeKey?.trim();
      if (!currentScopeKey) continue;
      const nextScopeKey = replacementScopeByStale.get(currentScopeKey);
      if (!nextScopeKey) continue;
      entry.spec = { ...entry.spec, sourceAccessScopeKey: nextScopeKey };
      entry.sourceAccessUrl = undefined;
      entry.sourceAccessVerificationRevision = undefined;
    }

    this.debug("cleared stale source access blocks for origin change", undefined, {
      clearedScopes: cleared.map((block) => block.scopeKey),
      sourceId,
    });
    this.publishSnapshot();
    this.requestDrain();
    return cleared;
  }

  /** Clears ordinary source-access blocks after a browsing route change (e.g. VPN profile switch). */
  clearOrdinarySourceAccessBlocks(reason: string): SourceAccessBlock[] {
    const cleared = this.sourceAccess.clearOrdinaryBlocks();
    if (cleared.length === 0) return [];
    for (const block of cleared) {
      if (block.verificationTaskId) {
        const verificationEntry = this.entries.get(block.verificationTaskId);
        if (verificationEntry) {
          verificationEntry.sourceAccessVerificationRevision = undefined;
        }
      }
    }
    this.debug("cleared ordinary source access blocks", undefined, {
      clearedScopes: cleared.map((block) => block.scopeKey),
      reason,
    });
    this.publishSnapshot();
    this.requestDrain();
    return cleared;
  }

  hydrateSourceAccessBlocks(blocks: Iterable<SourceAccessBlock>): void {
    this.sourceAccess.hydrate(blocks);
    for (const entry of this.entries.values()) {
      entry.sourceAccessVerificationRevision = undefined;
    }
    this.pauseRunningSourceTasks(
      undefined,
      (entry) => this.isSourceAccessBlocked(entry),
      { includeNonCancellable: true, sourceAccess: true },
    );
    this.debug("source access blocks hydrated", undefined, {
      sourceAccessScopesBlocked: this.sourceAccess.size,
    });
    this.publishSnapshot();
    this.drain();
  }

  /** Opening the site does not require, or prove success for, a queued request. */
  canOpenSourceAccessBrowser(scopeKey: string): boolean {
    const block = this.sourceAccess.get(scopeKey);
    return Boolean(
      block &&
        block.rangeId === undefined &&
        block.verificationTaskId === undefined &&
        normalizedSourceAccessUrl(block.challenge.url, scopeKey, block.sourceId),
    );
  }

  hasQueuedSourceAccessWork(scopeKey: string): boolean {
    const block = this.sourceAccess.get(scopeKey);
    return Boolean(
      block && this.sourceAccessVerificationCandidates(scopeKey, block).length > 0,
    );
  }

  canBeginSourceAccessVerification(scopeKey: string): boolean {
    if (this.downloadFailureStops.globalError) return false;
    const block = this.sourceAccess.get(scopeKey);
    return Boolean(
      block &&
        !block.verificationRequested &&
        block.verificationTaskId === undefined &&
        this.sourceAccessVerificationCandidates(scopeKey, block).length > 0,
    );
  }

  async resolveSourceAccessVerificationUrl(
    scopeKey: string,
    expectedRevision: number,
  ): Promise<{
    revision: number;
    scopeKey: string;
    sourceId: string;
    url: string;
  } | null> {
    const block = this.sourceAccess.get(scopeKey);
    if (!block || block.revision !== expectedRevision) return null;
    const fallbackUrl = normalizedSourceAccessUrl(
      block.challenge.url,
      scopeKey,
      block.sourceId,
      block.rangeId,
    );

    const entry = this.preferredSourceAccessVerificationCandidate(
      scopeKey,
      block,
    );
    const sourceId = entry?.record.source?.id;
    if (!entry || !sourceId) return null;
    let candidateScopeKey = entry.spec.sourceAccessScopeKey;
    if (!block.challengeUrlRedacted && candidateScopeKey === scopeKey) {
      return fallbackUrl
        ? { revision: block.revision, scopeKey, sourceId, url: fallbackUrl }
        : null;
    }

    let rebuiltUrl: string | null = null;
    try {
      const value = await entry.spec.resolveSourceAccessUrl?.();
      if (typeof value === "string") {
        const resolvedScopeKey = candidateScopeKey ?? sourceAccessScopeKey(value, sourceId, entry.spec.vpnWorker?.rangeId);
        rebuiltUrl = normalizedSourceAccessUrl(value, resolvedScopeKey, sourceId, entry.spec.vpnWorker?.rangeId);
        if (rebuiltUrl && !candidateScopeKey) {
          candidateScopeKey = resolvedScopeKey;
        }
      }
    } catch {
      rebuiltUrl = null;
    }
    candidateScopeKey ??= scopeKey;

    const current = this.sourceAccess.get(scopeKey);
    if (
      !current ||
      current.revision !== expectedRevision ||
      current.verificationRequested ||
      current.verificationTaskId !== undefined ||
      !this.sourceAccessVerificationCandidates(scopeKey, current).some(
        (candidate) => candidate.record.id === entry.record.id,
      )
    ) {
      return null;
    }
    if (candidateScopeKey !== scopeKey) {
      if (!entry.spec.sourceAccessScopeKey) {
        entry.spec = { ...entry.spec, sourceAccessScopeKey: candidateScopeKey };
        this.publishSnapshot();
      }
      return null;
    }
    const resolvedUrl = rebuiltUrl ?? fallbackUrl;
    if (!resolvedUrl) return null;
    if (rebuiltUrl) {
      this.sourceAccess.refreshChallengeUrl(
        scopeKey,
        rebuiltUrl,
        entry.record.id,
        entry.spec.sourceAccessVerificationKey,
      );
      this.publishSnapshot();
    }
    return { revision: current.revision, scopeKey, sourceId, url: resolvedUrl };
  }

  /** A saved origin is only a browser destination, never an authentication canary. */
  async resolveSourceAccessBrowserUrl(
    scopeKey: string,
    expectedRevision: number,
  ): Promise<{
    revision: number;
    scopeKey: string;
    sourceId: string;
    url: string;
  } | null> {
    if (!this.canOpenSourceAccessBrowser(scopeKey)) return null;
    const target = await this.resolveSourceAccessVerificationUrl(scopeKey, expectedRevision);
    const block = this.sourceAccess.get(scopeKey);
    if (
      !block ||
      block.revision !== expectedRevision ||
      !this.canOpenSourceAccessBrowser(scopeKey)
    ) return null;
    if (target) return target;
    const url = normalizedSourceAccessUrl(block.challenge.url, scopeKey, block.sourceId);
    return url ? { revision: block.revision, scopeKey, sourceId: block.sourceId, url } : null;
  }

  beginSourceAccessVerification(
    scopeKey: string,
    options: { clearIfIdle?: boolean } = {},
  ): boolean {
    const block = this.sourceAccess.get(scopeKey);
    const clearIfIdle = options.clearIfIdle === true && block?.rangeId === undefined;
    if (!block || !(clearIfIdle
      ? this.canOpenSourceAccessBrowser(scopeKey)
      : this.canBeginSourceAccessVerification(scopeKey))) return false;
    const hasCandidates = this.sourceAccessVerificationCandidates(scopeKey, block).length > 0;
    if (!hasCandidates) {
      if (!clearIfIdle) return false;
      downloadRecovery.resume(block.sourceId);
      this.sourceAccess.clear(scopeKey);
      this.debug("source access cleared without queued work", undefined, {
        scopeKey,
        sourceAccessRevision: block.revision,
      });
      this.publishSnapshot();
      this.requestDrain();
      const confirmation: SourceAccessConfirmation = {
        revision: block.revision,
        scopeKey,
        sourceId: block.sourceId,
      };
      for (const listener of this.sourceAccessConfirmedListeners) listener(confirmation);
      return true;
    }
    if (block.verificationRequested) return clearIfIdle;

    downloadRecovery.resume(block.sourceId);
    this.sourceAccess.requestVerification(scopeKey);
    this.debug("source access verification requested", undefined, {
      scopeKey,
      sourceAccessRevision: block.revision,
    });
    this.publishSnapshot();
    this.drain();
    return true;
  }

  beginVpnSourceAccessVerification(taskId: string, worker: VpnDownloadWorkerRef, challenge: SourceAccessChallenge): boolean {
    const entry = this.entries.get(taskId);
    const enrolled = entry?.spec.vpnWorker;
    const sourceId = entry?.record.source?.id;
    if (!entry || entry.record.status !== "queued" || !sourceId || !enrolled ||
      enrolled.rangeId !== worker.rangeId || enrolled.slot !== worker.slot || enrolled.generation !== worker.generation ||
      (challenge.kind !== "captcha" && challenge.kind !== "cloudflare" && challenge.kind !== "forbidden")) return false;
    let scopeKey: string;
    try { scopeKey = sourceAccessScopeKey(challenge.url, sourceId, worker.rangeId); } catch { return false; }
    if (entry.spec.sourceAccessScopeKey && entry.spec.sourceAccessScopeKey !== scopeKey) return false;
    entry.spec = { ...entry.spec, sourceAccessScopeKey: scopeKey };
    this.sourceAccess.recordChallenge(scopeKey, challenge, {
      sourceId, rangeId: worker.rangeId, workerGeneration: worker.generation,
      taskId, taskKey: entry.spec.sourceAccessVerificationKey,
    }, "Source verification is required.");
    this.sourceAccess.requestVerification(scopeKey);
    this.publishSnapshot();
    this.requestDrain();
    return true;
  }

  /** Cancel the blocked origin or active canary, then allow fresh source work. */
  cancelSourceAccessBlock(scopeKey: string, expectedRevision: number): boolean {
    const block = this.sourceAccess.get(scopeKey);
    if (!block || block.revision !== expectedRevision) return false;

    const taskId = block.verificationTaskId ?? block.originTaskId;
    const entry =
      (taskId ? this.entries.get(taskId) : undefined) ??
      (block.originTaskKey
        ? [...this.entries.values()].find((candidate) => (
            normalizedSourceAccessTaskKey(candidate.spec.sourceAccessVerificationKey) ===
              block.originTaskKey &&
            candidate.record.lane === "source" &&
            (candidate.record.status === "queued" || candidate.record.status === "running")
          ))
        : undefined);

    this.batch(() => {
      if (
        entry?.record.lane === "source" &&
        this.matchesSourceAccessBlock(entry, block)
      ) {
        if (entry.record.status === "running") {
          this.cancelRunningEntry(entry);
        } else {
          this.cancelQueuedEntries([entry], false);
        }
      }
      this.sourceAccess.clear(scopeKey);
      this.debug("source access wait cancelled", entry, {
        scopeKey,
        sourceAccessRevision: expectedRevision,
      });
      this.publishSnapshot();
      this.requestDrain();
    });
    return true;
  }

  keepSourceAccessBlocked(scopeKey: string): boolean {
    const block = this.sourceAccess.get(scopeKey);
    if (!block) return false;

    const verificationTaskId = block.verificationTaskId;
    if (!block.verificationRequested && verificationTaskId === undefined) {
      return true;
    }

    const verificationEntry = verificationTaskId
      ? this.entries.get(verificationTaskId)
      : undefined;
    if (verificationEntry) {
      verificationEntry.sourceAccessVerificationRevision = undefined;
    }
    const revision = this.sourceAccess.stopVerification(scopeKey);
    if (verificationTaskId) {
      this.pauseRunningSourceTasks(
        undefined,
        (entry) => entry.record.id === verificationTaskId,
        { includeNonCancellable: true, sourceAccess: true },
      );
    }
    this.debug("source access verification stopped", verificationEntry, {
      scopeKey,
      sourceAccessRevision: revision,
    });
    this.publishSnapshot();
    this.drain();
    return true;
  }

  setSourceForegroundConcurrency(concurrency: number): void {
    const nextConcurrency = Number.isFinite(concurrency)
      ? Math.max(1, Math.round(concurrency))
      : DEFAULT_SOURCE_FOREGROUND_CONCURRENCY;
    if (nextConcurrency === this.sourceForegroundConcurrency) return;
    this.sourceForegroundConcurrency = nextConcurrency;
    if (this.sourceBackgroundConcurrencyFollowsForeground) {
      this.sourceBackgroundConcurrency = nextConcurrency;
    }
    this.sourceExecutors.resize(nextConcurrency);
    this.debug("source foreground concurrency changed", undefined, {
      sourceForegroundConcurrency: nextConcurrency,
      sourceBackgroundConcurrency: this.sourceBackgroundConcurrency,
    });
    this.drain();
  }

  getSnapshot = (): TaskSnapshot => {
    this.materializeSnapshotIfDirty();
    return this.snapshot;
  };

  getTask(id: string): TaskRecord | undefined {
    const entry = this.entries.get(id);
    return entry ? { ...entry.record } : undefined;
  }

  getSourceAccessBlock(scopeKey: string): SourceAccessBlock | undefined {
    const block = this.sourceAccess.get(scopeKey);
    return block ? { ...block, challenge: { ...block.challenge } } : undefined;
  }

  getTaskByDedupeKey(key: string): TaskRecord | undefined {
    const id = this.history.latestId(key);
    return id ? this.getTask(id) : undefined;
  }

  /** Wait until the current source-task execution releases its executor. */
  waitForSourceTaskSettlement(id: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry || entry.record.lane !== "source" || entry.activeReleased) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const waiters =
        this.sourceTaskSettlementWaiters.get(id) ?? new Set<() => void>();
      waiters.add(resolve);
      this.sourceTaskSettlementWaiters.set(id, waiters);
    });
  }

  /** Hold new ordinary chapters while their persistent queue ownership transfers. */
  /** Pauses or resumes queued download-goal work; running work settles and explicit work is unaffected. */
  setAutomaticWorkPaused(paused: boolean): void {
    if (this.automaticWorkPaused === paused) return;
    this.automaticWorkPaused = paused;
    if (!paused) this.requestDrain();
  }

  holdOrdinaryChapterDownloads(): () => void {
    this.ordinaryChapterDownloadHolds += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.ordinaryChapterDownloadHolds -= 1;
      this.requestDrain();
    };
  }

  subscribe = (listener: () => void): (() => void) => {
    this.snapshotListeners.add(listener);
    return () => {
      this.snapshotListeners.delete(listener);
    };
  };

  /** Called each time the coordinator's verification confirms access for a blocked scope. */
  subscribeSourceAccessConfirmed(
    listener: (confirmation: SourceAccessConfirmation) => void,
  ): () => void {
    this.sourceAccessConfirmedListeners.add(listener);
    return () => {
      this.sourceAccessConfirmedListeners.delete(listener);
    };
  }

  subscribeEvents(listener: (event: TaskEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  batch<T>(run: () => T): T {
    this.batchDepth += 1;
    try {
      return run();
    } finally {
      this.batchDepth -= 1;
      if (this.batchDepth === 0) {
        const shouldPublishSnapshot = this.publishSnapshotAfterBatch;
        const shouldDrain = this.drainAfterBatch;
        const taskEvents = this.taskEventsAfterBatch;
        this.publishSnapshotAfterBatch = false;
        this.drainAfterBatch = false;
        this.taskEventsAfterBatch = [];
        if (shouldPublishSnapshot) this.scheduleSnapshotFlush();
        this.publishTaskEventsInChunks(taskEvents);
        if (shouldDrain) this.drain();
      }
    }
  }

  private drain(): void {
    this.drainMain();
    if (this.sourceDispatchBlockedByMainBarrier()) return;
    this.drainImmediateExecutor();
    this.drainSearchExecutors();
    this.drainVpnWorkers();
    this.drainServerLane();
    this.drainSourcePool();
  }

  private isServerDownloadOrigin(entry: TaskEntry): boolean {
    return (entry.record.kind === "chapter.download" || entry.record.kind === "chapter.repairMedia") &&
      entry.chapterDownloadOrigin === "server";
  }

  private awaitsServerLane(entry: TaskEntry): boolean {
    return entry.spec.serverLane === true && entry.serverLaneDone !== true && !entry.spec.vpnWorker &&
      entry.sourceAccessVerificationRevision === undefined;
  }

  private drainServerLane(): void {
    for (const executorId of this.sourceExecutors.freeServerExecutorIds(SERVER_LANE_CONCURRENCY)) {
      const next = this.pickSourceTask((entry) => this.awaitsServerLane(entry), { allowActiveSource: true });
      if (!next) return;
      this.startSource(next, executorId);
    }
  }

  private drainMain(): void {
    // File deletion must not wait behind network work or a WebView cache barrier.
    // Its storage gate and targeted download cancellation protect the files.
    for (const id of [...this.mainQueue]) {
      const entry = this.entries.get(id);
      if (
        entry?.record.status !== "queued" ||
        entry.record.kind !== "maintenance.clearDownloadedContent"
      ) continue;
      this.removeQueuedId(this.mainQueue, id);
      this.start(entry);
    }
    if (this.activeMainTaskId || this.mainQueue.length === 0) return;
    const next = this.nextQueuedMainEntry();
    if (!next) return;
    if (
      isSourceBarrierMainKind(next.entry.record.kind) &&
      this.hasActiveSourceExecutor()
    ) {
      return;
    }
    this.mainQueue.splice(next.index, 1);
    this.activeMainTaskId = next.entry.record.id;
    this.start(next.entry);
  }

  private nextQueuedMainEntry(): { entry: TaskEntry; index: number } | null {
    for (let index = 0; index < this.mainQueue.length; index += 1) {
      const candidate = this.entries.get(this.mainQueue[index]);
      if (!candidate || candidate.record.status !== "queued" || this.isTaskGroupPaused(candidate)) continue;
      return { entry: candidate, index };
    }
    return null;
  }

  private hasActiveSourceExecutor(): boolean {
    return this.sourceExecutors.hasActiveExecutor;
  }

  private sourceDispatchBlockedByMainBarrier(): boolean {
    if (this.activeMainTaskId) {
      const activeMain = this.entries.get(this.activeMainTaskId);
      return Boolean(
        activeMain && isSourceBarrierMainKind(activeMain.record.kind),
      );
    }
    const next = this.nextQueuedMainEntry();
    return Boolean(next && isSourceBarrierMainKind(next.entry.record.kind));
  }

  private drainImmediateExecutor(): void {
    if (this.sourceExecutors.activeImmediateTaskId) return;
    const next = this.pickSourceTask(
      (entry) => isOpenSiteSourceKind(entry.record.kind),
      { allowPaused: true, allowActiveSource: true },
    );
    if (next) {
      this.startSource(next, "immediate");
      return;
    }
    const verification = this.prepareSourceAccessVerificationTask();
    if (verification) {
      this.startSource(verification, this.vpnWorkerExecutor(verification) ?? "immediate");
      if (!verification.spec.vpnWorker) return;
    }
    const browse = this.pickSourceTask(
      entry => !entry.spec.vpnWorker && !this.awaitsServerLane(entry) && isUiInteraction(entry) && !usesSearchExecutor(entry),
      { allowActiveSource: true },
    );
    if (browse) {
      this.startSource(browse, "immediate");
      return;
    }
    const foreground = this.pickSourceTask(
      (entry) => entry.spec.requiresForegroundExecutor === true,
    );
    if (foreground) this.startSource(foreground, "immediate");
  }

  private drainSearchExecutors(): void {
    for (const executor of this.sourceExecutors.freeSearchExecutorIds()) {
      const next = this.pickSourceTask(usesSearchExecutor, { allowActiveSource: true });
      if (!next) return;
      this.startSource(next, executor);
    }
  }

  private vpnWorkerExecutor(entry: TaskEntry): ScraperExecutorId | null {
    const worker = entry.spec.vpnWorker;
    return worker ? `vpn:${worker.slot}:${worker.generation}` : null;
  }

  private vpnWorkerSlotBusy(slot: VpnDownloadWorkerSlot): boolean {
    for (const executor of this.sourceExecutors.activePoolTasks.keys()) {
      if (executor.startsWith(`vpn:${slot}:`)) return true;
    }
    return false;
  }

  /** One cheap pass instead of a full gated queue scan for every idle slot. */
  private queuedVpnWorkerSlots(): Set<number> {
    const slots = new Set<number>();
    for (const queue of this.sourceQueues.values()) {
      for (const id of queue) {
        const entry = this.entries.get(id);
        if (entry?.record.status === "queued" && entry.spec.vpnWorker) {
          slots.add(entry.spec.vpnWorker.slot);
        }
      }
    }
    return slots;
  }

  private drainVpnWorkers(): void {
    const queuedSlots = this.queuedVpnWorkerSlots();
    if (queuedSlots.size === 0) return;
    for (let slot = 0; slot < MAX_VPN_DOWNLOAD_WORKERS; slot++) {
      if (!isVpnDownloadWorkerSlot(slot)) continue;
      if (!queuedSlots.has(slot) || this.vpnWorkerSlotBusy(slot)) continue;
      const next = this.pickSourceTask((entry) => entry.spec.vpnWorker?.slot === slot);
      if (next) this.startSource(next, this.vpnWorkerExecutor(next)!);
    }
  }

  private drainSourcePool(): void {
    const freeExecutorIds = this.sourceExecutors.freePoolExecutorIds();
    if (freeExecutorIds.length === 0) return;
    const activeImmediateEntry = this.sourceExecutors.activeImmediateTaskId
      ? this.entries.get(this.sourceExecutors.activeImmediateTaskId)
      : undefined;
    const immediateExecutorHasDownload =
      activeImmediateEntry !== undefined &&
      isInterruptibleDownloadKind(activeImmediateEntry.record.kind);

    for (const sourceId of this.orderedSourceQueueIds()) {
      if (freeExecutorIds.length === 0) return;

      for (let index = 0; index < freeExecutorIds.length; index += 1) {
        const executorId = freeExecutorIds[index]!;
        const immediateInteraction = immediateExecutorHasDownload
          ? this.pickSourceTaskFromQueue(
              sourceId,
              (entry) =>
                !this.awaitsServerLane(entry) &&
                canUsePoolExecutorForImmediateInteraction(entry) &&
                this.canUseExecutorForSource(entry, executorId),
              { allowActiveSource: true },
            )
          : null;
        const next =
          immediateInteraction ??
          this.pickSourceTaskFromQueue(sourceId, (entry) => {
            if (entry.spec.vpnWorker || this.awaitsServerLane(entry)) return false;
            if (shouldUseImmediateExecutor(entry) || usesSearchExecutor(entry)) return false;
            if (!this.canUseExecutorForSource(entry, executorId)) return false;
            if (
              this.usesSerialSiteDispatch() &&
              isInterruptibleDownloadKind(entry.record.kind) &&
              !isUiInteraction(entry) &&
              this.hasActiveInteractiveSourceTask()
            ) {
              return false;
            }
            if (
              isBackgroundPriority(entry.record.priority) &&
              this.sourceExecutors.activeBackgroundCount >=
                this.sourceBackgroundConcurrency
            ) {
              return false;
            }
            return true;
          });
        if (!next) continue;
        freeExecutorIds.splice(index, 1);
        this.startSource(next, executorId);
        break;
      }
    }
  }

  private canUseExecutorForSource(
    entry: TaskEntry,
    executorId: ScraperExecutorId,
  ): boolean {
    if (entry.spec.vpnWorker) return this.vpnWorkerExecutor(entry) === executorId;
    return this.sourceExecutors.canUseExecutor(
      entry.record.source?.id,
      executorId,
      (sourceId) => this.hasRunnableQueuedPoolSource(sourceId),
    );
  }

  private hasRunnableQueuedPoolSource(sourceId: string): boolean {
    const queue = this.sourceQueues.get(sourceId);
    if (!queue) return false;
    for (const id of queue) {
      const entry = this.entries.get(id);
      if (
        entry?.record.status === "queued" &&
        !entry.spec.vpnWorker &&
        !this.awaitsServerLane(entry) &&
        !shouldUseImmediateExecutor(entry) &&
        !usesSearchExecutor(entry) &&
        this.canStartSourceTask(entry, { allowActiveSource: true }) &&
        !this.isSourceQueuePaused(entry) &&
        !(this.isSourceAccessBlocked(entry) && !this.canRunBeforeSourceGates(entry))
      ) {
        return true;
      }
    }
    return false;
  }

  private hasQueuedSource(sourceId: string): boolean {
    const queue = this.sourceQueues.get(sourceId);
    if (!queue) return false;
    for (const id of queue) {
      const entry = this.entries.get(id);
      if (entry?.record.status === "queued") {
        return true;
      }
    }
    return false;
  }

  private startSource(entry: TaskEntry, executorId: ScraperExecutorId): void {
    // Keep the slot while running so pauses, retries, and local checks preserve manual order.
    const sourceId = executorId.startsWith("server:")
      ? SERVER_LANE_LEASE_KEY
      : entry.spec.vpnWorker?.rangeId ?? entry.record.source!.id;
    this.sourceExecutors.acquire(entry.record.id, {
      sourceId,
      executorId,
      background: !entry.spec.vpnWorker && !executorId.startsWith("server:") && isBackgroundPriority(entry.record.priority),
    });
    entry.sourceExecutorId = executorId;
    entry.activeReleased = false;
    this.start(entry);
  }

  private pickSourceTask(
    predicate: (entry: TaskEntry) => boolean,
    options: {
      allowPaused?: boolean;
      allowActiveSource?: boolean;
    } = {},
  ): TaskEntry | null {
    const candidates: TaskEntry[] = [];
    for (const queue of this.sourceQueues.values()) {
      let sourceCandidate: TaskEntry | null = null;
      for (const id of queue) {
        const entry = this.entries.get(id);
        if (!entry || entry.record.status !== "queued" || !entry.record.source) {
          continue;
        }
        if (!this.canStartSourceTask(entry, options)) continue;
        const canRunBeforeSourceGates = this.canRunBeforeSourceGates(entry);
        if (
          !options.allowPaused &&
          (this.isSourceQueuePaused(entry) ||
            (this.isSourceAccessBlocked(entry) && !canRunBeforeSourceGates))
        ) {
          continue;
        }
        if (!canRunBeforeSourceGates) {
          const cooldownDelay = this.sourceCooldownDelay(entry);
          if (cooldownDelay > 0) {
            this.sourceCooldowns.scheduleDrain(
              entry.spec.sourceCooldownKey!,
              cooldownDelay,
            );
            continue;
          }
        }
        if (!predicate(entry)) continue;
        sourceCandidate = entry;
        break;
      }
      if (sourceCandidate) candidates.push(sourceCandidate);
    }

    candidates.sort((a, b) => this.compareTaskOrder(a, b));
    return candidates[0] ?? null;
  }

  private pickSourceTaskFromQueue(
    sourceId: string,
    predicate: (entry: TaskEntry) => boolean,
    options: {
      allowPaused?: boolean;
      allowActiveSource?: boolean;
    } = {},
  ): TaskEntry | null {
    const queue = this.sourceQueues.get(sourceId);
    if (!queue) return null;

    for (const id of queue) {
      const entry = this.entries.get(id);
      if (!entry || entry.record.status !== "queued" || !entry.record.source) {
        continue;
      }
      if (!this.canStartSourceTask(entry, options)) continue;
      const canRunBeforeSourceGates = this.canRunBeforeSourceGates(entry);
      if (
        !options.allowPaused &&
        (this.isSourceQueuePaused(entry) ||
          (this.isSourceAccessBlocked(entry) && !canRunBeforeSourceGates))
      ) {
        continue;
      }
      if (!canRunBeforeSourceGates) {
        const cooldownDelay = this.sourceCooldownDelay(entry);
        if (cooldownDelay > 0) {
          this.sourceCooldowns.scheduleDrain(
            entry.spec.sourceCooldownKey!,
            cooldownDelay,
          );
          continue;
        }
      }
      if (predicate(entry)) return entry;
    }

    return null;
  }

  private canRunBeforeSourceGates(entry: TaskEntry): boolean {
    return (
      entry.spec.canCompleteWithoutSourceAccess === true &&
      entry.sourceAccessDeferred !== true
    );
  }

  private isSourceQueuePaused(entry: TaskEntry): boolean {
    if (this.isTaskGroupPaused(entry)) return true;
    if (!isInterruptibleDownloadKind(entry.record.kind)) return false;
    if (this.downloadFailureStops.globalError) return true;
    if (isUiInteraction(entry)) return false;
    const sourceId = entry.record.source?.id;
    return (
      this.sourceQueuesPaused ||
      (sourceId !== undefined && (this.pausedSourceIds.has(sourceId) ||
        !entry.spec.vpnWorker && !this.awaitsServerLane(entry) && Object.hasOwn(this.downloadFailureStops.sourceErrors, sourceId)))
    );
  }

  private sourceFairnessKey(entry: TaskEntry): string | null {
    return entry.record.source?.id ?? null;
  }

  private canStartSourceTask(
    entry: TaskEntry,
    options: { allowActiveSource?: boolean } = {},
  ): boolean {
    if (this.downloadFailureStops.globalError &&
      (entry.record.kind === "chapter.download" || entry.record.kind === "chapter.repairMedia")) return false;
    if (entry.record.kind === "chapter.download" || entry.record.kind === "chapter.repairMedia") {
      const storageSourceId = entry.record.subject?.pluginId ?? entry.record.source?.id;
      if (storageSourceId !== undefined && isChapterStorageBlockedForSource(storageSourceId)) {
        return false;
      }
    }
    if (this.backgroundExecutionSuspended || entry.retryTimer !== undefined) return false;
    if (this.automaticWorkPaused && entry.spec.automatic) return false;
    if (this.ordinaryChapterDownloadHolds > 0 && entry.record.kind === "chapter.download" &&
      entry.record.subject?.pluginId !== LOCAL_PLUGIN_ID && !entry.spec.vpnWorker && entry.sourceAccessVerificationRevision === undefined) return false;
    if (!this.networkAvailable && this.requiresNetwork(entry)) return false;
    if (options.allowActiveSource) return true;
    const sourceId = entry.spec.vpnWorker?.rangeId ?? entry.record.source?.id;
    if (!sourceId) return true;
    return !this.hasActiveNonUiSourceTask(sourceId);
  }

  private hasActiveNonUiSourceTask(sourceId: string): boolean {
    const activeIds = this.sourceExecutors.activeTaskIds(sourceId);
    if (!activeIds) return false;
    for (const id of activeIds) {
      const activeEntry = this.entries.get(id);
      if (activeEntry && !isOpenSiteSourceKind(activeEntry.record.kind) && !isUiInteraction(activeEntry)) {
        return true;
      }
    }
    return false;
  }

  private compareTaskOrder(a: TaskEntry, b: TaskEntry): number {
    const priority = priorityRank(a.record.priority) - priorityRank(b.record.priority);
    if (priority !== 0) return priority;
    const aAutomatic = a.spec.automatic ? 1 : 0;
    const bAutomatic = b.spec.automatic ? 1 : 0;
    if (aAutomatic !== bAutomatic) return aAutomatic - bAutomatic;
    const aFairnessKey = this.sourceFairnessKey(a);
    const bFairnessKey = this.sourceFairnessKey(b);
    const aSourceLastServed = aFairnessKey
      ? this.sourceLastServedAt.get(aFairnessKey) ?? 0
      : 0;
    const bSourceLastServed = bFairnessKey
      ? this.sourceLastServedAt.get(bFairnessKey) ?? 0
      : 0;
    if (aSourceLastServed !== bSourceLastServed) {
      return aSourceLastServed - bSourceLastServed;
    }
    return a.record.createdAt - b.record.createdAt;
  }

  private sourceCooldownDelay(entry: TaskEntry): number {
    return isUiInteraction(entry) ? 0 : this.sourceCooldowns.delay(entry.spec.sourceCooldownKey);
  }

  private tryStartSourceAccess(entry: TaskEntry, route?: TaskSourceRoute): boolean {
    if (route && route.source.id !== entry.record.source?.id) {
      if (entry.record.status !== "running" || entry.controller.signal.aborted) return false;
      if (entry.sourceAccessStarted) throw new Error("A source route cannot change after source access starts.");
      if (!route.source.id.trim()) throw new Error("A source route requires a source identity.");
      // Do not mutate a live lease. Apply the new queue only after this run settles.
      entry.pendingSourceRoute = { ...route, source: { ...route.source } };
      if (entry.sourceExecutorId?.startsWith("server:")) entry.serverLaneDone = true;
      entry.sourceAccessDeferred = true;
      return false;
    }
    if (entry.sourceExecutorId?.startsWith("server:")) {
      // The server lane never reaches the source; the same task continues on its source route.
      entry.serverLaneDone = true;
      entry.sourceAccessDeferred = true;
      return false;
    }
    if (
      entry.record.status !== "running" ||
      entry.controller.signal.aborted ||
      !this.networkAvailable ||
      entry.pauseRequested ||
      this.isTaskGroupPaused(entry)
    ) {
      entry.sourceAccessDeferred = true;
      return false;
    }
    if (entry.sourceAccessVerificationRevision !== undefined) {
      entry.sourceAccessStarted = true;
      entry.chapterDownloadOrigin = "source";
      return true;
    }

    const cooldownDelay = this.sourceCooldownDelay(entry);
    if (cooldownDelay > 0) {
      this.sourceCooldowns.scheduleDrain(
        entry.spec.sourceCooldownKey!,
        cooldownDelay,
      );
    }
    if (cooldownDelay > 0 || this.isSourceAccessBlocked(entry)) {
      entry.sourceAccessDeferred = true;
      return false;
    }

    entry.sourceAccessStarted = true;
    entry.chapterDownloadOrigin = "source";
    return true;
  }

  private start(entry: TaskEntry): void {
    if (entry.retryAttempt) delete entry.record.detail;
    entry.sourceAccessDeferred = false;
    entry.sourceAccessStarted = false;
    entry.chapterDownloadOrigin = entry.spec.serverLane === true ? "server" : undefined;
    this.setStatus(entry, "running", {
      canCancel: taskCanCancel(entry.spec.kind, entry.spec.canCancel),
      canRetry: false,
      startedAt: Date.now(),
    });
    this.debug("started", entry);

    const sourceAccessVerificationRevision =
      entry.sourceAccessVerificationRevision;
    let sourceAccessConfirmed = false;
    const context: TaskRunContext = {
      confirmSourceAccess: () => {
        if (entry.spec.vpnWorker && sourceAccessVerificationRevision !== undefined) {
          sourceAccessConfirmed = this.sourceAccess.matchesVerification(
            entry.spec.sourceAccessScopeKey!, entry.record.id, sourceAccessVerificationRevision,
          );
          return sourceAccessConfirmed;
        }
        const confirmed = this.confirmSourceAccessForEntry(
          entry,
          sourceAccessVerificationRevision,
        );
        sourceAccessConfirmed ||= confirmed;
        return confirmed;
      },
      executor: entry.sourceExecutorId,
      setSourceAccessUrl: (url) =>
        this.setSourceAccessUrlForEntry(entry, url),
      shouldYield: () => entry.pauseRequested === true,
      signal: entry.controller.signal,
      sourceAccessVerification:
        sourceAccessVerificationRevision !== undefined,
      taskId: entry.record.id,
      setChapterDownloadPhase: (chapterDownloadPhase) => {
        if (entry.controller.signal.aborted) return;
        if (chapterDownloadPhase === "server-lookup" || chapterDownloadPhase === "server-download") {
          entry.chapterDownloadOrigin = "server";
        } else if (chapterDownloadPhase === "source-download") {
          entry.chapterDownloadOrigin = "source";
        }
        entry.record = { ...entry.record, chapterDownloadPhase };
        this.publishTaskEvent(entry, entry.record.status);
      },
      setDetail: (detail) => {
        entry.record = { ...entry.record, detail };
        this.publishTaskEvent(entry, entry.record.status);
      },
      setProgress: (progress) => {
        entry.record = { ...entry.record, progress };
        this.publishTaskEvent(entry, entry.record.status);
      },
      ...(entry.spec.canCompleteWithoutSourceAccess === true
        ? {
            tryStartSourceAccess: (route) => this.tryStartSourceAccess(entry, route),
          }
        : {}),
    };

    Promise.resolve()
      .then(() => {
        context.signal.throwIfAborted();
        return this.runWithScraperExecutorContext(entry, context);
      })
      .then((value) => {
        if (entry.controller.signal.aborted) {
          if (entry.pauseRequested && entry.record.lane === "source") {
            if (
              entry.sourceAccessPauseRequested &&
              entry.spec.canCancel === false &&
              sourceAccessVerificationRevision === undefined
            ) {
              entry.sourceAccessPauseRequested = false;
              entry.pauseRequested = false;
            } else {
              this.requeuePausedRunningAfterSettlement(entry);
              return;
            }
          } else {
            this.finishCancelledRunningAfterSettlement(entry);
            return;
          }
        }
        if (entry.sourceAccessDeferred) {
          this.requeueDeferredSourceAccessAfterSettlement(entry);
          return;
        }
        if (entry.spec.vpnWorker && sourceAccessConfirmed) {
          sourceAccessConfirmed = this.confirmSourceAccessForEntry(entry, sourceAccessVerificationRevision);
        }
        if (sourceAccessVerificationRevision !== undefined && this.isServerDownloadOrigin(entry)) {
          this.revokeSourceAccessVerificationForEntry(entry);
        }
        if (
          sourceAccessVerificationRevision !== undefined &&
          !this.isServerDownloadOrigin(entry) &&
          !sourceAccessConfirmed &&
          this.requeueFailedSourceAccessVerification(
            entry,
            new Error("Source access verification was not confirmed."),
          )
        ) {
          return;
        }
        if (
          !this.isServerDownloadOrigin(entry) &&
          entry.record.source?.id &&
          (entry.record.kind === "chapter.download" || entry.record.kind === "chapter.repairMedia")
        ) {
          this.consecutiveDownloadFailures.delete(entry.record.source.id);
        }
        this.finishRunning(entry, "succeeded", {
          canCancel: false,
          canRetry: false,
          finishedAt: Date.now(),
        });
        if (entry.record.status === "succeeded") entry.resolve(value);
      })
      .catch((error) => {
        const cancelled = entry.controller.signal.aborted || isAbortError(error);
        const sourceAccessError = this.isServerDownloadOrigin(entry) || classifyDownloadFailure(error).failureClass === "storage"
          ? null : normalizeSourceAccessRequiredError(error, entry.sourceAccessUrl);
        if (cancelled && entry.record.status === "cancelled") {
          this.finishCancelledRunningAfterSettlement(entry);
          return;
        }
        if (
          entry.record.lane === "source" &&
          entry.record.status === "running" &&
          sourceAccessError &&
          this.recordSourceAccessChallenge(entry, sourceAccessError)
        ) {
          return;
        }
        if (!cancelled && (!this.isServerDownloadOrigin(entry) || classifyDownloadFailure(error).failureClass === "storage") &&
            (entry.record.kind === "chapter.download" || entry.record.kind === "chapter.repairMedia")) {
          this.reportDownloadFailure(
            error,
            entry.record.source?.id,
            entry.spec.vpnWorker,
            entry.record.id,
            { allowConsecutiveTolerance: true },
          );
        }
        if (this.requiresNetwork(entry) && entry.record.status === "running" &&
            (!entry.spec.vpnWorker || cancelled) &&
            (!this.networkAvailable || isNetworkUnavailableError(error))) {
          this.requeuePausedRunningAfterSettlement(entry);
          return;
        }
        if (entry.pauseRequested && entry.record.lane === "source" && cancelled) {
          this.requeuePausedRunningAfterSettlement(entry);
          return;
        }
        if (!sourceAccessError && (entry.record.kind === "chapter.download" ||
            entry.record.kind === "chapter.repairMedia")) {
          this.revokeSourceAccessVerificationForEntry(entry);
        }
        if (
          entry.record.lane === "source" &&
          entry.record.status === "running" &&
          this.requeueFailedSourceAccessVerification(entry, error)
        ) {
          return;
        }
        if (!cancelled && entry.record.kind !== "chapter.download" && entry.record.kind !== "chapter.repairMedia" && this.requeueRetryableTask(entry, error)) return;
        if (!cancelled) {
          console.error("[task-scheduler] task failed", {
            error: describeTaskError(error),
            kind: entry.record.kind,
            sourceId: entry.record.source?.id,
            taskId: entry.record.id,
            title: entry.record.title,
          });
        }
        this.finishRunning(entry, cancelled ? "cancelled" : "failed", {
          canCancel: false,
          canRetry: !entry.spec.vpnWorker && (cancelled || entry.spec.canRetry === true ||
            entry.spec.retryManually !== undefined || entry.spec.retry !== undefined),
          error: cancelled ? undefined : describeTaskError(error),
          finishedAt: Date.now(),
        });
        if (entry.record.status === "cancelled" || entry.record.status === "failed") {
          entry.reject(error);
        }
      });
  }

  private clearTaskRetry(entry: TaskEntry): void {
    if (entry.retryTimer !== undefined) clearTimeout(entry.retryTimer);
    entry.retryTimer = undefined;
    if (entry.record.retryAt !== undefined) {
      entry.record = { ...entry.record };
      delete entry.record.retryAt;
    }
  }

  private requeueRetryableTask(entry: TaskEntry, error: unknown): boolean {
    if (
      entry.record.lane !== "source" || entry.record.status !== "running" ||
      entry.controller.signal.aborted || !entry.spec.retry
    ) return false;
    const attempt = (entry.retryAttempt ?? 0) + 1;
    let decision;
    try {
      decision = entry.spec.retry(error, attempt);
    } catch {
      return false;
    }
    if (!decision || !Number.isFinite(decision.delayMs) || decision.delayMs < 0) {
      return false;
    }
    const previousStatus = entry.record.status;
    this.revokeSourceAccessVerificationForEntry(entry);
    // The old run and its native scraper have settled before the executor is released.
    this.releaseActive(entry);
    if (entry.dedupeKey) this.activeDedupeByKey.set(entry.dedupeKey, entry.record.id);
    entry.retryAttempt = attempt;
    entry.controller = new AbortController();
    entry.pauseRequested = false;
    entry.sourceAccessPauseRequested = false;
    entry.sourceAccessDeferred = false;
    entry.sourceAccessStarted = false;
    const next = { ...entry.record };
    delete next.startedAt;
    delete next.finishedAt;
    delete next.error;
    entry.record = {
      ...next, status: "queued", canCancel: taskCanCancel(entry.spec.kind, entry.spec.canCancel),
      canRetry: false, detail: decision.detail,
    };
    // Queued retry work remains active for batch accounting and the Android task FGS.
    // A timer, rather than a sleeping executor, lets unrelated source/UI work continue.
    entry.retryTimer = setTimeout(() => {
      entry.retryTimer = undefined;
      if (this.entries.get(entry.record.id) === entry && entry.record.status === "queued") {
        this.drain();
      }
    }, Math.max(1, Math.min(2_147_483_647, Math.round(decision.delayMs))));
    this.debug("waiting for automatic retry", entry, { attempt, delayMs: decision.delayMs });
    this.publish(entry, previousStatus);
    this.drain();
    return true;
  }

  private runWithScraperExecutorContext(
    entry: TaskEntry,
    context: TaskRunContext,
  ): Promise<unknown> {
    if (entry.record.lane !== "source" || !entry.record.source) {
      if (entry.record.kind === "backup.export" || entry.record.kind === "backup.auto" || entry.record.kind === "backup.restore") {
        return runExclusiveChapterStorageOperation(
          { kind: "all" }, context.signal, () => entry.spec.run(context),
        );
      }
      return entry.spec.run(context);
    }

    const executorId = entry.sourceExecutorId;
    if (!executorId) {
      return Promise.reject(new Error("Source task is missing a scraper executor."));
    }
    // Server-lane transfers are app-owned HTTP, so they must not claim the source's scraper route.
    if (executorId.startsWith("server:")) return entry.spec.run(context);

    return runWithScraperExecutor(
      entry.record.source.id,
      entry.record.id,
      executorId,
      context.signal,
      () => entry.spec.run(context),
    );
  }

  private finishRunning(
    entry: TaskEntry,
    status: TaskStatus,
    patch: Partial<TaskRecord>,
  ): boolean {
    if (entry.record.status !== "running") return false;
    this.setStatus(entry, status, patch);
    this.debug("finished", entry);
    this.releaseActive(entry);
    this.trimHistory();
    this.drain();
    return true;
  }

  private cancelRunningEntry(entry: TaskEntry): boolean {
    if (entry.record.status !== "running") return false;
    this.debug("cancel requested", entry);
    this.revokeSourceAccessVerificationForEntry(entry);
    entry.sourceAccessPauseRequested = false;
    entry.pauseRequested = false;
    entry.controller.abort(new TaskUserCancelledError());
    this.cancelRunning(entry);
    return true;
  }

  private cancelRunning(entry: TaskEntry): void {
    this.setStatus(entry, "cancelled", {
      canCancel: false,
      canRetry: !entry.spec.vpnWorker,
      finishedAt: Date.now(),
    });
    if (
      entry.dedupeKey &&
      this.activeDedupeByKey.get(entry.dedupeKey) === entry.record.id
    ) {
      this.activeDedupeByKey.delete(entry.dedupeKey);
    }
    entry.reject(new TaskUserCancelledError());
    if (entry.record.lane === "main") {
      this.releaseActive(entry);
      this.trimHistory();
      this.drain();
    }
  }

  private finishCancelledRunningAfterSettlement(entry: TaskEntry): void {
    if (entry.activeReleased) return;
    this.debug("cancelled task settled", entry);
    this.releaseActive(entry);
    this.trimHistory();
    this.drain();
  }

  private requeuePausedRunningAfterSettlement(entry: TaskEntry): void {
    if (entry.activeReleased) return;
    const previousStatus = entry.record.status;
    const sourceCooldownKey = entry.spec.sourceCooldownKey;
    this.revokeSourceAccessVerificationForEntry(entry);
    this.debug("paused task settled", entry);
    this.releaseActive(entry);
    this.applyPendingSourceRoute(entry);
    if (sourceCooldownKey && !isUiInteraction(entry)) {
      this.sourceCooldowns.clear(sourceCooldownKey);
    }
    if (entry.dedupeKey) {
      this.activeDedupeByKey.set(entry.dedupeKey, entry.record.id);
    }
    entry.controller = new AbortController();
    entry.sourceAccessPauseRequested = false;
    entry.pauseRequested = false;

    const nextRecord = { ...entry.record };
    delete nextRecord.startedAt;
    delete nextRecord.finishedAt;
    delete nextRecord.error;
    entry.record = {
      ...nextRecord,
      status: "queued",
      canCancel: taskCanCancel(entry.spec.kind, entry.spec.canCancel),
      canRetry: false,
    };
    this.entries.set(entry.record.id, entry);
    this.publish(entry, previousStatus);
    this.drain();
  }

  private requeueDeferredSourceAccessAfterSettlement(entry: TaskEntry): void {
    if (entry.activeReleased) return;
    const previousStatus = entry.record.status;
    this.debug("source access deferred", entry);
    this.releaseActive(entry);
    this.applyPendingSourceRoute(entry);
    if (entry.dedupeKey) {
      this.activeDedupeByKey.set(entry.dedupeKey, entry.record.id);
    }
    entry.controller = new AbortController();
    entry.sourceAccessPauseRequested = false;
    entry.pauseRequested = false;
    entry.sourceAccessStarted = false;

    const nextRecord = { ...entry.record };
    delete nextRecord.startedAt;
    delete nextRecord.finishedAt;
    delete nextRecord.error;
    entry.record = {
      ...nextRecord,
      status: "queued",
      canCancel: taskCanCancel(entry.spec.kind, entry.spec.canCancel),
      canRetry: false,
    };
    this.entries.set(entry.record.id, entry);
    this.publish(entry, previousStatus);
    this.drain();
  }

  private applyPendingSourceRoute(entry: TaskEntry): void {
    const route = entry.pendingSourceRoute;
    if (!route) return;
    this.revokeSourceAccessVerificationForEntry(entry);
    this.removeFromSourceQueue(entry);
    entry.pendingSourceRoute = undefined;
    entry.sourceAccessUrl = undefined;
    entry.spec = { ...entry.spec, source: route.source, sourceAccessScopeKey: undefined,
      sourceAccessVerificationKey: route.sourceAccessVerificationKey, sourceCooldownKey: route.sourceCooldownKey };
    entry.record = { ...entry.record, source: route.source };
    this.ensureSourceQueueOrder(route.source.id);
    const queue = this.sourceQueues.get(route.source.id) ?? [];
    this.insertSourceQueueEntry(queue, entry);
    this.sourceQueues.set(route.source.id, queue);
  }

  private releaseActive(entry: TaskEntry): void {
    if (entry.record.lane === "main") {
      if (this.activeMainTaskId === entry.record.id) this.activeMainTaskId = null;
    } else {
      const sourceId = entry.record.source?.id;
      this.sourceExecutors.release(
        entry.record.id,
        Boolean(sourceId && this.hasQueuedSource(sourceId)),
      );
      const fairnessKey = this.sourceFairnessKey(entry);
      if (fairnessKey) {
        this.sourceLastServedAt.set(fairnessKey, Date.now());
      }
      entry.sourceExecutorId = undefined;
      entry.activeReleased = true;
      const settlementWaiters = this.sourceTaskSettlementWaiters.get(
        entry.record.id,
      );
      if (settlementWaiters) {
        this.sourceTaskSettlementWaiters.delete(entry.record.id);
        for (const resolve of settlementWaiters) resolve();
      }
      if (!isUiInteraction(entry) && (
        entry.spec.canCompleteWithoutSourceAccess !== true ||
        entry.sourceAccessStarted === true
      )) {
        this.sourceCooldowns.set(
          entry.spec.sourceCooldownKey,
          entry.spec.sourceCooldownMs ?? 0,
        );
      }
    }

    if (
      entry.dedupeKey &&
      this.activeDedupeByKey.get(entry.dedupeKey) === entry.record.id
    ) {
      this.activeDedupeByKey.delete(entry.dedupeKey);
    }
    this.scheduleTerminalCleanup(entry);
  }

  private setStatus(
    entry: TaskEntry,
    status: TaskStatus,
    patch: Partial<TaskRecord> = {},
  ): void {
    const previousStatus = entry.record.status;
    entry.record = {
      ...entry.record,
      ...patch,
      status,
    };
    if (status !== "queued" && status !== "running") {
      if (entry.record.lane === "source") this.removeFromSourceQueue(entry);
      delete entry.record.waitingForNetwork;
      if (entry.record.detail === this.networkWaitingDetail) delete entry.record.detail;
    }
    this.entries.set(entry.record.id, entry);
    this.publish(entry, previousStatus);
    this.scheduleTerminalCleanup(entry);
  }

  private scheduleTerminalCleanup(entry: TaskEntry): void {
    if (entry.record.status !== "succeeded" && entry.record.status !== "cancelled") {
      return;
    }
    if (!entry.activeReleased) return;

    this.history.scheduleCleanup(entry.record.id);
  }

  private publish(entry: TaskEntry, previousStatus: TaskStatus | null): void {
    this.publishSnapshot();
    this.publishTaskEvent(entry, previousStatus);
  }

  private publishTaskEvent(
    entry: TaskEntry,
    previousStatus: TaskStatus | null,
  ): void {
    const event = { task: { ...entry.record }, previousStatus };
    if (this.batchDepth > 0) {
      this.taskEventsAfterBatch.push(event);
      return;
    }
    this.refreshSnapshotRecord(entry);
    this.publishTaskEventPayload(event);
  }

  private publishTaskEvents(events: TaskEvent[]): void {
    if (events.length === 0) return;
    if (this.batchDepth > 0) {
      this.taskEventsAfterBatch.push(...events);
      return;
    }
    this.publishTaskEventsInChunks(events);
  }

  private publishTaskEventsInChunks(events: TaskEvent[]): void {
    if (events.length === 0) return;
    if (events.length <= TASK_BULK_EVENT_CHUNK_SIZE) {
      for (const event of events) this.publishTaskEventPayload(event);
      return;
    }

    let index = 0;
    const publishNextChunk = (): void => {
      const end = Math.min(index + TASK_BULK_EVENT_CHUNK_SIZE, events.length);
      for (; index < end; index += 1) {
        this.publishTaskEventPayload(events[index]!);
      }
      if (index < events.length) {
        setTimeout(publishNextChunk, 0);
      }
    };

    setTimeout(publishNextChunk, 0);
  }

  private publishTaskEventPayload(event: TaskEvent): void {
    for (const listener of this.eventListeners) listener(event);
  }

  private refreshSnapshotRecord(entry: TaskEntry): void {
    if (this.snapshotDirty) return;
    const index = this.snapshotRecordIndexes.get(entry.record.id);
    if (index === undefined) return;
    const current = this.snapshot.records[index];
    this.snapshot.records[index] = {
      ...entry.record,
      ...(current?.queueIndex !== undefined
        ? { queueIndex: current.queueIndex }
        : {}),
      ...(current?.queueSize !== undefined
        ? { queueSize: current.queueSize }
        : {}),
    };
  }

  private publishSnapshot(): void {
    this.snapshotDirty = true;
    if (this.batchDepth > 0) {
      this.publishSnapshotAfterBatch = true;
      return;
    }
    this.scheduleSnapshotFlush();
  }

  private materializeSnapshotIfDirty(): void {
    if (!this.snapshotDirty) return;
    this.snapshot = this.buildSnapshot();
    this.snapshotDirty = false;
  }

  /**
   * Rebuild (if dirty) and notify snapshot listeners once. Cancels any pending
   * coalesced flush so a burst of transitions produces a single rebuild and a
   * single fan-out instead of one per transition.
   */
  private flushSnapshot(): void {
    this.snapshotFlushScheduled = false;
    if (
      this.snapshotRafHandle !== null &&
      typeof cancelAnimationFrame === "function"
    ) {
      cancelAnimationFrame(this.snapshotRafHandle);
    }
    this.snapshotRafHandle = null;
    if (this.snapshotTimeoutHandle !== null) {
      clearTimeout(this.snapshotTimeoutHandle);
      this.snapshotTimeoutHandle = null;
    }
    this.lastSnapshotFlushAt = performance.now();
    this.materializeSnapshotIfDirty();
    for (const listener of this.snapshotListeners) listener();
  }

  private scheduleSnapshotFlush(): void {
    if (this.snapshotFlushScheduled) return;
    this.snapshotFlushScheduled = true;
    const now = performance.now();
    const throttleMs =
      this.lastSnapshotFlushAt > now
        ? 0
        : this.lastSnapshotFlushAt + SNAPSHOT_FLUSH_MIN_INTERVAL_MS - now;
    if (throttleMs > 0) {
      this.snapshotTimeoutHandle = setTimeout(
        () => this.runScheduledSnapshotFlush(),
        throttleMs,
      );
      return;
    }
    // Hidden WebViews can stop animation frames while native notifications
    // still need current task state.
    if (typeof requestAnimationFrame === "function") {
      this.snapshotTimeoutHandle = setTimeout(
        () => this.runScheduledSnapshotFlush(),
        SNAPSHOT_FLUSH_FALLBACK_MS,
      );
      this.snapshotRafHandle = requestAnimationFrame(() => {
        this.snapshotRafHandle = null;
        this.runScheduledSnapshotFlush();
      });
      return;
    }
    queueMicrotask(() => this.runScheduledSnapshotFlush());
  }

  private runScheduledSnapshotFlush(): void {
    if (!this.snapshotFlushScheduled) return;
    this.flushSnapshot();
  }

  private requestDrain(): void {
    if (this.batchDepth > 0) {
      this.drainAfterBatch = true;
      return;
    }
    this.drain();
  }

  private buildSnapshot(): TaskSnapshot {
    const counts: Record<TaskStatus, number> = {
      cancelled: 0,
      failed: 0,
      queued: 0,
      running: 0,
      succeeded: 0,
    };
    const sourceIdsInActiveEntries = new Set<string>();
    const materializedEntries: TaskEntry[] = [];
    const materializedTaskIds = new Set<string>();
    const queuePositions = new Map<
      string,
      Pick<TaskRecord, "queueIndex" | "queueSize">
    >();
    const addMaterializedEntry = (
      entry: TaskEntry | undefined,
      queuePosition?: Pick<TaskRecord, "queueIndex" | "queueSize">,
    ): boolean => {
      if (!entry) return false;
      if (queuePosition) {
        queuePositions.set(entry.record.id, queuePosition);
      }
      if (materializedTaskIds.has(entry.record.id)) return false;
      materializedTaskIds.add(entry.record.id);
      materializedEntries.push(entry);
      return true;
    };
    const terminalCandidates: TaskEntry[] = [];
    const addTerminalCandidate = (entry: TaskEntry): void => {
      terminalCandidates.push(entry);
    };

    for (const entry of this.entries.values()) {
      counts[entry.record.status] += 1;
      const sourceId = entry.record.source?.id;
      if (
        sourceId &&
        (entry.record.status === "queued" || entry.record.status === "running")
      ) {
        sourceIdsInActiveEntries.add(sourceId);
      }

      if (entry.record.status === "running") {
        addMaterializedEntry(entry);
      } else if (
        entry.record.status !== "queued" &&
        !materializedTaskIds.has(entry.record.id)
      ) {
        addTerminalCandidate(entry);
      }
    }

    for (
      let queueIndex = 0;
      queueIndex < this.mainQueue.length;
      queueIndex += 1
    ) {
      const id = this.mainQueue[queueIndex]!;
      const entry = this.entries.get(id);
      if (entry?.record.status === "queued") {
        addMaterializedEntry(entry, {
          queueIndex,
          queueSize: this.mainQueue.length,
        });
      }
    }
    const sourceQueueOrderSet = new Set(this.sourceQueueOrder);
    const materializeSourceQueue = (sourceId: string): void => {
      const queue = this.sourceQueues.get(sourceId);
      if (!queue) return;
      for (
        let queueIndex = 0;
        queueIndex < queue.length;
        queueIndex += 1
      ) {
        const id = queue[queueIndex]!;
        const entry = this.entries.get(id);
        if (entry?.record.status === "queued" || entry?.record.status === "running") {
          addMaterializedEntry(entry, {
            queueIndex,
            queueSize: queue.length,
          });
        }
      }
    };
    for (const sourceId of this.sourceQueueOrder) {
      materializeSourceQueue(sourceId);
    }
    const unorderedSourceIds = [...this.sourceQueues.keys()]
      .filter((sourceId) => !sourceQueueOrderSet.has(sourceId))
      .sort();
    for (const sourceId of unorderedSourceIds) {
      materializeSourceQueue(sourceId);
    }
    // Newest terminal entries first. The sort is stable (V8), so entries with
    // equal createdAt keep insertion order, matching the previous O(n^2)
    // insertion-sort while avoiding per-entry findIndex+splice.
    terminalCandidates.sort((a, b) => b.record.createdAt - a.record.createdAt);
    for (const entry of terminalCandidates) {
      addMaterializedEntry(entry);
    }

    const records = materializedEntries.map((entry) => ({
      ...entry.record,
      ...queuePositions.get(entry.record.id),
    }));
    this.snapshotRecordIndexes = new Map(
      records.map((record, index) => [record.id, index]),
    );
    const sourceQueueOrder: string[] = [];
    const sourceQueueOrderWindowIds = new Set<string>();
    const addSourceQueueId = (sourceId: string): void => {
      if (
        sourceQueueOrderWindowIds.has(sourceId) ||
        !sourceIdsInActiveEntries.has(sourceId)
      ) {
        return;
      }
      sourceQueueOrderWindowIds.add(sourceId);
      sourceQueueOrder.push(sourceId);
    };
    for (const sourceId of this.sourceQueueOrder) {
      addSourceQueueId(sourceId);
    }
    const unorderedActiveSourceIds = [...sourceIdsInActiveEntries]
      .filter((sourceId) => !sourceQueueOrderSet.has(sourceId))
      .sort();
    for (const sourceId of unorderedActiveSourceIds) {
      addSourceQueueId(sourceId);
    }
    const total = this.entries.size;
    const sourceQueuesTotal = sourceIdsInActiveEntries.size;
    const snapshot = {
      pausedSourceIds: [...new Set([...this.pausedSourceIds, ...Object.keys(this.downloadFailureStops.sourceErrors)])].sort(),
      pausedTaskGroups: this.snapshotPausedTaskGroups(),
      records,
      recordLimit: records.length,
      recordsTruncated: false,
      sourceQueueLimit: sourceQueueOrder.length,
      sourceQueueOrder,
      sourceQueuesTotal,
      sourceQueuesTruncated: false,
      sourceQueuesPaused: this.sourceQueuesPaused,
      sourceAccessBlocks: this.sourceAccess.snapshot(),
      ...(this.downloadFailureStops.globalError || Object.keys(this.downloadFailureStops.sourceErrors).length
        ? { downloadFailureStops: this.getDownloadFailureStops() } : {}),
      total,
      running: counts.running,
      queued: counts.queued,
      failed: counts.failed,
      succeeded: counts.succeeded,
      cancelled: counts.cancelled,
    };
    recordPerformanceObservation("scheduler.snapshot", {
      materializedRecords: records.length,
      queued: snapshot.queued,
      recordLimit: snapshot.recordLimit,
      recordsTruncated: snapshot.recordsTruncated,
      running: snapshot.running,
      sourceQueueLimit: snapshot.sourceQueueLimit,
      sourceQueuesTotal: snapshot.sourceQueuesTotal,
      sourceQueuesTruncated: snapshot.sourceQueuesTruncated,
      total,
    });
    return snapshot;
  }

  private finishQueuedAsCancelled(entry: TaskEntry): void {
    this.clearTaskRetry(entry);
    this.setStatus(entry, "cancelled", {
      canCancel: false,
      canRetry: !entry.spec.vpnWorker,
      finishedAt: Date.now(),
    });
    this.debug("queued task cancelled", entry);
    if (
      entry.dedupeKey &&
      this.activeDedupeByKey.get(entry.dedupeKey) === entry.record.id
    ) {
      this.activeDedupeByKey.delete(entry.dedupeKey);
    }
    entry.reject(new TaskUserCancelledError());
  }

  private cancelQueuedEntries(
    entries: TaskEntry[],
    discardCancelled: boolean,
  ): number {
    const queuedEntries = entries.filter(
      (entry) => entry.record.status === "queued",
    );
    if (queuedEntries.length === 0) return 0;

    this.removeQueuedIds(
      new Set(queuedEntries.map((entry) => entry.record.id)),
    );

    const events: TaskEvent[] = [];
    const discardedEntries: TaskEntry[] = [];
    const finishedAt = Date.now();
    let cancelled = 0;
    for (const entry of queuedEntries) {
      if (entry.record.status !== "queued") continue;
      this.clearTaskRetry(entry);
      const previousStatus = entry.record.status;
      entry.record = {
        ...entry.record,
        status: "cancelled",
        canCancel: false,
        canRetry: !entry.spec.vpnWorker,
        finishedAt,
      };
      this.entries.set(entry.record.id, entry);
      this.debug("queued task cancelled", entry);
      if (
        entry.dedupeKey &&
        this.activeDedupeByKey.get(entry.dedupeKey) === entry.record.id
      ) {
        this.activeDedupeByKey.delete(entry.dedupeKey);
      }
      entry.reject(new TaskUserCancelledError());
      if (discardCancelled) {
        discardedEntries.push(entry);
      } else {
        this.scheduleTerminalCleanup(entry);
      }
      events.push({ task: { ...entry.record }, previousStatus });
      cancelled += 1;
    }
    if (discardedEntries.length > 0) {
      this.deleteEntries(discardedEntries);
    }
    this.publishSnapshot();
    this.publishTaskEvents(events);
    this.requestDrain();
    return cancelled;
  }

  private removeFromSourceQueue(entry: TaskEntry): void {
    const sourceId = entry.record.source?.id;
    if (!sourceId) return;
    const queue = this.sourceQueues.get(sourceId);
    if (queue) this.removeQueuedId(queue, entry.record.id);
  }

  private removeQueuedIds(ids: ReadonlySet<string>): void {
    if (ids.size === 0) return;
    this.removeQueuedIdsFromQueue(this.mainQueue, ids);
    for (const queue of this.sourceQueues.values()) {
      this.removeQueuedIdsFromQueue(queue, ids);
    }
  }

  private removeQueuedIdsFromQueue(
    queue: string[],
    ids: ReadonlySet<string>,
  ): void {
    let writeIndex = 0;
    for (let readIndex = 0; readIndex < queue.length; readIndex += 1) {
      const id = queue[readIndex]!;
      if (ids.has(id)) continue;
      queue[writeIndex] = id;
      writeIndex += 1;
    }
    queue.length = writeIndex;
  }

  private removeQueuedId(queue: string[], id: string): void {
    const index = queue.indexOf(id);
    if (index >= 0) queue.splice(index, 1);
  }

  private queueForEntry(entry: TaskEntry): string[] | null {
    if (entry.record.lane === "main") return this.mainQueue;
    const sourceId = entry.record.source?.id;
    if (!sourceId) return null;
    return this.sourceQueues.get(sourceId) ?? null;
  }

  private ensureSourceQueueOrder(sourceId: string): void {
    if (!this.sourceQueueOrder.includes(sourceId)) {
      this.sourceQueueOrder.push(sourceId);
    }
  }

  private pruneSourceQueueOrder(sourceId: string | undefined): void {
    if (!sourceId) return;
    for (const entry of this.entries.values()) {
      if (entry.record.source?.id === sourceId) return;
    }
    const index = this.sourceQueueOrder.indexOf(sourceId);
    if (index >= 0) this.sourceQueueOrder.splice(index, 1);
  }

  private orderedSourceQueueIds(): string[] {
    const activeSourceIds = new Set<string>();
    for (const entry of this.entries.values()) {
      const sourceId = entry.record.source?.id;
      if (
        sourceId &&
        (entry.record.status === "queued" || entry.record.status === "running")
      ) {
        activeSourceIds.add(sourceId);
        this.ensureSourceQueueOrder(sourceId);
      }
    }
    return this.sourceQueueOrder.filter((sourceId) =>
      activeSourceIds.has(sourceId),
    );
  }

  private moveTargetIndex(
    currentIndex: number,
    queueLength: number,
    target: TaskMoveTarget,
  ): number {
    switch (target) {
      case "top":
        return 0;
      case "up":
        return Math.max(0, currentIndex - 1);
      case "down":
        return Math.min(queueLength - 1, currentIndex + 1);
      case "bottom":
        return queueLength - 1;
    }
  }

  private sortQueue(queue: string[], mode: TaskQueueSortMode): boolean {
    const before = queue.join("\u0000");
    queue.sort((leftId, rightId) => {
      const left = this.entries.get(leftId);
      const right = this.entries.get(rightId);
      if (!left || !right) return 0;
      return this.compareQueuedTaskOrder(left, right, mode);
    });
    return queue.join("\u0000") !== before;
  }

  private compareQueuedTaskOrder(
    left: TaskEntry,
    right: TaskEntry,
    mode: TaskQueueSortMode,
  ): number {
    switch (mode) {
      case "oldest":
        return left.record.createdAt - right.record.createdAt;
      case "newest":
        return right.record.createdAt - left.record.createdAt;
      case "priority": {
        const priority =
          priorityRank(left.record.priority) -
          priorityRank(right.record.priority);
        return priority !== 0
          ? priority
          : left.record.createdAt - right.record.createdAt;
      }
      case "title": {
        const title = left.record.title.localeCompare(
          right.record.title,
          undefined,
          { sensitivity: "base" },
        );
        return title !== 0
          ? title
          : left.record.createdAt - right.record.createdAt;
      }
    }
  }

  private compareSourceQueueOrder(
    leftSourceId: string,
    rightSourceId: string,
    mode: SourceQueueSortMode,
  ): number {
    const left = this.sourceQueueStats(leftSourceId);
    const right = this.sourceQueueStats(rightSourceId);
    switch (mode) {
      case "sourceName": {
        const name = left.name.localeCompare(right.name, undefined, {
          sensitivity: "base",
        });
        return name !== 0 ? name : leftSourceId.localeCompare(rightSourceId);
      }
      case "oldestTask":
        return left.oldestCreatedAt - right.oldestCreatedAt;
      case "newestTask":
        return right.newestCreatedAt - left.newestCreatedAt;
      case "queuedCount": {
        const count = right.activeCount - left.activeCount;
        return count !== 0 ? count : left.name.localeCompare(right.name);
      }
    }
  }

  private sourceQueueStats(sourceId: string): {
    activeCount: number;
    name: string;
    newestCreatedAt: number;
    oldestCreatedAt: number;
  } {
    let activeCount = 0;
    let name = sourceId;
    let newestCreatedAt = 0;
    let oldestCreatedAt = Number.POSITIVE_INFINITY;

    for (const entry of this.entries.values()) {
      if (entry.record.source?.id !== sourceId) continue;
      name = entry.record.source.name || sourceId;
      if (
        entry.record.status !== "queued" &&
        entry.record.status !== "running"
      ) {
        continue;
      }
      activeCount += 1;
      newestCreatedAt = Math.max(newestCreatedAt, entry.record.createdAt);
      oldestCreatedAt = Math.min(oldestCreatedAt, entry.record.createdAt);
    }

    return {
      activeCount,
      name,
      newestCreatedAt,
      oldestCreatedAt:
        oldestCreatedAt === Number.POSITIVE_INFINITY ? 0 : oldestCreatedAt,
    };
  }

  private trimHistory(): void {
    const overflowIds = this.history.overflowTaskIds(
      [...this.entries.values()].map(({ record }) => ({
        id: record.id,
        status: record.status,
        createdAt: record.createdAt,
      })),
      this.entries.size,
    );
    for (const id of overflowIds) {
      const entry = this.entries.get(id);
      if (entry) this.deleteEntry(entry);
    }
    if (overflowIds.length > 0) this.publishSnapshot();
  }

  private deleteEntry(entry: TaskEntry): void {
    const sourceId = this.deleteEntryRecord(entry);
    this.pruneSourceQueueOrder(sourceId);
  }

  private deleteEntries(entries: Iterable<TaskEntry>): void {
    const sourceIds = new Set<string>();
    for (const entry of entries) {
      const sourceId = this.deleteEntryRecord(entry);
      if (sourceId) sourceIds.add(sourceId);
    }
    for (const sourceId of sourceIds) {
      this.pruneSourceQueueOrder(sourceId);
    }
  }

  private deleteEntryRecord(entry: TaskEntry): string | undefined {
    this.clearTaskRetry(entry);
    this.history.forget(entry.record.id, entry.dedupeKey);
    const sourceId = entry.record.source?.id;
    this.entries.delete(entry.record.id);
    return sourceId;
  }
}

export const taskScheduler = new TaskScheduler();
