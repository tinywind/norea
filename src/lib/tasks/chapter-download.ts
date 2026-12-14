import { translate } from "../../i18n";
import { useAppearanceStore } from "../../store/appearance";
import { getDownloadRecoveryPolicy, type DownloadRecoveryPolicy } from "../../store/download-recovery";
import { downloadRecovery, downloadRecoveryKey, isDownloadRecoveryNextProfile } from "./download-recovery";
import { getChapterById, listExistingChapterIds, markChapterMediaRepairPending, type ChapterRow } from "../../db/queries/chapter";
import { getNovelById } from "../../db/queries/novel";
import { refreshStoredNovelChapterDownloads } from "../../db/work-metadata";
import {
  adoptOrdinaryChapterDownloadJobs,
  enqueueChapterDownloadQueueJobs,
  leaseChapterDownloadQueueJobs,
  listOrdinaryChapterDownloadJobs,
  listVpnOwnedChapterDownloads,
  removeChapterDownloadQueueJobs,
  type StoredQueuedChapterDownload,
} from "../../db/queries/chapter-download-queue";
import { ContentServerError, ContentServerTransportError } from "../content-sync/client";
import { createServerChapterMediaFetcher } from "../content-sync/media-repair";
import { recordChapterSourceDownload } from "../content-sync/deletion-exclusions";
import { tryDownloadServerChapter } from "../content-sync/novel-source";
import {
  isFetchableCompositionSource,
  resolveFetchableCompositionSource,
} from "../chapter-composition";
import { withChapterDownloadWrite } from "../chapter-download-writes";
import {
  ChapterStorageError,
  DownloadQueueOwnershipConflictError,
  isChapterStorageError,
  isDownloadQueueOwnershipConflictError,
  retryTransientDatabaseOperation,
  withChapterStorageOperation,
} from "../chapter-storage-error";
import { isHttpNotFoundError } from "../http/status-error";
import { clearScheduledChapterDownloadRetries } from "../../db/queries/chapter-download-failure";
import { beginChapterDownloadQueueWrite, notifyChapterDownloadsSettled } from "./chapter-download-activity";
import {
  forgetChapterDownloadFailures,
  getChapterDownloadFailureSnapshot,
  recordFailedChapterDownloadAttempt,
  refreshChapterDownloadFailures,
} from "./chapter-download-failures";
import {
  isServerChapterMissingFailure,
  isServerChapterMissingWithoutSourceFailure,
} from "./download-failure";
import type { ChapterDownloadPhase, TaskRunContext } from "./task-types";
import type { VpnDownloadWorkerRef } from "./vpn-download-types";
import { vpnDownloadExecutor } from "./vpn-worker-context";
import { validatePluginVpnDownloadWorker } from "../plugin-vpn/download-workers";
import { androidEnsureVpnDownloadWorker } from "../android-scraper";
import { resetSourceSiteData } from "../site-browser/session";
import { useBrowseStore } from "../../store/browse";
import {
  CHAPTER_BINARY_RESOURCE_MEDIA_TYPES,
  chapterContentToHtml,
  isBinaryChapterContentType,
  isHtmlLikeChapterContentType,
  normalizeChapterContentType,
  sanitizeReaderHtml,
  storedChapterContentType,
  type ChapterContentType,
} from "../chapter-content";
import {
  cacheHtmlChapterMedia,
  clearChapterMedia,
  hasRemoteChapterMedia,
  localChapterMediaSources,
  protectRemoteChapterMediaForPartialHtml,
  restoreProtectedRemoteChapterMediaSources,
  storeEmbeddedChapterMedia,
  type ChapterMediaElementPatch,
} from "../chapter-media";
import {
  readStoredChapterContentMirror,
  readStoredChapterPartialContentMirror,
  saveStoredChapterContent,
  saveStoredChapterPartialContent,
} from "../chapter-content/storage";
import { convertEpubToHtml, mergeEpubHtmlSections } from "../epub-html";
import { getPluginBaseUrl } from "../plugins/base-url";
import { syncNovelFromSource } from "../plugins/sync-novel";
import {
  captureChapterPage,
  validateChapterAcquisitionPlan,
} from "../plugins/chapter-acquisition";
import { pluginManager } from "../plugins/manager";
import { ChapterMediaIncompleteError, isChapterMediaIncompleteError } from "../chapter-media/errors";
import { isTaskUserCancelledError } from "./task-errors";
import type {
  ChapterBinaryResource,
  ChapterContentResource,
  ChapterResource,
  Plugin,
  TextChapterContentType,
} from "../plugins/types";
import { LOCAL_PLUGIN_ID } from "../plugins/types";
import { isAbortError } from "../abort";
import { bytesToBase64 } from "../base64";
import { isTauriRuntime } from "../tauri-runtime";
import {
  TASK_PAUSE_ABORT_MESSAGE,
  taskScheduler,
  type TaskEvent,
  type TaskHandle,
  type TaskPriority,
  type TaskProgress,
  type TaskRecord,
} from "./scheduler";
import {
  runBoundedTaskBatch,
  TASK_BATCH_MATERIALIZATION_WINDOW,
} from "./batch-window";
import {
  getBlockedChapterStorageSources,
  runExclusiveChapterStorageOperation,
  waitForAllChapterStorageOperations,
  waitForChapterStorageOperation,
} from "./chapter-storage-operation";
import {
  cancelInterceptedChapterDownloadBatch,
  getInterceptedDownloadRecoveryState,
  interceptChapterDownload,
  interceptChapterDownloadBatch,
  isInterceptedChapterDownloadQueued,
  setDownloadRecoveryReconciler,
} from "./chapter-download-batch-interceptor";

const HTTP_URL_PATTERN = /^https?:\/\//i;

export interface ChapterDownloadJob {
  id: number;
  vpnBatchId?: string;
  vpnWorkPaused?: boolean;
  vpnPlanId?: string;
  vpnRangeId?: string;
  batchId?: string;
  batchTitle?: string;
  pluginId: string;
  pluginName?: string;
  chapterPath: string;
  chapterName?: string;
  chapterNumber?: string;
  contentType?: ChapterContentType;
  novelId?: number;
  novelName?: string;
  novelPath?: string;
  priority?: TaskPriority;
  /** Optional start time retained in stored queue records; it never clears a failure hold. */
  retryAt?: number;
  /** Submitted by a download goal; waits while automatic downloads are paused. */
  goal?: true;
  /** Retained queue hint; every ordinary download checks the server before source access. */
  serverLane?: true;
  /** The user accepted the source for a content-server work's chapter that the server lacks. */
  sourceFallback?: true;
  /** Marks a persisted failure row that originated from chapter media repair. */
  repairMedia?: true;
  title: string;
}

export interface ChapterMediaRepairJob {
  id: number;
  novelId?: number;
  novelName?: string;
  pluginId: string;
  pluginName?: string;
  priority?: TaskPriority;
  title: string;
}

export interface ChapterMediaRepairEvent {
  chapterId: number;
  novelId?: number;
  pluginId: string;
  status: ChapterDownloadStatus;
  task: TaskRecord;
}

export type ChapterDownloadStatus =
  | { kind: "queued"; phase?: ChapterDownloadPhase; retryAt?: number }
  | { kind: "running"; phase?: ChapterDownloadPhase }
  | { kind: "done" }
  | { kind: "cancelled" }
  | { kind: "failed"; error: string };

export interface ChapterDownloadEvent {
  job: ChapterDownloadJob;
  status: ChapterDownloadStatus;
  task: TaskRecord;
}

export interface ChapterPartialContentEvent {
  chapterId: number;
  html: string;
}

export interface ChapterMediaPatchEvent {
  chapterId: number;
  patches: ChapterMediaElementPatch[];
}

export interface ChapterDownloadBatchResult {
  cancelled: number;
  failed: number;
  succeeded: number;
  total: number;
}

export interface ChapterDownloadBatchJob {
  jobs: Iterable<ChapterDownloadJob>;
  materializeAllTasks?: boolean;
  persist?: boolean;
  removeBackendQueuedJobsOnCancel?: boolean;
  title: string;
  total?: number;
  windowSize?: number;
}

export interface ChapterDownloadBatchHandle extends TaskHandle<ChapterDownloadBatchResult> {
  materialized: Promise<void>;
}

export interface ChapterDownloadBatchProgress extends ChapterDownloadBatchResult {
  current: number;
}

export interface ChapterDownloadBatchProgressEvent {
  batchId: string;
  active: boolean;
  progress: ChapterDownloadBatchProgress;
}

interface ChapterDownloadBatchState extends ChapterDownloadBatchResult {
  cancelRequested: boolean;
  cancelledChapterIds: Set<number>;
  cancelledUnmaterialized: number;
  materializedChapterIds: Set<number>;
  queuedChapterIds: Set<number>;
  settledChapterIds: Set<number>;
}

interface BackendChapterDownloadLease {
  leased: number;
  pendingJobs: ChapterDownloadJob[];
}

type ChapterDownloadBatchSettlement = "cancelled" | "failed" | "succeeded";

const chapterDownloadBatchStates = new Map<
  string,
  ChapterDownloadBatchState
>();
const chapterDownloadBatchProgressListeners = new Set<
  (event: ChapterDownloadBatchProgressEvent) => void
>();
const chapterDownloadBatchSettledListeners = new Set<
  (batchId: string) => void
>();
const chapterPartialContentListeners = new Set<
  (event: ChapterPartialContentEvent) => void
>();
const chapterMediaPatchListeners = new Set<
  (event: ChapterMediaPatchEvent) => void
>();
export const MAX_CHAPTER_DOWNLOAD_BATCH_WINDOW =
  TASK_BATCH_MATERIALIZATION_WINDOW;
const CHAPTER_DOWNLOAD_PROGRESS_PUBLISH_INTERVAL_MS = 250;
const CHAPTER_DOWNLOAD_QUEUE_REMOVE_CHUNK_SIZE = 500;

let chapterDownloadQueueExecutorStarted = false;
let ordinaryChapterDownloadQueueFullyRestored = false;
let chapterDownloadQueueRestoration = Promise.resolve();
let chapterDownloadLifecycleSuspending = false;
let chapterDownloadLifecycleListenersInstalled = false;
let backendChapterDownloadQueueMutation: Promise<void> = Promise.resolve();
const pendingBackendChapterDownloadJobsById = new Map<number, ChapterDownloadJob>();
interface BackendChapterDownloadRegistration {
  ownerId: string;
  sourceId: string;
  write: Promise<void>;
}
const backendChapterDownloadRegistrations = new Map<number, BackendChapterDownloadRegistration>();
const ownershipConflictedBackendWrites = new WeakMap<Promise<void>, Set<number>>();
const backendChapterDownloadRestorations = new Set<Set<number>>();
const ordinaryChapterDownloadHandles = new Map<number, TaskHandle<void>>();
const chapterDownloadHandoverCohorts = new Set<Set<number>>();

export interface ChapterDownloadVpnHandover {
  jobs: readonly StoredQueuedChapterDownload[];
  pending: readonly { job: StoredQueuedChapterDownload; settled: Promise<void> }[];
  commitReady: (batchId: string) => Promise<readonly ChapterDownloadJob[]>;
  release: () => void;
}

export async function beginChapterDownloadVpnHandover(): Promise<ChapterDownloadVpnHandover> {
  const releaseDispatch = taskScheduler.holdOrdinaryChapterDownloads();
  const cohort = new Set(ordinaryChapterDownloadHandles.keys());
  chapterDownloadHandoverCohorts.add(cohort);
  let released = false;
  let commits: Promise<unknown> = Promise.resolve();
  const release = () => {
    if (released) return;
    released = true;
    const finish = () => { chapterDownloadHandoverCohorts.delete(cohort); releaseDispatch(); };
    void commits.then(finish, finish);
  };
  try {
    await waitForChapterDownloadQueueMutations();
    const jobs = await listOrdinaryChapterDownloadJobs();
    const remaining = new Set(jobs.map(row => row.job.id));
    for (const id of remaining) cohort.add(id);
    const registrations = new Map([...remaining].map(id => [id, backendChapterDownloadRegistrations.get(id)]));
    const ready = new Set<number>();
    const blocks = taskScheduler.getSnapshot().sourceAccessBlocks ?? [];
    const pending = jobs.flatMap(row => {
      const handle = ordinaryChapterDownloadHandles.get(row.job.id);
      const task = taskScheduler.getTaskByDedupeKey(chapterDownloadDedupeKey(row.job.id));
      const verifying = task && blocks.some(block => block.originTaskId === task.id || block.verificationTaskId === task.id);
      if (!handle || (task?.status !== "running" && !verifying)) { ready.add(row.job.id); return []; }
      const settled = handle.promise.catch(() => undefined)
        .then(() => taskScheduler.waitForSourceTaskSettlement(handle.id))
        .then(() => waitForChapterDownloadQueueMutations())
        .then(() => { ready.add(row.job.id); });
      return [{ job: row, settled }];
    });
    return {
      jobs, pending, release,
      commitReady(batchId) {
        const operation = commits.catch(() => undefined).then(async () => {
          if (released) return [];
          await waitForChapterDownloadQueueMutations();
          const current = new Map((await listOrdinaryChapterDownloadJobs()).map(row => [row.job.id, row]));
          const expected = jobs.filter(row => remaining.has(row.job.id) && ready.has(row.job.id));
          const claim: StoredQueuedChapterDownload[] = [];
          for (const row of expected) {
            const latest = current.get(row.job.id);
            if (!latest) { remaining.delete(row.job.id); continue; }
            if (row.jobJson !== latest.jobJson || row.updatedAtMs !== latest.updatedAtMs) {
              throw new Error(`Queued chapter ${row.job.id} changed owners before VPN handover.`);
            }
            claim.push(latest);
          }
          const adopted = claim.length ? await adoptOrdinaryChapterDownloadJobs(batchId, claim) : [];
          taskScheduler.batch(() => {
            for (const job of adopted) {
              remaining.delete(job.id);
              if (backendChapterDownloadRegistrations.get(job.id) === registrations.get(job.id)) {
                backendChapterDownloadRegistrations.delete(job.id);
                pendingBackendChapterDownloadJobsById.delete(job.id);
              }
              for (const [id, state] of chapterDownloadBatchStates) {
                if (!state.queuedChapterIds.delete(job.id)) continue;
                state.cancelledChapterIds.add(job.id);
                settleChapterDownloadBatchJob(id, job.id, "cancelled");
              }
              const task = taskScheduler.getTaskByDedupeKey(chapterDownloadDedupeKey(job.id));
              if (task?.status === "queued" && !task.vpnWorker) taskScheduler.cancel(task.id);
            }
          });
          return adopted;
        });
        commits = operation;
        return operation;
      },
    };
  } catch (error) {
    release();
    throw error;
  }
}

interface ChapterDownloadProgressReporter {
  (progress: TaskProgress, options?: { force?: boolean }): void;
  flush: () => void;
}

function createChapterDownloadProgressReporter(
  setProgress: (progress: TaskProgress) => void,
): ChapterDownloadProgressReporter {
  let lastPublishedAt = 0;
  let pending: TaskProgress | null = null;
  const report = ((progress: TaskProgress, options?: { force?: boolean }) => {
    const terminal =
      progress.total !== undefined && progress.current >= progress.total;
    const now = Date.now();
    if (
      !options?.force &&
      !terminal &&
      now - lastPublishedAt < CHAPTER_DOWNLOAD_PROGRESS_PUBLISH_INTERVAL_MS
    ) {
      pending = progress;
      return;
    }
    pending = null;
    lastPublishedAt = now;
    setProgress(progress);
  }) as ChapterDownloadProgressReporter;
  report.flush = () => {
    if (!pending) return;
    const next = pending;
    pending = null;
    lastPublishedAt = Date.now();
    setProgress(next);
  };
  return report;
}

const chapterMediaRepairLatestTask = new Map<number, { id: string; settled: boolean }>();

function settledChapterTaskIds(chapterId: number): string[] {
  const ids: string[] = [];
  for (const key of [
    chapterDownloadDedupeKey(chapterId),
    chapterMediaRepairDedupeKey(chapterId),
  ]) {
    const task = taskScheduler.getTaskByDedupeKey?.(key);
    if (task && (task.status === "failed" || task.status === "cancelled")) {
      ids.push(task.id);
    }
  }
  return ids;
}

function forgetSettledChapterTaskIds(ids: readonly string[], keepTaskId: string): void {
  for (const id of ids) {
    if (id !== keepTaskId) {
      taskScheduler.forgetSettledTask(id);
    }
  }
}

function shouldEmitLiveChapterDownloadUpdates(job: ChapterDownloadJob): boolean {
  return job.priority === "interactive";
}

function chapterDownloadDedupeKey(chapterId: number): string {
  return `chapter.download:${chapterId}`;
}

function chapterMediaRepairDedupeKey(chapterId: number): string {
  return `chapter.repairMedia:${chapterId}`;
}

function chapterDownloadCooldownKey(sourceKey: string): string {
  return `chapter.download:${sourceKey}`;
}

function chapterDownloadCooldownMs(): number {
  return useBrowseStore.getState().chapterDownloadCooldownSeconds * 1_000;
}

function absolutePluginUrl(plugin: Plugin, path: string): string | null {
  const candidates: string[] = [];
  if (plugin.resolveUrl) {
    try {
      candidates.push(plugin.resolveUrl(path, false));
    } catch {
      // Fall back to the opaque path and source base URL below.
    }
  }
  candidates.push(path);

  for (const candidate of candidates) {
    try {
      return new URL(candidate).href;
    } catch {
      try {
        return new URL(candidate, getPluginBaseUrl(plugin)).href;
      } catch {
        continue;
      }
    }
  }
  return null;
}

function resourceBytes(bytes: unknown): Uint8Array {
  if (bytes instanceof Uint8Array) {
    return bytes;
  }
  if (bytes instanceof ArrayBuffer) {
    return new Uint8Array(bytes);
  }
  throw new Error("Chapter resource bytes must be an ArrayBuffer or Uint8Array.");
}

function validateChapterResource(
  resource: unknown,
  contentType: "pdf" | "epub",
): Uint8Array {
  if (!resource || typeof resource !== "object") {
    throw new Error("Chapter resource must be a binary resource.");
  }
  const candidate = resource as Partial<ChapterBinaryResource>;
  if (candidate.type !== "binary") {
    throw new Error("Chapter resource must be a binary resource.");
  }
  if (candidate.contentType !== contentType) {
    throw new Error(
      `Chapter resource contentType "${candidate.contentType}" does not match "${contentType}".`,
    );
  }
  const expectedMediaType = CHAPTER_BINARY_RESOURCE_MEDIA_TYPES[contentType];
  if (candidate.mediaType !== expectedMediaType) {
    throw new Error(
      `Chapter resource mediaType "${candidate.mediaType}" does not match "${expectedMediaType}".`,
    );
  }
  const bytes = resourceBytes(candidate.bytes);
  if (bytes.byteLength <= 0) {
    throw new Error("Chapter resource bytes are empty.");
  }
  if (
    candidate.byteLength !== undefined &&
    candidate.byteLength !== bytes.byteLength
  ) {
    throw new Error("Chapter resource byteLength does not match bytes.");
  }
  return bytes;
}

async function loadChapterResource(
  plugin: Plugin,
  chapterPath: string,
  contentType: ChapterContentType,
): Promise<ChapterResource> {
  if (!plugin.getChapterResource) {
    throw new Error(
      `Plugin must implement getChapterResource() for ${contentType} resource chapters.`,
    );
  }
  return plugin.getChapterResource(chapterPath, contentType);
}

function validateChapterContentResource(
  resource: unknown,
  contentType: TextChapterContentType,
): ChapterContentResource {
  if (!resource || typeof resource !== "object") {
    throw new Error("Chapter resource must be a text content resource.");
  }
  const candidate = resource as Partial<ChapterContentResource>;
  if (candidate.type !== "content") {
    throw new Error("Chapter resource must be a text content resource.");
  }
  const isNormalizedHtmlSource =
    contentType === "html" &&
    (candidate.contentType === "text" || candidate.contentType === "markdown");
  if (candidate.contentType !== contentType && !isNormalizedHtmlSource) {
    throw new Error(
      `Chapter resource contentType "${candidate.contentType}" does not match "${contentType}".`,
    );
  }
  if (typeof candidate.content !== "string" || candidate.content.trim() === "") {
    throw new Error("Chapter content resource is empty.");
  }
  if (candidate.baseUrl !== undefined) {
    try {
      const baseUrl = new URL(candidate.baseUrl);
      if (baseUrl.protocol !== "http:" && baseUrl.protocol !== "https:") {
        throw new Error();
      }
    } catch {
      throw new Error(
        "Chapter content resource baseUrl must be an absolute HTTP(S) URL.",
      );
    }
  }
  return candidate as ChapterContentResource;
}

function makeChapterDownloadBatchId(): string {
  return `chapter-download-batch-${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 9)}`;
}

function normalizeChapterDownloadBatchTotal(
  jobs: Iterable<ChapterDownloadJob>,
  total: number | undefined,
): number {
  if (total !== undefined) {
    if (!Number.isFinite(total) || total < 0) {
      throw new Error("Chapter download batch total must be a finite count.");
    }
    return Math.floor(total);
  }
  if (Array.isArray(jobs)) return jobs.length;
  throw new Error(
    "Chapter download batch total is required for non-array job iterables.",
  );
}

function normalizeChapterDownloadBatchWindowSize(
  windowSize: number | undefined,
): number {
  if (windowSize === undefined) return MAX_CHAPTER_DOWNLOAD_BATCH_WINDOW;
  if (windowSize === Number.POSITIVE_INFINITY) {
    return MAX_CHAPTER_DOWNLOAD_BATCH_WINDOW;
  }
  if (!Number.isFinite(windowSize)) return MAX_CHAPTER_DOWNLOAD_BATCH_WINDOW;
  return Math.min(
    MAX_CHAPTER_DOWNLOAD_BATCH_WINDOW,
    Math.max(1, Math.floor(windowSize)),
  );
}

function abortReason(signal: AbortSignal): Error {
  const reason = (signal as AbortSignal & { reason?: unknown }).reason;
  return reason instanceof Error
    ? reason
    : new DOMException("Task was cancelled.", "AbortError");
}

/**
 * Await `work` but reject as soon as `signal` aborts. Foreground (web-storage)
 * downloads hold the single shared `immediate` scraper executor that
 * interactive site-open and browse work also need. Without this, a paused
 * download blocked in a non-fetch preamble (backend queue persistence, plugin
 * reload) keeps that executor until the preamble settles on its own, leaving
 * interactive tasks stuck in the queue. Racing the abort lets the download
 * relinquish the executor immediately; the underlying preamble work keeps
 * running for later tasks.
 */
async function abortableStep<T>(
  signal: AbortSignal,
  work: Promise<T>,
): Promise<T> {
  if (signal.aborted) throw abortReason(signal);
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(abortReason(signal));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
    void work.catch(() => undefined);
  }
}

function missingLocalChapterError(job: ChapterDownloadJob): Error {
  return new Error(
    `chapter-download: local chapter ${job.id} was not found for "${job.title}" from plugin "${job.pluginId}" at path "${job.chapterPath}".`,
  );
}

function missingRepairChapterError(job: ChapterMediaRepairJob): Error {
  return new Error(
    `chapter-media-repair: local chapter ${job.id} was not found for "${job.title}" from plugin "${job.pluginId}".`,
  );
}

function readStringField(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function readPositiveIntegerField(
  record: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = record[key];
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    !Number.isInteger(value) ||
    value <= 0
  ) {
    return undefined;
  }
  return value;
}

function normalizeQueuedChapterDownloadJob(
  value: unknown,
): ChapterDownloadJob | null {
  if (value === null || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const id = readPositiveIntegerField(record, "id");
  const pluginId = readStringField(record, "pluginId");
  const chapterPath = readStringField(record, "chapterPath");
  const title =
    readStringField(record, "title") ??
    readStringField(record, "chapterName");
  if (!id || !pluginId || !chapterPath || !title) return null;

  return {
    id,
    pluginId,
    pluginName: readStringField(record, "pluginName"),
    chapterPath,
    chapterName: readStringField(record, "chapterName"),
    chapterNumber: readStringField(record, "chapterNumber"),
    contentType: normalizeChapterContentType(
      readStringField(record, "contentType"),
    ),
    novelId: readPositiveIntegerField(record, "novelId"),
    novelName: readStringField(record, "novelName"),
    novelPath: readStringField(record, "novelPath"),
    priority: "background",
    ...(readPositiveIntegerField(record, "retryAt") ? { retryAt: readPositiveIntegerField(record, "retryAt") } : {}),
    ...(record.goal === true ? { goal: true as const } : {}),
    ...(record.serverLane === true ? { serverLane: true as const } : {}),
    ...(record.sourceFallback === true ? { sourceFallback: true as const } : {}),
    title,
  };
}

async function enqueueBackendChapterDownloadJobs(
  jobs: ChapterDownloadJob[],
  recoveryPolicy = getDownloadRecoveryPolicy(),
): Promise<void> {
  if (jobs.length === 0) return;
  downloadRecovery.register(jobs, recoveryPolicy);
  await enqueueChapterDownloadQueueJobs(jobs);
}

async function removeBackendChapterDownloadJobs(
  chapterIds: number[],
): Promise<void> {
  if (chapterIds.length === 0) return;
  await removeChapterDownloadQueueJobs(chapterIds);
  notifyChapterDownloadsSettled();
}

async function leaseBackendChapterDownloadJobs(
  limit?: number,
  filters?: {
    excludedPluginIds?: readonly string[];
    excludedChapterIds?: readonly number[];
  },
): Promise<ChapterDownloadJob[]> {
  const jobs = await leaseChapterDownloadQueueJobs(limit, filters);
  const pendingJobs: ChapterDownloadJob[] = [];
  const jobsById = new Map<number, ChapterDownloadJob>();
  for (const item of jobs) {
    const job = normalizeQueuedChapterDownloadJob(item);
    if (job) jobsById.set(job.id, job);
  }
  pendingJobs.push(...jobsById.values());
  return pendingJobs;
}

function queueBackendChapterDownloadMutation(
  context: string,
  mutation: () => Promise<void>,
): Promise<void> {
  backendChapterDownloadQueueMutation = backendChapterDownloadQueueMutation
    .catch(() => undefined)
    .then(() => withChapterStorageOperation(context, mutation));
  void backendChapterDownloadQueueMutation.catch((error) => {
    if (!isAbortError(error) && !isDownloadQueueOwnershipConflictError(error)) {
      taskScheduler.reportDownloadFailure(error);
    }
    console.warn(`[chapter-download] failed to ${context}:`, error);
  });
  return backendChapterDownloadQueueMutation;
}

export async function waitForChapterDownloadQueueMutations(): Promise<void> {
  const mutation = backendChapterDownloadQueueMutation;
  try {
    await mutation;
  } finally {
    if (backendChapterDownloadQueueMutation === mutation) {
      backendChapterDownloadQueueMutation = mutation.catch(() => undefined);
    }
  }
}

function queueChapterDownloadJob(job: ChapterDownloadJob, ownerId: string): Promise<void> {
  if (job.batchId) {
    chapterDownloadBatchStates.get(job.batchId)?.queuedChapterIds.add(job.id);
  }
  return queueChapterDownloadJobs([job], ownerId);
}

function removeQueuedChapterDownloadJobs(chapterIds: Iterable<number>): Promise<void> {
  const uniqueChapterIds = [...new Set(chapterIds)];
  if (!isTauriRuntime()) {
    downloadRecovery.forget(uniqueChapterIds.map(id => downloadRecoveryKey({ id })), true);
    return Promise.resolve();
  }
  if (uniqueChapterIds.length === 0) return Promise.resolve();
  for (const id of uniqueChapterIds) {
    pendingBackendChapterDownloadJobsById.delete(id);
    backendChapterDownloadRegistrations.delete(id);
  }
  return queueBackendChapterDownloadMutation("remove queued chapter download", async () => {
    await removeBackendChapterDownloadJobs(uniqueChapterIds);
    downloadRecovery.forget(uniqueChapterIds
      .filter(id => !backendChapterDownloadRegistrations.has(id) && !pendingBackendChapterDownloadJobsById.has(id))
      .map(id => downloadRecoveryKey({ id })), true);
  });
}

function scheduleQueuedChapterDownloadJobsRemoval(
  chapterIds: Iterable<number>,
): void {
  if (!isTauriRuntime()) return;

  const iterator = chapterIds[Symbol.iterator]();
  queueBackendChapterDownloadMutation(
    "remove queued chapter download",
    async () => {
      let done = false;
      while (!done) {
        const chunk: number[] = [];
        while (chunk.length < CHAPTER_DOWNLOAD_QUEUE_REMOVE_CHUNK_SIZE) {
          const next = iterator.next();
          if (next.done) {
            done = true;
            break;
          }
          chunk.push(next.value);
        }
        if (chunk.length > 0) {
          await removeBackendChapterDownloadJobs(chunk);
          downloadRecovery.forget(chunk
            .filter(id => !backendChapterDownloadRegistrations.has(id) && !pendingBackendChapterDownloadJobsById.has(id))
            .map(id => downloadRecoveryKey({ id })), true);
        }
        if (!done) {
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
      }
    },
  );
}

function removeQueuedChapterDownloadJob(
  job: Pick<ChapterDownloadJob, "batchId" | "id">,
  ownerId: string,
): void {
  if (backendChapterDownloadRegistrations.get(job.id)?.ownerId !== ownerId) return;
  const state = job.batchId
    ? chapterDownloadBatchStates.get(job.batchId)
    : undefined;
  if (state && !state.queuedChapterIds.delete(job.id)) return;
  removeQueuedChapterDownloadJobs([job.id]);
}

async function resolveVpnOwnedChapterIds(
  chapterIds: readonly number[],
): Promise<Set<number>> {
  const owned = new Set<number>();
  const remaining: number[] = [];
  const seen = new Set<number>();
  for (const id of chapterIds) {
    if (!Number.isSafeInteger(id) || id <= 0 || seen.has(id)) continue;
    seen.add(id);
    if (isInterceptedChapterDownloadQueued(id)) {
      owned.add(id);
    } else {
      remaining.push(id);
    }
  }
  if (remaining.length > 0 && isTauriRuntime()) {
    const stored = await retryTransientDatabaseOperation(() =>
      listVpnOwnedChapterDownloads(remaining),
    );
    for (const row of stored) {
      owned.add(row.chapterId);
    }
  }
  return owned;
}

function queueChapterDownloadJobs(jobs: Iterable<ChapterDownloadJob>, ownerId: string): Promise<void> {
  if (!isTauriRuntime()) return Promise.resolve();
  const recoveryPolicy = getDownloadRecoveryPolicy();
  const jobsById = new Map<number, ChapterDownloadJob>();
  for (const job of jobs) {
    const queuedJob = normalizeQueuedChapterDownloadJob(job);
    if (!queuedJob) continue;
    if (isInterceptedChapterDownloadQueued(queuedJob.id)) continue;
    const status = getChapterDownloadStatus(queuedJob.id);
    if (status?.kind === "queued" || status?.kind === "running") continue;
    jobsById.set(queuedJob.id, queuedJob);
  }
  const queuedJobs = [...jobsById.values()];
  if (queuedJobs.length === 0) return Promise.resolve();
  const finishQueueWrite = beginChapterDownloadQueueWrite(jobsById.keys());
  let write!: Promise<void>;
  write = queueBackendChapterDownloadMutation("queue chapter downloads", async () => {
    const pending = queuedJobs.filter((job) => pendingBackendChapterDownloadJobsById.get(job.id) === job);
    let activePending = pending;
    try {
      try {
        await enqueueBackendChapterDownloadJobs(pending, recoveryPolicy);
      } catch (error) {
        if (!isDownloadQueueOwnershipConflictError(error)) throw error;
        const owned = await listVpnOwnedChapterDownloads(pending.map((job) => job.id));
        const vpnOwnedIds = new Set(owned.map((row) => row.chapterId));
        if (vpnOwnedIds.size === 0) {
          throw new DownloadQueueOwnershipConflictError(error);
        }
        ownershipConflictedBackendWrites.set(write, vpnOwnedIds);
        for (const id of vpnOwnedIds) {
          if (pendingBackendChapterDownloadJobsById.get(id) && pending.some((job) => job.id === id)) {
            pendingBackendChapterDownloadJobsById.delete(id);
          }
          if (backendChapterDownloadRegistrations.get(id)?.ownerId === ownerId) {
            backendChapterDownloadRegistrations.delete(id);
          }
        }
        activePending = pending.filter((job) => !vpnOwnedIds.has(job.id));
        if (activePending.length === 0) {
          throw new DownloadQueueOwnershipConflictError(error);
        }
        await enqueueBackendChapterDownloadJobs(activePending, recoveryPolicy);
      }
      const discarded = activePending.filter((job) => pendingBackendChapterDownloadJobsById.get(job.id) !== job);
      if (discarded.length > 0) {
        await removeBackendChapterDownloadJobs(discarded.map((job) => job.id));
        downloadRecovery.forget(
          discarded
            .filter((job) => !backendChapterDownloadRegistrations.has(job.id) && !pendingBackendChapterDownloadJobsById.has(job.id))
            .map((job) => downloadRecoveryKey(job)),
          true,
        );
      }
    } finally {
      for (const job of pending) {
        if (pendingBackendChapterDownloadJobsById.get(job.id) === job) pendingBackendChapterDownloadJobsById.delete(job.id);
      }
      finishQueueWrite();
    }
  });
  for (const job of queuedJobs) {
    pendingBackendChapterDownloadJobsById.set(job.id, job);
    backendChapterDownloadRegistrations.set(job.id, { ownerId, sourceId: job.pluginId, write });
  }
  return write;
}

export function discardQueuedChapterDownloads(chapterIds: readonly number[]): Promise<void> {
  for (const cancelledChapterIds of backendChapterDownloadRestorations) {
    for (const id of chapterIds) cancelledChapterIds.add(id);
  }
  for (const state of chapterDownloadBatchStates.values()) {
    for (const id of chapterIds) state.cancelledChapterIds.add(id);
  }
  return removeQueuedChapterDownloadJobs(chapterIds);
}

function installChapterDownloadLifecycleListeners(): void {
  if (
    chapterDownloadLifecycleListenersInstalled ||
    typeof window === "undefined"
  ) {
    return;
  }
  chapterDownloadLifecycleListenersInstalled = true;
  window.addEventListener("pagehide", () => {
    chapterDownloadLifecycleSuspending = true;
  });
  window.addEventListener("beforeunload", () => {
    chapterDownloadLifecycleSuspending = true;
  });
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      chapterDownloadLifecycleSuspending =
        document.visibilityState === "hidden";
    });
  }
}

function shouldKeepQueuedChapterDownloadJobAfterRejection(
  error: unknown,
): boolean {
  if (isTaskUserCancelledError(error)) return false;
  if (!isAbortError(error)) return false;
  if (chapterDownloadLifecycleSuspending) return true;
  return (
    typeof document !== "undefined" && document.visibilityState === "hidden"
  );
}

function settleChapterDownloadBatchJob(
  batchId: string | undefined,
  chapterId: number,
  settlement: ChapterDownloadBatchSettlement,
): void {
  if (!batchId) return;
  const state = chapterDownloadBatchStates.get(batchId);
  if (!state || state.settledChapterIds.has(chapterId)) return;

  state.settledChapterIds.add(chapterId);
  state[settlement] += 1;
  emitChapterDownloadBatchProgress(batchId, state, true);
}

function completeChapterDownloadJob(job: ChapterDownloadJob, ownerId: string): void {
  settleChapterDownloadBatchJob(job.batchId, job.id, "succeeded");
  removeQueuedChapterDownloadJob(job, ownerId);
}

function chapterDownloadBatchCancelledCount(
  state: ChapterDownloadBatchState,
): number {
  return state.cancelled + state.cancelledUnmaterialized;
}

function chapterDownloadBatchProgressCount(
  state: ChapterDownloadBatchState,
): number {
  return (
    chapterDownloadBatchCancelledCount(state) +
    state.failed +
    state.succeeded
  );
}

export function cancelChapterDownloadBatches(
  batchIds: Iterable<string>,
): number {
  let cancelled = 0;

  for (const batchId of new Set(batchIds)) {
    if (cancelInterceptedChapterDownloadBatch(batchId)) { cancelled += 1; continue; }
    const state = chapterDownloadBatchStates.get(batchId);
    if (!state || state.cancelRequested) continue;

    state.cancelRequested = true;
    cancelled += 1;
    state.cancelledUnmaterialized = Math.max(
      state.cancelledUnmaterialized,
      state.total - state.materializedChapterIds.size,
    );

    const queuedChapterIds = [...state.queuedChapterIds].filter(
      (id) => backendChapterDownloadRegistrations.get(id)?.ownerId === batchId,
    );
    state.queuedChapterIds = new Set();
    for (const id of queuedChapterIds) {
      pendingBackendChapterDownloadJobsById.delete(id);
      backendChapterDownloadRegistrations.delete(id);
    }
    if (queuedChapterIds.length > 0) {
      scheduleQueuedChapterDownloadJobsRemoval(queuedChapterIds);
    }
    emitChapterDownloadBatchProgress(batchId, state, true);
  }

  return cancelled;
}

export function getActiveChapterDownloadBatchProgress():
  | ChapterDownloadBatchProgress
  | undefined {
  const activeBatches = [...chapterDownloadBatchStates.values()];
  if (activeBatches.length === 0) return undefined;

  return activeBatches.reduce<ChapterDownloadBatchProgress>(
    (sum, batch) => ({
      current: sum.current + chapterDownloadBatchProgressCount(batch),
      total: sum.total + batch.total,
      succeeded: sum.succeeded + batch.succeeded,
      failed: sum.failed + batch.failed,
      cancelled: sum.cancelled + chapterDownloadBatchCancelledCount(batch),
    }),
    { current: 0, total: 0, succeeded: 0, failed: 0, cancelled: 0 },
  );
}

function batchProgressEvent(
  batchId: string,
  state: ChapterDownloadBatchState,
  active: boolean,
): ChapterDownloadBatchProgressEvent {
  return {
    batchId,
    active,
    progress: {
      current: chapterDownloadBatchProgressCount(state),
      total: state.total,
      succeeded: state.succeeded,
      failed: state.failed,
      cancelled: chapterDownloadBatchCancelledCount(state),
    },
  };
}

export function getChapterDownloadBatchProgress(): ChapterDownloadBatchProgressEvent[] {
  return [...chapterDownloadBatchStates].map(([batchId, state]) =>
    batchProgressEvent(batchId, state, true),
  );
}

function emitChapterDownloadBatchProgress(
  batchId: string,
  state: ChapterDownloadBatchState,
  active: boolean,
): void {
  const event = batchProgressEvent(batchId, state, active);
  for (const listener of chapterDownloadBatchProgressListeners) listener(event);
}

export function subscribeChapterDownloadBatchProgress(
  listener: (event: ChapterDownloadBatchProgressEvent) => void,
): () => void {
  chapterDownloadBatchProgressListeners.add(listener);
  return () => { chapterDownloadBatchProgressListeners.delete(listener); };
}

export function publishVpnDownloadBatchProgress(event: ChapterDownloadBatchProgressEvent): void {
  for (const listener of chapterDownloadBatchProgressListeners) listener(event);
  if (!event.active) emitChapterDownloadBatchSettled(event.batchId);
}

function emitChapterPartialContentUpdate(event: ChapterPartialContentEvent): void {
  for (const listener of chapterPartialContentListeners) {
    listener(event);
  }
}

function emitChapterMediaPatchUpdate(event: ChapterMediaPatchEvent): void {
  for (const listener of chapterMediaPatchListeners) {
    listener(event);
  }
}

function emitChapterDownloadBatchSettled(batchId: string): void {
  for (const listener of chapterDownloadBatchSettledListeners) {
    listener(batchId);
  }
}

function statusFromTask(task: TaskRecord): ChapterDownloadStatus | null {
  switch (task.status) {
    case "queued":
      return {
        kind: "queued",
        ...(task.chapterDownloadPhase ? { phase: task.chapterDownloadPhase } : {}),
        ...(task.retryAt ? { retryAt: task.retryAt } : {}),
      };
    case "running":
      return { kind: "running", ...(task.chapterDownloadPhase ? { phase: task.chapterDownloadPhase } : {}) };
    case "succeeded":
      return { kind: "done" };
    case "cancelled":
      return { kind: "cancelled" };
    case "failed":
      return { kind: "failed", error: task.error ?? task.title };
  }
}

function eventFromTask(task: TaskRecord): ChapterDownloadEvent | null {
  if (task.kind !== "chapter.download") return null;
  const chapterId = task.subject?.chapterId;
  const pluginId = task.subject?.pluginId ?? task.source?.id;
  const chapterPath = task.subject?.path;
  if (!chapterId || !pluginId || !chapterPath) return null;
  const status = statusFromTask(task);
  if (!status) return null;
  return {
    status,
    task,
    job: {
      id: chapterId,
      batchId: task.subject?.batchId,
      batchTitle: task.subject?.batchTitle,
      pluginId,
      pluginName: task.source?.name,
      chapterPath,
      chapterName: task.subject?.chapterName,
      chapterNumber: task.subject?.chapterNumber,
      contentType: normalizeChapterContentType(task.subject?.contentType),
      novelId: task.subject?.novelId,
      novelName: task.subject?.novelName,
      novelPath: task.subject?.novelPath,
      title: task.title,
    },
  };
}

function mediaRepairEventFromTask(task: TaskRecord): ChapterMediaRepairEvent | null {
  if (task.kind !== "chapter.repairMedia") return null;
  const chapterId = task.subject?.chapterId;
  const pluginId = task.subject?.pluginId ?? task.source?.id;
  if (!chapterId || !pluginId) return null;
  const status = statusFromTask(task);
  if (!status) return null;
  return {
    chapterId,
    novelId: task.subject?.novelId,
    pluginId,
    status,
    task,
  };
}

const RECOVERED_CHAPTER_PATH_PREFIX = "norea-folder:";
const recoveredSourceRefreshes = new Map<number, Promise<void>>();

/** A frozen job keeps a recovered folder identity after a source refresh gave its chapter row a source path. */
function chapterDownloadStorageJob<T extends Pick<ChapterDownloadJob, "chapterPath">>(job: T, chapterPath: string): T {
  return job.chapterPath !== chapterPath && job.chapterPath.startsWith(RECOVERED_CHAPTER_PATH_PREFIX) &&
    !chapterPath.startsWith(RECOVERED_CHAPTER_PATH_PREFIX) ? { ...job, chapterPath } : job;
}

/** Keep the local owner intact while selecting the original source recorded by composition. */
function chapterDownloadSourceJob<T extends Pick<ChapterDownloadJob, "pluginId" | "chapterPath" | "pluginName" | "novelPath" | "contentType">>(
  job: T, chapter: Pick<ChapterRow, "path" | "compositionSource" | "compositionFallbackSources">,
): T {
  const current = chapterDownloadStorageJob(job, chapter.path);
  const primary = chapter.compositionSource;
  if (!primary) {
    if (current.chapterPath.startsWith("norea-composed:")) {
      throw new Error("The composed chapter's original source metadata is missing.");
    }
    return current;
  }
  const source = isFetchableCompositionSource(primary)
    ? primary
    : resolveFetchableCompositionSource(chapter, (pluginId) => Boolean(pluginManager.getPlugin(pluginId)));
  if (!source) {
    throw new Error("The composed chapter has no original source chapter path.");
  }
  return { ...current, pluginId: source.pluginId,
    pluginName: source.pluginId === job.pluginId ? job.pluginName : undefined,
    novelPath: source.novelPath, chapterPath: source.chapterPath, contentType: source.contentType };
}

async function canFallbackChapterDownloadToSource(
  chapter: ChapterRow,
  ownerPluginId: string,
  signal: AbortSignal,
): Promise<boolean> {
  if (chapter.compositionSource) {
    const primaryFetchable = isFetchableCompositionSource(chapter.compositionSource);
    const hasFetchableFallback = Boolean(
      chapter.compositionFallbackSources?.some(isFetchableCompositionSource),
    );
    if (!primaryFetchable && !hasFetchableFallback) {
      return false;
    }
    if (isTauriRuntime()) {
      await abortableStep(signal, pluginManager.loadInstalledFromDb());
    }
    return Boolean(
      resolveFetchableCompositionSource(chapter, (pluginId) =>
        Boolean(pluginManager.getPlugin(pluginId)),
      ),
    );
  }
  if (ownerPluginId === LOCAL_PLUGIN_ID) return false;
  const novel = await withChapterStorageOperation(
    "Read chapter novel",
    () => getNovelById(chapter.novelId, "committed"),
    { signal },
  );
  if (!novel || novel.isLocal || novel.path.startsWith(RECOVERED_CHAPTER_PATH_PREFIX)) {
    return false;
  }
  if (isTauriRuntime()) {
    await abortableStep(signal, pluginManager.loadInstalledFromDb());
  }
  return Boolean(pluginManager.getPlugin(ownerPluginId));
}

function isFallbackEligibleContentServerError(error: unknown, signal: AbortSignal): boolean {
  if (
    signal.aborted ||
    isAbortError(error) ||
    isChapterStorageError(error) ||
    isServerChapterMissingFailure(error)
  ) {
    return false;
  }
  return (
    error instanceof ContentServerError ||
    error instanceof ContentServerTransportError ||
    (error !== null && typeof error === "object" && "code" in error && error.code === "content-server-request-failed") ||
    (error instanceof Error &&
      (/^content sync: /.test(error.message) ||
        error.message === "Content server lookup timed out." ||
        error.message === "Content server request timed out." ||
        error.message === "The content server connection failed."))
  );
}

interface TryStartChapterSourceAccessOptions {
  start: TaskRunContext["tryStartSourceAccess"];
  ownerPluginId: string;
  sourceJob: Pick<ChapterDownloadJob, "id" | "pluginId" | "pluginName">;
  worker?: VpnDownloadWorkerRef;
  kind?: string;
  composed?: boolean;
}

function tryStartChapterSourceAccess({
  start,
  ownerPluginId,
  sourceJob,
  worker,
  kind = "chapter.download",
  composed = false,
}: TryStartChapterSourceAccessOptions): boolean {
  if (!start) return true;
  if (!composed && sourceJob.pluginId === ownerPluginId) return start();
  return start({ source: { id: sourceJob.pluginId, name: sourceJob.pluginName?.trim() || sourceJob.pluginId },
    sourceAccessVerificationKey: `${kind}:${sourceJob.pluginId}:${sourceJob.id}`,
    sourceCooldownKey: chapterDownloadCooldownKey(worker?.rangeId ?? sourceJob.pluginId) });
}

/**
 * Refreshes the work once per session through the task's plugin route so recovered
 * folder chapters gain source paths. Returns the chapter's source path, or null.
 */
async function resolveRecoveredChapterSourcePath(
  plugin: Plugin, novel: NonNullable<Awaited<ReturnType<typeof getNovelById>>>, chapterId: number, signal: AbortSignal,
): Promise<string | null> {
  if (novel.isLocal || novel.path.startsWith(RECOVERED_CHAPTER_PATH_PREFIX) || novel.pluginId !== plugin.id) return null;
  for (;;) {
    let refresh = recoveredSourceRefreshes.get(novel.id);
    const shared = refresh !== undefined;
    if (!refresh) {
      const pending = syncNovelFromSource(plugin, { name: novel.name, path: novel.path, cover: novel.cover ?? undefined },
        { novelId: novel.id, chapterRefreshMode: "full", preserveMissingMetadata: true, signal }).then(() => undefined);
      refresh = pending;
      recoveredSourceRefreshes.set(novel.id, pending);
      void pending.catch(() => { if (recoveredSourceRefreshes.get(novel.id) === pending) recoveredSourceRefreshes.delete(novel.id); });
    }
    try {
      await abortableStep(signal, refresh);
      break;
    } catch (error) {
      // Another task's cancelled or failed refresh is no verdict for this task; run its own once.
      if (!shared || signal.aborted) throw error;
      if (recoveredSourceRefreshes.get(novel.id) === refresh) recoveredSourceRefreshes.delete(novel.id);
    }
  }
  const chapter = await withChapterStorageOperation(
    "Read chapter state",
    () => getChapterById(chapterId, "committed"),
    { signal },
  );
  return chapter && !chapter.path.startsWith(RECOVERED_CHAPTER_PATH_PREFIX) ? chapter.path : null;
}

async function resolveChapterDownloadSourceAccessUrl(
  job: ChapterDownloadJob,
): Promise<string> {
  const chapter = await withChapterStorageOperation("Read chapter state", () => getChapterById(job.id, "committed"));
  if (!chapter) throw missingLocalChapterError(job);
  if (isTauriRuntime()) await pluginManager.loadInstalledFromDb();
  const sourceJob = chapterDownloadSourceJob(job, chapter);
  const plugin = pluginManager.getPluginForExecutor(sourceJob.pluginId, "immediate");
  const contentType = normalizeChapterContentType(
    (chapter.compositionSource ? sourceJob.contentType : undefined) ??
      chapter.sourceContentType ??
      job.contentType ??
      chapter.contentType,
  );
  const acquisitionPlan = validateChapterAcquisitionPlan(
    plugin.getChapterAcquisitionPlan(sourceJob.chapterPath, contentType),
  );
  return acquisitionPlan.type === "page"
    ? acquisitionPlan.url
    : (absolutePluginUrl(plugin, sourceJob.chapterPath) ?? getPluginBaseUrl(plugin));
}

function enqueueChapterDownloadForExecutor(
  job: ChapterDownloadJob,
  options: {
    vpnWorker?: VpnDownloadWorkerRef;
    onCompleted?: () => Promise<void>;
    persistBeforeStart?: boolean;
    waitForBackendQueue?: boolean;
    backendQueueWrite?: Promise<void>;
    localWorkScans?: Map<number, Promise<void>>;
    recoveryPolicy?: DownloadRecoveryPolicy;
    recoveryProfile?: { id: string; hash: string };
  } = {},
): TaskHandle<void> {
  if (!options.vpnWorker && (job.vpnBatchId || job.vpnPlanId || job.vpnRangeId)) {
    throw new Error("A VPN-owned download requires its owning worker.");
  }
  const sourceName = job.pluginName?.trim() || job.pluginId;
  let sourcePluginId = job.pluginId;
  let latestChapterPath: string | undefined;
  const recoveryPolicy = options.recoveryPolicy ?? (options.persistBeforeStart !== false ? getDownloadRecoveryPolicy() : undefined);
  let recoveryProfile = options.recoveryProfile;
  const sourceCooldownKey = options.vpnWorker?.rangeId ?? job.pluginId;
  const sourceFallback = true;
  let serverChapterMissing = false;
  const completeJob = async (): Promise<void> => {
    await options.onCompleted?.();
    completeChapterDownloadJob(job, queueOwnerId);
    if (isTauriRuntime()) forgetFailures([job.id]);
  };
  const waitForBackendQueue =
    options.waitForBackendQueue ?? (options.persistBeforeStart !== false);
  const requestedQueueOwnerId = job.batchId ?? makeChapterDownloadBatchId();
  const localWorkScans = options.localWorkScans ?? new Map<number, Promise<void>>();
  installChapterDownloadLifecycleListeners();
  const requestedQueueWrite = options.persistBeforeStart !== false
    ? queueChapterDownloadJob(job, requestedQueueOwnerId)
    : options.backendQueueWrite;
  // Overlapping batches can replace a registration before this job materializes.
  const registration = backendChapterDownloadRegistrations.get(job.id);
  const queueOwnerId = registration?.ownerId ?? requestedQueueOwnerId;
  const backendQueueWrite = registration?.write ?? requestedQueueWrite;
  const priorSettledTaskIds = settledChapterTaskIds(job.id);
  const handle = taskScheduler.enqueueSource<void>({
    kind: "chapter.download",
    ...(!options.vpnWorker ? {
      retryManually: () => {
        const currentJob = latestChapterPath ? chapterDownloadStorageJob(job, latestChapterPath) : job;
        downloadRecovery.resume(sourcePluginId, new Set([downloadRecoveryKey(currentJob)]));
        if (isTauriRuntime()) forgetFailures([currentJob.id]);
        return enqueueChapterDownload(explicitChapterDownloadJob(withoutRetryTime(
          serverChapterMissing ? { ...currentJob, sourceFallback: true } : currentJob,
        )));
      },
      ...(job.retryAt ? { notBefore: job.retryAt } : {}),
    } : {}),
    priority: job.priority ?? "background",
    ...(job.goal && !options.vpnWorker ? { automatic: true } : {}),
    ...(!options.vpnWorker ? { serverLane: true } : {}),
    title: job.title,
    source: { id: job.pluginId, name: sourceName },
    ...(options.vpnWorker ? { vpnWorker: options.vpnWorker } : {}),
    subject: {
      chapterId: job.id,
      chapterName: job.chapterName,
      chapterNumber: job.chapterNumber,
      contentType: job.contentType,
      novelId: job.novelId,
      novelName: job.novelName,
      novelPath: job.novelPath,
      path: job.chapterPath,
      pluginId: job.pluginId,
      batchId: job.batchId,
      batchTitle: job.batchTitle,
    },
    canCompleteWithoutSourceAccess: true,
    dedupeKey: chapterDownloadDedupeKey(job.id),
    resolveSourceAccessUrl: () => resolveChapterDownloadSourceAccessUrl(job),
    sourceAccessVerificationKey: `chapter.download:${job.pluginId}:${job.id}`,
    sourceCooldownKey: chapterDownloadCooldownKey(sourceCooldownKey),
    sourceCooldownMs: chapterDownloadCooldownMs(),
    run: async (context) => {
      const reportProgress = createChapterDownloadProgressReporter(context.setProgress);
      const liveReaderUpdates = shouldEmitLiveChapterDownloadUpdates(job);
      let progressTotal = 1;
      let chapterForAttempt: Awaited<ReturnType<typeof getChapterById>>;
      let sourceJob = job;
      return downloadRecovery.run({
        job, policy: recoveryPolicy, vpn: Boolean(options.vpnWorker),
        ...(options.vpnWorker ? {
          profileId: () => recoveryProfile?.id ?? null,
          profileHash: () => recoveryProfile?.hash ?? null,
          resetSite: (sourceId, url) => resetSourceSiteData(sourceId, url, options.vpnWorker),
        } : {}),
        beforeAttempt: async ({ signal, sourceAccessVerification, setChapterDownloadPhase, tryStartSourceAccess }) => {
          setChapterDownloadPhase?.("local");
          progressTotal = 1;
          reportProgress({ current: 0, total: progressTotal }, { force: true });
          signal.throwIfAborted();
          if (waitForBackendQueue) {
            await abortableStep(signal, backendQueueWrite ?? waitForChapterDownloadQueueMutations());
            if (backendQueueWrite && ownershipConflictedBackendWrites.get(backendQueueWrite)?.has(job.id)) {
              throw new DownloadQueueOwnershipConflictError();
            }
          }
          await waitForChapterStorageOperation(job.pluginId, signal);
          signal.throwIfAborted();
          let chapter = await withChapterDownloadWrite(job.id, signal, () => getChapterById(job.id));
          if (chapter && !chapter.isDownloaded && !sourceAccessVerification) {
            const novelId = chapter.novelId ?? job.novelId;
            if (novelId) {
              let scan = localWorkScans.get(novelId);
              if (!scan) {
                scan = withChapterStorageOperation("Scan stored chapter downloads", () => refreshStoredNovelChapterDownloads(novelId)).catch((error: unknown) => {
                  localWorkScans.delete(novelId);
                  throw error;
                });
                localWorkScans.set(novelId, scan);
              }
              await abortableStep(signal, scan);
              chapter = await withChapterDownloadWrite(job.id, signal, () => getChapterById(job.id));
            }
          }
          signal.throwIfAborted();
          if (!chapter) throw missingLocalChapterError(job);
          chapterForAttempt = chapter;
          latestChapterPath = chapter.path;
          sourcePluginId = job.pluginId;
          const storageJob = chapterDownloadStorageJob(job, chapter.path);
          const downloadFromServer = async (): Promise<boolean> => {
            try {
              return await tryDownloadServerChapter(storageJob, signal, setChapterDownloadPhase, { sourceFallback });
            } catch (error) {
              if (
                isFallbackEligibleContentServerError(error, signal) &&
                await canFallbackChapterDownloadToSource(chapter, job.pluginId, signal)
              ) {
                return false;
              }
              serverChapterMissing =
                isServerChapterMissingFailure(error) &&
                !isServerChapterMissingWithoutSourceFailure(error);
              throw error;
            }
          };
          if ((!sourceAccessVerification && chapter.isDownloaded) || await downloadFromServer()) {
            signal.throwIfAborted();
            await completeJob();
            reportProgress({ current: progressTotal, total: progressTotal }, { force: true });
            return { handled: true, value: undefined };
          }
          signal.throwIfAborted();
          if (
            chapter.compositionSource &&
            !isFetchableCompositionSource(chapter.compositionSource) &&
            isTauriRuntime()
          ) {
            await abortableStep(signal, pluginManager.loadInstalledFromDb());
          }
          sourceJob = chapterDownloadSourceJob(job, chapter);
          sourcePluginId = sourceJob.pluginId;
          downloadRecovery.setSource(sourceJob);
          if (!tryStartChapterSourceAccess({
            start: tryStartSourceAccess,
            ownerPluginId: job.pluginId,
            sourceJob,
            worker: options.vpnWorker,
            kind: "chapter.download",
            composed: Boolean(chapter.compositionSource),
          })) {
            return { handled: true, value: undefined };
          }
          setChapterDownloadPhase?.("source-download");
          return { handled: false };
        },
      }, context, async ({ confirmSourceAccess, executor, setSourceAccessUrl, shouldYield, signal, sourceAccessVerification }) => {
        let chapter = chapterForAttempt;
        if (!chapter) throw missingLocalChapterError(job);
        if (options.vpnWorker) {
          const worker = options.vpnWorker;
          if (executor !== vpnDownloadExecutor(worker)) throw new Error("VPN worker executor does not match its enrolled route.");
          const status = await abortableStep(signal, validatePluginVpnDownloadWorker(worker));
          if (!status.supported || status.phase !== "connected" || !status.profile ||
              status.worker.rangeId !== worker.rangeId || status.worker.slot !== worker.slot || status.worker.generation !== worker.generation) {
            throw new Error(status.error ?? "VPN worker lease is no longer connected to its enrolled route.");
          }
          if (options.recoveryProfile && (status.profile.id !== options.recoveryProfile.id || status.profile.hash !== options.recoveryProfile.hash)) {
            throw new Error("VPN worker profile identity changed before source access.");
          }
          recoveryProfile = { id: status.profile.id, hash: status.profile.hash };
          await abortableStep(signal, androidEnsureVpnDownloadWorker(worker, {
            sourceId: sourceJob.pluginId, profileId: status.profile.id, profileHash: status.profile.hash, proxyPort: status.proxyPort,
          }));
        }
        if (isTauriRuntime()) {
          await abortableStep(signal, pluginManager.loadInstalledFromDb());
        }
        const plugin = pluginManager.getPluginForExecutor(
          sourceJob.pluginId,
          executor ?? "immediate",
        );
        const chapterNovelId = chapter.novelId;
        const novel = await withChapterStorageOperation(
          "Read chapter novel",
          () => getNovelById(chapterNovelId, "committed"),
          { signal },
        );
        if (!novel) throw missingLocalChapterError(job);
        // The content is already stored; a missed record only keeps a server deletion in force.
        const recordSourceDownload = (stored: ChapterRow) => recordChapterSourceDownload(novel, stored).catch((error: unknown) => {
          console.warn("[chapter-download] could not record the source download for content sync:", error);
        });
        if (sourceJob.chapterPath.startsWith(RECOVERED_CHAPTER_PATH_PREFIX)) {
          if (setSourceAccessUrl?.(getPluginBaseUrl(plugin)) === false) {
            throw new Error("Chapter download cannot access its source scope.");
          }
          const sourcePath = await resolveRecoveredChapterSourcePath(plugin, novel, job.id, signal);
          if (!sourcePath) throw new Error("This chapter is not on the content server, and its source has no matching chapter.");
          sourceJob = chapterDownloadStorageJob(sourceJob, sourcePath);
          const refreshed = await withChapterDownloadWrite(job.id, signal, () => getChapterById(job.id));
          if (!refreshed) throw missingLocalChapterError(job);
          chapter = refreshed;
          latestChapterPath = refreshed.path;
        }
        const contentType = normalizeChapterContentType(
          (chapter.compositionSource ? sourceJob.contentType : undefined) ??
            chapter.sourceContentType ??
            job.contentType ??
            chapter.contentType,
        );
        const acquisitionPlan = validateChapterAcquisitionPlan(
          plugin.getChapterAcquisitionPlan(sourceJob.chapterPath, contentType),
        );
        const acquisitionUrl =
          acquisitionPlan.type === "page"
            ? acquisitionPlan.url
            : (absolutePluginUrl(plugin, sourceJob.chapterPath) ??
              getPluginBaseUrl(plugin));
        let trustedAccessUrl = acquisitionUrl;
        if (setSourceAccessUrl?.(acquisitionUrl) === false) {
          throw new Error(
            "Chapter source access URL does not match the verification scope.",
          );
        }
        const savedContentType = storedChapterContentType(contentType);
        const previousHtml =
          !isBinaryChapterContentType(contentType) &&
          isHtmlLikeChapterContentType(savedContentType)
            ? await withChapterStorageOperation("Read partial chapter content", () => readStoredChapterPartialContentMirror(job.id))
            : null;
        const storageContext = {
          chapterId: job.id,
          chapterName: chapter.name,
          chapterNumber: chapter.chapterNumber,
          chapterPosition: chapter.position,
          novelId: novel?.id ?? chapter.novelId,
          novelName: novel?.name ?? job.novelName,
          sourceNovelId: novel?.sourceNovelId,
          sourceId: job.pluginId,
        };
        const persistPartialHtml = async (
          partialHtml: string,
        ): Promise<void> => {
          const partialSaveResult = await withChapterDownloadWrite(job.id, signal, () =>
            saveStoredChapterPartialContent(job.id, partialHtml, savedContentType),
          );
          if (partialSaveResult.rowsAffected <= 0) {
            throw missingLocalChapterError(job);
          }
        };
        const persistAndEmitPartialHtml = async (
          partialHtml: string,
        ): Promise<void> => {
          await persistPartialHtml(partialHtml);
          emitChapterPartialContentUpdate({
            chapterId: job.id,
            html: partialHtml,
          });
        };
        if (isBinaryChapterContentType(contentType)) {
          if (acquisitionPlan.type !== "resource") {
            throw new Error(
              `Plugin must declare a resource acquisition plan for ${contentType} chapters.`,
            );
          }
          const bytes = validateChapterResource(
            await loadChapterResource(plugin, sourceJob.chapterPath, contentType),
            contentType,
          );
          confirmSourceAccess?.();
          if (signal.aborted) {
            throw new DOMException("Task was cancelled.", "AbortError");
          }
          if (contentType === "pdf") {
            const dataUrl = `data:${CHAPTER_BINARY_RESOURCE_MEDIA_TYPES.pdf};base64,${bytesToBase64(bytes)}`;
            const saveResult = await withChapterDownloadWrite(job.id, signal, () =>
              saveStoredChapterContent(job.id, dataUrl, contentType, { mediaBytes: 0 }),
            );
            if (saveResult.rowsAffected <= 0) {
              throw missingLocalChapterError(job);
            }
            await withChapterDownloadWrite(job.id, signal, () => clearChapterMedia(job.id, storageContext));
            await recordSourceDownload(chapter);
            await completeJob();
            reportProgress(
              { current: progressTotal, total: progressTotal },
              { force: true },
            );
            return;
          }

          const epub = await convertEpubToHtml(bytes, {
            fallbackTitle: chapter.name,
          });
          const html = mergeEpubHtmlSections(epub.sections, {
            ...(epub.direction ? { direction: epub.direction } : {}),
            ...(epub.language ? { language: epub.language } : {}),
          });
          const embedded = await storeEmbeddedChapterMedia({
            ...storageContext,
            html,
            signal,
            resources: epub.sections.flatMap((section) =>
              section.resources.map((resource) => ({
                bytes: resource.bytes,
                contentType: resource.mediaType,
                fileName: resource.fileName,
                placeholder: resource.placeholder,
                sourcePath: resource.sourcePath,
              })),
            ),
          });
          const saveResult = await withChapterDownloadWrite(job.id, signal, () =>
            saveStoredChapterContent(job.id, embedded.html, contentType, { mediaBytes: embedded.mediaBytes }),
          );
          if (saveResult.rowsAffected <= 0) {
            throw missingLocalChapterError(job);
          }
          if (embedded.storedMediaCount === 0) {
            await withChapterDownloadWrite(job.id, signal, () => clearChapterMedia(job.id, storageContext));
          }
          await recordSourceDownload(chapter);
          await completeJob();
          reportProgress(
            { current: progressTotal, total: progressTotal },
            { force: true },
          );
          return;
        }
        let baseUrl = absolutePluginUrl(plugin, sourceJob.chapterPath);
        const storedHtmlSource = !sourceAccessVerification && previousHtml?.trim()
          ? restoreProtectedRemoteChapterMediaSources(previousHtml, baseUrl)
          : null;
        const usesStoredHtmlSource = storedHtmlSource !== null;
        let html: string;
        if (storedHtmlSource) {
          html = storedHtmlSource;
        } else {
          let rawContent: string;
          let acquiredContentType = contentType;
          if (acquisitionPlan.type === "page") {
            const captured = await captureChapterPage(acquisitionPlan, {
              contentType,
              executor: executor ?? "immediate",
              signal,
              sourceId: sourceJob.pluginId,
            });
            rawContent = captured.content;
            baseUrl = captured.baseUrl;
            if (!sourceAccessVerification) {
              if (setSourceAccessUrl?.(baseUrl) === false) {
                throw new Error(
                  "Chapter source access URL does not match the verification scope.",
                );
              }
              trustedAccessUrl = baseUrl;
            }
            confirmSourceAccess?.();
          } else {
            const resource = validateChapterContentResource(
              await loadChapterResource(plugin, sourceJob.chapterPath, contentType),
              contentType,
            );
            confirmSourceAccess?.();
            rawContent = resource.content;
            acquiredContentType = resource.contentType;
            baseUrl = resource.baseUrl ?? baseUrl;
          }
          if (signal.aborted) {
            throw new DOMException("Task was cancelled.", "AbortError");
          }
          const convertedHtml = chapterContentToHtml(
            rawContent,
            acquiredContentType,
          );
          html =
            acquiredContentType === "html"
              ? sanitizeReaderHtml(convertedHtml)
              : convertedHtml;
        }
        let mediaBytes = 0;
        let shouldClearMedia = true;
        if (isHtmlLikeChapterContentType(savedContentType)) {
          const hasCacheableMedia =
            hasRemoteChapterMedia(html, baseUrl) ||
            (usesStoredHtmlSource &&
              localChapterMediaSources(html, storageContext).length > 0);
          if (hasCacheableMedia) {
            shouldClearMedia = false;
            const partialHtml = protectRemoteChapterMediaForPartialHtml(
              html,
              baseUrl,
            );
            if (liveReaderUpdates) {
              await persistAndEmitPartialHtml(partialHtml);
            } else {
              await persistPartialHtml(partialHtml);
            }
            let media: Awaited<ReturnType<typeof cacheHtmlChapterMedia>>;
            try {
              media = await cacheHtmlChapterMedia({
                requireComplete: true,
                ...(baseUrl ? { baseUrl, contextUrl: baseUrl } : {}),
                ...(trustedAccessUrl
                  ? { sourceAccessUrl: trustedAccessUrl }
                  : {}),
                chapterId: job.id,
                chapterName: chapter.name,
                chapterNumber: chapter.chapterNumber ?? String(chapter.position),
                chapterPosition: chapter.position,
                html,
                novelId: chapter.novelId,
                novelName: novel?.name ?? job.novelName,
                sourceNovelId: novel?.sourceNovelId,
                onHtmlUpdate: liveReaderUpdates
                  ? (partialHtml) =>
                      persistAndEmitPartialHtml(
                        protectRemoteChapterMediaForPartialHtml(
                          partialHtml,
                          baseUrl,
                        ),
                      )
                  : undefined,
                onMediaPatch: liveReaderUpdates
                  ? (patches) => {
                      emitChapterMediaPatchUpdate({
                        chapterId: job.id,
                        patches,
                      });
                    }
                  : undefined,
                onProgress: ({ current, total }) => {
                  progressTotal = total + 1;
                  reportProgress({ current, total: progressTotal });
                },
                requestInit: plugin.imageRequestInit,
                repair: usesStoredHtmlSource,
                scraperExecutor: executor ?? "immediate",
                shouldYield,
                signal,
                sourceId: job.pluginId,
                ...(sourceJob.pluginId !== job.pluginId ? { requestSourceId: sourceJob.pluginId } : {}),
              });
            } catch (error) {
              if (!liveReaderUpdates && isChapterMediaIncompleteError(error) && error.partialHtml) {
                await persistPartialHtml(
                  protectRemoteChapterMediaForPartialHtml(
                    error.partialHtml,
                    baseUrl,
                  ),
                );
              }
              throw error;
            } finally {
              reportProgress.flush();
            }
            if (usesStoredHtmlSource) confirmSourceAccess?.();
            html = media.html;
            mediaBytes = media.mediaBytes;
            if (media.mediaFailures.length > 0) {
              throw new ChapterMediaIncompleteError(media.mediaFailures);
            }
          }
        }
        const saveResult = await withChapterDownloadWrite(job.id, signal, () =>
          saveStoredChapterContent(job.id, html, savedContentType, { mediaBytes }),
        );
        if (saveResult.rowsAffected <= 0) {
          throw missingLocalChapterError(job);
        }
        if (shouldClearMedia) {
          await withChapterDownloadWrite(job.id, signal, () => clearChapterMedia(job.id, {
            chapterId: job.id,
            chapterName: chapter.name,
            chapterNumber: chapter.chapterNumber,
            chapterPosition: chapter.position,
            novelId: novel?.id ?? chapter.novelId,
            novelName: novel?.name ?? job.novelName,
            sourceNovelId: novel?.sourceNovelId,
            sourceId: job.pluginId,
          }));
        }
        await recordSourceDownload(chapter);
        await completeJob();
        reportProgress(
          { current: progressTotal, total: progressTotal },
          { force: true },
        );
      });
    },
  });
  void handle.promise.then(
    () => removeQueuedChapterDownloadJob(job, queueOwnerId),
    (error) => {
      if (isDownloadRecoveryNextProfile(error)) return;
      if (isTaskUserCancelledError(error) && !options.vpnWorker && !isTauriRuntime() &&
          ordinaryChapterDownloadHandles.get(job.id) === handle &&
          (!backendChapterDownloadRegistrations.has(job.id) || backendChapterDownloadRegistrations.get(job.id)?.ownerId === queueOwnerId)) {
        try { downloadRecovery.forget([downloadRecoveryKey(job)], true); }
        catch (recoveryError) { taskScheduler.reportDownloadFailure(recoveryError); }
      }
      if (!isTaskUserCancelledError(error) && [...chapterDownloadHandoverCohorts].some(cohort => cohort.has(job.id))) return;
      if (shouldKeepQueuedChapterDownloadJobAfterRejection(error)) return;
      if (!options.vpnWorker && isTauriRuntime()) {
        if (isDownloadQueueOwnershipConflictError(error)) {
          removeQueuedChapterDownloadJob(job, queueOwnerId);
          return;
        }
        if (isTaskUserCancelledError(error)) forgetFailures([job.id]);
        else if (!isAbortError(error)) {
          const currentJob = latestChapterPath ? chapterDownloadStorageJob(job, latestChapterPath) : job;
          settleFailedChapterDownload(currentJob, queueOwnerId, error, sourcePluginId);
          return;
        }
      }
      removeQueuedChapterDownloadJob(job, queueOwnerId);
    },
  );
  forgetSettledChapterTaskIds(priorSettledTaskIds, handle.id);
  chapterMediaRepairLatestTask.delete(job.id);
  if (!options.vpnWorker) {
    ordinaryChapterDownloadHandles.set(job.id, handle);
    const clear = () => {
      if (ordinaryChapterDownloadHandles.get(job.id) === handle) ordinaryChapterDownloadHandles.delete(job.id);
    };
    void handle.promise.then(clear, clear);
  }
  return handle;
}

function forgetFailures(chapterIds: readonly number[]): void {
  void forgetChapterDownloadFailures(chapterIds).catch((error: unknown) => {
    console.warn("[chapter-download] failed to clear download failures:", error);
  });
}

function withoutRetryTime(job: ChapterDownloadJob): ChapterDownloadJob {
  if (job.retryAt === undefined) return job;
  const next = { ...job };
  delete next.retryAt;
  return next;
}

/** A retry the user asked for is explicit work, so automatic-download budgets no longer hold it. */
function explicitChapterDownloadJob(job: ChapterDownloadJob): ChapterDownloadJob {
  if (!job.goal) return job;
  const next = { ...job };
  delete next.goal;
  return next;
}

/** Persists a failed job for explicit retry without scheduling another source request. */
function settleFailedChapterDownload(
  job: ChapterDownloadJob, queueOwnerId: string, error: unknown, sourceId = job.pluginId,
): void {
  void queueBackendChapterDownloadMutation("settle failed chapter download", async () => {
    if (sourceId === job.pluginId) await recordFailedChapterDownloadAttempt(withoutRetryTime(job), error);
    else await recordFailedChapterDownloadAttempt(withoutRetryTime(job), error, Date.now(), sourceId);
    if (backendChapterDownloadRegistrations.get(job.id)?.ownerId !== queueOwnerId) return;
    const state = job.batchId ? chapterDownloadBatchStates.get(job.batchId) : undefined;
    if (state && !state.queuedChapterIds.delete(job.id)) return;
    pendingBackendChapterDownloadJobsById.delete(job.id);
    backendChapterDownloadRegistrations.delete(job.id);
    await removeBackendChapterDownloadJobs([job.id]);
    if (!backendChapterDownloadRegistrations.has(job.id) && !pendingBackendChapterDownloadJobsById.has(job.id)) {
      downloadRecovery.forgetIdle([downloadRecoveryKey(job)]);
    }
  });
}

/** Restores failure holds before queued downloads can reach the source. */
async function restoreChapterDownloadFailureStops(): Promise<void> {
  try {
    await refreshChapterDownloadFailures();
    const blockedSources = new Set(taskScheduler.getSnapshot().sourceAccessBlocks
      .filter(block => !block.rangeId).map(block => block.sourceId));
    for (const row of getChapterDownloadFailureSnapshot()) {
      if (row.nextRetryAt === null || isHttpNotFoundError(row.messageSummary)) continue;
      if (row.failureClass !== "storage" && blockedSources.has(row.pluginId)) continue;
      const error = row.failureClass === "storage"
        ? new ChapterStorageError("Restore failed chapter", new Error(row.messageSummary))
        : new Error(row.messageSummary);
      if (row.failureClass === "storage" || failedChapterDownloadJob(row.jobJson) || failedChapterMediaRepairJob(row.jobJson)) {
        taskScheduler.reportDownloadFailure(error, row.pluginId);
      }
    }
    await clearScheduledChapterDownloadRetries();
    await refreshChapterDownloadFailures();
  } catch (error) {
    taskScheduler.reportDownloadFailure(new ChapterStorageError("Read download failures", error));
    throw error;
  }
}

/** The ordinary job a failure row recorded, or null for VPN-owned, repair, or unreadable jobs. */
export function failedChapterDownloadJob(jobJson: string): ChapterDownloadJob | null {
  let value: unknown;
  try { value = JSON.parse(jobJson); } catch { return null; }
  if (value === null || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (record.vpnPlanId !== undefined || record.vpnRangeId !== undefined || record.vpnBatchId !== undefined || record.repairMedia === true) return null;
  const job = normalizeQueuedChapterDownloadJob(value);
  return job ? withoutRetryTime(job) : null;
}

function failedChapterMediaRepairJob(jobJson: string): ChapterMediaRepairJob | null {
  let value: unknown;
  try { value = JSON.parse(jobJson); } catch { return null; }
  if (value === null || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (record.repairMedia !== true) return null;
  const id = readPositiveIntegerField(record, "id");
  const pluginId = readStringField(record, "pluginId");
  const title = readStringField(record, "title") ?? readStringField(record, "chapterName");
  if (!id || !pluginId || !title) return null;
  const novelId = readPositiveIntegerField(record, "novelId");
  const novelName = readStringField(record, "novelName");
  const pluginName = readStringField(record, "pluginName");
  return {
    id,
    pluginId,
    ...(pluginName ? { pluginName } : {}),
    ...(novelId !== undefined ? { novelId } : {}),
    ...(novelName ? { novelName } : {}),
    title,
  };
}

const RETRY_CATALOG_CONCURRENCY = 16;

async function reconcileFailedChapterDownloadJobs(
  candidates: readonly ChapterDownloadJob[],
  loadNovel: (novelId: number) => Promise<Awaited<ReturnType<typeof getNovelById>>>,
): Promise<ChapterDownloadJob[]> {
  const reconciled: ChapterDownloadJob[] = [];
  for (let index = 0; index < candidates.length; index += RETRY_CATALOG_CONCURRENCY) {
    const chunk = candidates.slice(index, index + RETRY_CATALOG_CONCURRENCY);
    const resolved = await Promise.all(
      chunk.map(async (job): Promise<ChapterDownloadJob | null> => {
        const chapter = await retryTransientDatabaseOperation(() =>
          getChapterById(job.id, "committed"),
        );
        if (!chapter || chapter.isDownloaded) return null;
        const novel = await loadNovel(chapter.novelId);
        if (!novel) return null;
        const samePlugin = novel.pluginId === job.pluginId;
        const sameNovel = novel.id === job.novelId;
        const pluginName = samePlugin
          ? (novel.pluginName ?? job.pluginName)
          : (novel.pluginName ?? undefined);
        const novelName = sameNovel ? (job.novelName ?? novel.name) : novel.name;
        const next: ChapterDownloadJob = {
          ...job,
          pluginId: novel.pluginId,
          chapterPath: chapter.path,
          chapterName: chapter.name || job.chapterName,
          contentType: normalizeChapterContentType(
            chapter.sourceContentType ?? chapter.contentType ?? job.contentType,
          ),
          novelId: novel.id,
          novelName,
          novelPath: novel.path,
        };
        if (pluginName) next.pluginName = pluginName;
        else delete next.pluginName;
        if (chapter.chapterNumber != null) next.chapterNumber = chapter.chapterNumber;
        return next;
      }),
    );
    for (const item of resolved) {
      if (item) reconciled.push(item);
    }
  }
  return reconciled;
}

async function reconcileFailedChapterMediaRepairJobs(
  candidates: readonly ChapterMediaRepairJob[],
  loadNovel: (novelId: number) => Promise<Awaited<ReturnType<typeof getNovelById>>>,
): Promise<ChapterMediaRepairJob[]> {
  const reconciled: ChapterMediaRepairJob[] = [];
  for (let index = 0; index < candidates.length; index += RETRY_CATALOG_CONCURRENCY) {
    const chunk = candidates.slice(index, index + RETRY_CATALOG_CONCURRENCY);
    const resolved = await Promise.all(
      chunk.map(async (job): Promise<ChapterMediaRepairJob | null> => {
        const chapter = await retryTransientDatabaseOperation(() =>
          getChapterById(job.id, "committed"),
        );
        if (!chapter) return null;
        const novel = await loadNovel(chapter.novelId);
        if (!novel) return null;
        const samePlugin = novel.pluginId === job.pluginId;
        const sameNovel = novel.id === job.novelId;
        const pluginName = samePlugin
          ? (novel.pluginName ?? job.pluginName)
          : (novel.pluginName ?? undefined);
        const novelName = sameNovel ? (job.novelName ?? novel.name) : novel.name;
        const next: ChapterMediaRepairJob = {
          ...job,
          pluginId: novel.pluginId,
          novelId: novel.id,
          ...(novelName ? { novelName } : {}),
        };
        if (pluginName) next.pluginName = pluginName;
        else delete next.pluginName;
        return next;
      }),
    );
    for (const item of resolved) {
      if (item) reconciled.push(item);
    }
  }
  return reconciled;
}

/** Manual "Retry all": reconciles failed jobs against the local catalog, clears recorded failures, and queues remaining attempts. */
export async function retryFailedChapterDownloads(chapterIds: readonly number[]): Promise<number> {
  const wanted = new Set(chapterIds);
  const failures = getChapterDownloadFailureSnapshot().filter(
    (row) => wanted.has(row.chapterId) && !isServerChapterMissingWithoutSourceFailure(row.messageSummary),
  );
  const candidateJobs = failures
    .map((row) => {
      const job = failedChapterDownloadJob(row.jobJson);
      return job && isServerChapterMissingFailure(row.messageSummary)
        ? { ...job, sourceFallback: true as const }
        : job;
    })
    .filter((job): job is ChapterDownloadJob => job !== null);
  const vpnOwnedIds = await resolveVpnOwnedChapterIds(candidateJobs.map((job) => job.id));
  const parsedJobs = candidateJobs.filter((job) => !vpnOwnedIds.has(job.id));
  const parsedRepairJobs = failures
    .map((row) => failedChapterMediaRepairJob(row.jobJson))
    .filter((job): job is ChapterMediaRepairJob => job !== null);
  const clearedIds = [...parsedJobs.map((job) => job.id), ...parsedRepairJobs.map((job) => job.id)];
  const novelsById = new Map<number, Promise<Awaited<ReturnType<typeof getNovelById>>>>();
  const loadNovel = (novelId: number) => {
    let pending = novelsById.get(novelId);
    if (!pending) {
      pending = retryTransientDatabaseOperation(() => getNovelById(novelId, "committed"));
      novelsById.set(novelId, pending);
    }
    return pending;
  };
  const [jobs, repairJobs] = await Promise.all([
    reconcileFailedChapterDownloadJobs(parsedJobs, loadNovel),
    reconcileFailedChapterMediaRepairJobs(parsedRepairJobs, loadNovel),
  ]);
  const retriedIds = [...jobs.map((job) => job.id), ...repairJobs.map((job) => job.id)];
  const storageRetry = getChapterDownloadFailureSnapshot().some(row => wanted.has(row.chapterId) && row.failureClass === "storage");
  await forgetChapterDownloadFailures(clearedIds);
  if (retriedIds.length > 0) {
    downloadRecovery.resume(undefined, new Set([...jobs, ...repairJobs].map(downloadRecoveryKey)));
  }
  for (const job of jobs) {
    void enqueueChapterDownload({ ...explicitChapterDownloadJob(job), priority: "user" }).promise.catch(() => undefined);
  }
  for (const job of repairJobs) {
    void enqueueChapterMediaRepair({ ...job, priority: "user" }).promise.catch(() => undefined);
  }
  if (storageRetry) taskScheduler.resumeSourceQueue();
  else for (const sourceId of new Set(failures.map(row => row.pluginId))) taskScheduler.resumeSourceQueue(sourceId);
  return retriedIds.length;
}

export function enqueueChapterDownload(
  job: ChapterDownloadJob,
): TaskHandle<void> {
  if (job.vpnPlanId || job.vpnRangeId) {
    throw new Error("An enrolled VPN download requires its owning worker.");
  }
  if (job.pluginId !== LOCAL_PLUGIN_ID && job.novelId) {
    const intercepted = interceptChapterDownload(job);
    if (intercepted) return intercepted;
  }
  return enqueueChapterDownloadForExecutor(job);
}

// A plan downloads one work like a batch does, so it checks the work's stored chapters once however often its
// ranges rotate worker leases; chapters it downloads later update their own rows.
const vpnPlanLocalWorkScans = new Map<string, Map<number, Promise<void>>>();

/** Releases a terminal plan's cached scans while existing tasks retain their own scan references. */
export function releaseVpnDownloadPlanLocalWorkScans(planId: string): void {
  vpnPlanLocalWorkScans.delete(planId);
}

export function enqueueVpnDownloadChapter(
  job: ChapterDownloadJob,
  worker: VpnDownloadWorkerRef,
  onCompleted: () => Promise<void>,
  recoveryProfile?: { id: string; hash: string },
): TaskHandle<void> {
  if (!job.vpnPlanId || job.vpnRangeId !== worker.rangeId) {
    throw new Error("VPN download chapter range ownership does not match its worker.");
  }
  let localWorkScans = vpnPlanLocalWorkScans.get(job.vpnPlanId);
  if (!localWorkScans) {
    localWorkScans = new Map();
    vpnPlanLocalWorkScans.set(job.vpnPlanId, localWorkScans);
  }
  return enqueueChapterDownloadForExecutor(job, {
    persistBeforeStart: false,
    waitForBackendQueue: false,
    vpnWorker: worker,
    onCompleted,
    localWorkScans,
    recoveryProfile,
  });
}

export function enqueueChapterMediaRepair(
  job: ChapterMediaRepairJob,
): TaskHandle<void> {
  const sourceName = job.pluginName?.trim() || job.pluginId;
  let sourcePluginId = job.pluginId;
  let serverFallbackAttempted = false;
  let recordedChapter: ChapterRow | undefined;
  let recordedNovelName = job.novelName;
  const sourceCooldownKey = job.pluginId;
  const priorSettledTaskIds = settledChapterTaskIds(job.id);
  const handle = taskScheduler.enqueueSource<void>({
    kind: "chapter.repairMedia",
    retryManually: () => {
      downloadRecovery.resume(sourcePluginId, new Set([downloadRecoveryKey(job)]));
      if (isTauriRuntime()) forgetFailures([job.id]);
      return enqueueChapterMediaRepair(job);
    },
    priority: job.priority ?? "user",
    title: job.title,
    source: { id: job.pluginId, name: sourceName },
    subject: {
      chapterId: job.id,
      pluginId: job.pluginId,
      ...(job.novelId !== undefined ? { novelId: job.novelId } : {}),
      ...(job.novelName ? { novelName: job.novelName } : {}),
    },
    dedupeKey: chapterMediaRepairDedupeKey(job.id),
    canCompleteWithoutSourceAccess: true,
    serverLane: true,
    sourceCooldownKey: chapterDownloadCooldownKey(sourceCooldownKey),
    sourceCooldownMs: chapterDownloadCooldownMs(),
    run: async (context) => {
      let fetchServerMedia: ReturnType<typeof createServerChapterMediaFetcher>;
      let sourceJob: ChapterDownloadJob = { ...job, chapterPath: "" };
      let sourceChapter: ChapterRow | undefined;
      const repair = async ({ confirmSourceAccess, executor, setDetail, setChapterDownloadPhase,
        setProgress, setSourceAccessUrl, shouldYield, signal, tryStartSourceAccess }: TaskRunContext,
        serverAvailable: boolean) => {
      setChapterDownloadPhase?.("local");
      const reportProgress = createChapterDownloadProgressReporter(setProgress);
      let progressTotal = 1;
      reportProgress({ current: 0, total: progressTotal }, { force: true });
      await waitForChapterStorageOperation(job.pluginId, signal);
      if (signal.aborted) throw abortReason(signal);
      const chapter = !serverAvailable && sourceChapter ? sourceChapter :
        await withChapterStorageOperation("Read chapter state", () => getChapterById(job.id, "committed"), { signal });
      if (!chapter) {
        throw missingRepairChapterError(job);
      }
      recordedChapter = chapter;
      if (signal.aborted) throw abortReason(signal);
      if (!serverAvailable && isTauriRuntime()) {
        await abortableStep(signal, pluginManager.loadInstalledFromDb());
      }
      const plugin = !serverAvailable && pluginManager.getPlugin(sourceJob.pluginId)
        ? pluginManager.getPluginForExecutor(sourceJob.pluginId, executor ?? "immediate")
        : undefined;
      let sourceAccessStarted = false;
      let sourceAccessDeferred = false;
      const storedContentType = storedChapterContentType(
        normalizeChapterContentType(chapter.contentType),
      );
      const content = await withChapterStorageOperation("Read stored chapter content", () => readStoredChapterContentMirror(chapter.id));
      if (
        !isHtmlLikeChapterContentType(storedContentType) ||
        !content
      ) {
        setDetail(
          translate(
            useAppearanceStore.getState().appLocale,
            "downloads.repair.noStoredMedia",
          ),
        );
        reportProgress(
          { current: progressTotal, total: progressTotal },
          { force: true },
        );
        return;
      }
      const chapterUrl = plugin ? absolutePluginUrl(plugin, sourceJob.chapterPath) : null;
      const baseUrl = plugin
        ? chapterUrl && HTTP_URL_PATTERN.test(chapterUrl) ? chapterUrl : getPluginBaseUrl(plugin)
        : undefined;
      const repairHtml = restoreProtectedRemoteChapterMediaSources(content, baseUrl);
      const pending = await withChapterDownloadWrite(chapter.id, signal, () => markChapterMediaRepairPending(chapter.id));
      if (pending.rowsAffected <= 0) throw missingRepairChapterError(job);
      const novel = await withChapterStorageOperation(
        "Read chapter novel",
        () => getNovelById(chapter.novelId, "committed"),
        { signal },
      );
      if (novel?.name) recordedNovelName = novel.name;
      const storageContext = {
        chapterId: chapter.id,
        chapterName: chapter.name,
        chapterNumber: chapter.chapterNumber,
        chapterPosition: chapter.position,
        novelId: novel?.id ?? chapter.novelId,
        novelName: novel?.name,
        sourceNovelId: novel?.sourceNovelId,
        sourceId: job.pluginId,
      };
      const media = await cacheHtmlChapterMedia({
        fetchMissingMedia: async (file, mediaSignal) => {
          if (serverAvailable) setChapterDownloadPhase?.("server-download");
          const serverAsset = await fetchServerMedia(file, mediaSignal);
          if (serverAsset) return serverAsset;
          if (!plugin || !HTTP_URL_PATTERN.test(file.sourceUrl)) {
            throw new Error(`No source is available to repair media asset: ${file.fileName}`);
          }
          if (!sourceAccessStarted) {
            if (!tryStartChapterSourceAccess({
              start: tryStartSourceAccess,
              ownerPluginId: job.pluginId,
              sourceJob,
              kind: "chapter.repairMedia",
              composed: Boolean(sourceChapter?.compositionSource),
            })) {
              sourceAccessDeferred = true;
              throw new DOMException(TASK_PAUSE_ABORT_MESSAGE, "AbortError");
            }
            setChapterDownloadPhase?.("source-download");
            if (baseUrl && setSourceAccessUrl?.(baseUrl) === false) {
              throw new Error("Chapter source access URL does not match the verification scope.");
            }
            sourceAccessStarted = true;
            serverFallbackAttempted = false;
          }
          return null;
        },
        requireComplete: true,
        baseUrl,
        chapterId: chapter.id,
        chapterName: chapter.name,
        chapterNumber: chapter.chapterNumber ?? String(chapter.position),
        chapterPosition: chapter.position,
        contextUrl: baseUrl,
        sourceAccessUrl: baseUrl,
        html: repairHtml,
        novelId: storageContext.novelId,
        novelName: storageContext.novelName,
        sourceNovelId: storageContext.sourceNovelId,
        onHtmlUpdate: async (partialHtml) => {
          const protectedPartialHtml = protectRemoteChapterMediaForPartialHtml(
            partialHtml,
            baseUrl,
          );
          const partialSaveResult = await withChapterDownloadWrite(chapter.id, signal, () =>
            saveStoredChapterPartialContent(chapter.id, protectedPartialHtml, storedContentType),
          );
          if (partialSaveResult.rowsAffected <= 0) {
            throw missingRepairChapterError(job);
          }
          emitChapterPartialContentUpdate({
            chapterId: chapter.id,
            html: protectedPartialHtml,
          });
        },
        onMediaPatch: (patches) => {
          emitChapterMediaPatchUpdate({
            chapterId: chapter.id,
            patches,
          });
        },
        onProgress: ({ current, total }) => {
          if (current === total) setChapterDownloadPhase?.("local");
          progressTotal = total + 1;
          reportProgress({ current, total: progressTotal });
        },
        requestInit: plugin?.imageRequestInit,
        repair: true,
        scraperExecutor: executor ?? "immediate",
        shouldYield,
        signal,
        sourceId: job.pluginId,
        ...(sourceJob.pluginId !== job.pluginId ? { requestSourceId: sourceJob.pluginId } : {}),
      }).catch((error: unknown) => {
        if (sourceAccessDeferred) return null;
        if (serverAvailable && error instanceof Error && "code" in error && error.code === "chapter-media-incomplete") {
          // Missing server assets are reported after local archive finalization.
          setChapterDownloadPhase?.("server-download");
        }
        throw error;
      }).finally(() => {
        reportProgress.flush();
      });
      if (!media) return;
      if (sourceAccessStarted) confirmSourceAccess?.();
      if (media.mediaFailures.length > 0) {
        throw new ChapterMediaIncompleteError(media.mediaFailures);
      }
      const mediaBytes = media.mediaBytes;
      const saveResult = await withChapterDownloadWrite(chapter.id, signal, () =>
        saveStoredChapterContent(chapter.id, media.html, storedContentType, { mediaBytes }),
      );
      if (saveResult.rowsAffected <= 0) {
        throw missingRepairChapterError(job);
      }
      if (isTauriRuntime()) forgetFailures([job.id]);
      setDetail(
        translate(
          useAppearanceStore.getState().appLocale,
          "downloads.repair.repairedAssets",
          { count: media.storedMediaCount },
        ),
      );
      reportProgress(
        { current: progressTotal, total: progressTotal },
        { force: true },
      );
      };
      return downloadRecovery.run({ job,
        beforeAttempt: async (attemptContext) => {
          if (!serverFallbackAttempted) {
            attemptContext.setChapterDownloadPhase?.("server-lookup");
            fetchServerMedia = createServerChapterMediaFetcher(job, attemptContext.signal);
            try {
              if (await fetchServerMedia.hasServerChapter()) {
                await repair(attemptContext, true);
                return { handled: true, value: undefined };
              }
            } catch (error) {
              const fallbackEligible =
                isFallbackEligibleContentServerError(error, attemptContext.signal) ||
                (!attemptContext.signal.aborted && isChapterMediaIncompleteError(error));
              if (!fallbackEligible) {
                throw error;
              }
              await waitForChapterStorageOperation(job.pluginId, attemptContext.signal);
              const fallbackChapter = await withChapterStorageOperation(
                "Read chapter state",
                () => getChapterById(job.id, "committed"),
                { signal: attemptContext.signal },
              );
              if (!fallbackChapter) throw missingRepairChapterError(job);
              recordedChapter = fallbackChapter;
              if (!await canFallbackChapterDownloadToSource(fallbackChapter, job.pluginId, attemptContext.signal)) {
                throw error;
              }
              serverFallbackAttempted = true;
              sourceChapter = fallbackChapter;
              sourceJob = chapterDownloadSourceJob({ ...job, chapterPath: fallbackChapter.path }, fallbackChapter);
              sourcePluginId = sourceJob.pluginId;
              downloadRecovery.setSource(sourceJob);
              fetchServerMedia = Object.assign(async () => null, { hasServerChapter: async () => false });
              return { handled: false };
            }
          } else {
            fetchServerMedia = Object.assign(async () => null, { hasServerChapter: async () => false });
          }
          await waitForChapterStorageOperation(job.pluginId, attemptContext.signal);
          const chapter = await withChapterStorageOperation(
            "Read chapter state",
            () => getChapterById(job.id, "committed"),
            { signal: attemptContext.signal },
          );
          if (!chapter) throw missingRepairChapterError(job);
          recordedChapter = chapter;
          sourceChapter = chapter;
          if (
            chapter.compositionSource &&
            !isFetchableCompositionSource(chapter.compositionSource) &&
            isTauriRuntime()
          ) {
            await abortableStep(attemptContext.signal, pluginManager.loadInstalledFromDb());
          }
          sourceJob = chapterDownloadSourceJob({ ...job, chapterPath: chapter.path }, chapter);
          sourcePluginId = sourceJob.pluginId;
          downloadRecovery.setSource(sourceJob);
          return { handled: false };
        },
      }, context, attemptContext => repair(attemptContext, false));
    },
  });
  forgetSettledChapterTaskIds(priorSettledTaskIds, handle.id);
  const existingRepair = chapterMediaRepairLatestTask.get(job.id);
  if (existingRepair && !existingRepair.settled && existingRepair.id === handle.id) {
    return handle;
  }
  const repairTracker = { id: handle.id, settled: false };
  chapterMediaRepairLatestTask.set(job.id, repairTracker);
  void handle.promise.then(
    () => {
      repairTracker.settled = true;
      if (chapterMediaRepairLatestTask.get(job.id) === repairTracker) {
        chapterMediaRepairLatestTask.delete(job.id);
      }
      notifyChapterDownloadsSettled();
    },
    error => {
      repairTracker.settled = true;
      const current = taskScheduler.getTaskByDedupeKey(chapterMediaRepairDedupeKey(job.id));
      if (isTaskUserCancelledError(error) && (!current || current.id === handle.id)) {
        try { downloadRecovery.forget([downloadRecoveryKey(job)], true); }
        catch (recoveryError) { taskScheduler.reportDownloadFailure(recoveryError); }
      } else if (
        isTauriRuntime() &&
        !isTaskUserCancelledError(error) &&
        !isAbortError(error) &&
        !isDownloadRecoveryNextProfile(error)
      ) {
        const failureJob: ChapterDownloadJob = {
          id: job.id,
          pluginId: job.pluginId,
          ...(job.pluginName ? { pluginName: job.pluginName } : {}),
          chapterPath: recordedChapter?.path ?? "",
          ...(recordedChapter?.name ? { chapterName: recordedChapter.name } : {}),
          ...(recordedChapter?.chapterNumber ? { chapterNumber: recordedChapter.chapterNumber } : {}),
          ...(recordedChapter?.contentType ? { contentType: normalizeChapterContentType(recordedChapter.contentType) } : {}),
          ...(job.novelId !== undefined || recordedChapter?.novelId !== undefined
            ? { novelId: job.novelId ?? recordedChapter?.novelId }
            : {}),
          ...(recordedNovelName ? { novelName: recordedNovelName } : {}),
          repairMedia: true,
          title: job.title,
        };
        void queueBackendChapterDownloadMutation("record failed chapter media repair", async () => {
          if (chapterMediaRepairLatestTask.get(job.id) !== repairTracker) return;
          await recordFailedChapterDownloadAttempt(failureJob, error, Date.now(), sourcePluginId);
        });
      }
      notifyChapterDownloadsSettled();
    },
  );
  return handle;
}

export function enqueueChapterDownloadBatch({
  jobs,
  materializeAllTasks = false,
  persist = true,
  removeBackendQueuedJobsOnCancel = false,
  title,
  total: requestedTotal,
  windowSize: requestedWindowSize,
}: ChapterDownloadBatchJob): ChapterDownloadBatchHandle {
  if (persist) {
    const intercepted = interceptChapterDownloadBatch({ jobs, title, total: requestedTotal, materializeAllTasks, persist, removeBackendQueuedJobsOnCancel, windowSize: requestedWindowSize });
    if (intercepted) return intercepted;
  }
  const batchId = makeChapterDownloadBatchId();
  const recoveryPolicy = persist ? getDownloadRecoveryPolicy() : undefined;
  const rawBatchJobs = Array.isArray(jobs) ? jobs : null;
  const batchJobs = persist && rawBatchJobs
    ? rawBatchJobs.filter((job) => !isInterceptedChapterDownloadQueued(job.id))
    : rawBatchJobs;
  if (persist && batchJobs && batchJobs.length === 0) {
    return {
      id: batchId,
      materialized: Promise.resolve(),
      promise: Promise.resolve({ cancelled: 0, failed: 0, succeeded: 0, total: 0 }),
    };
  }
  const effectiveJobs = batchJobs ?? jobs;
  if (!persist && batchJobs && batchJobs.length > 0) {
    downloadRecovery.restore(batchJobs);
  }
  const total = normalizeChapterDownloadBatchTotal(
    effectiveJobs,
    batchJobs && rawBatchJobs && batchJobs.length !== rawBatchJobs.length
      ? batchJobs.length
      : requestedTotal,
  );
  const windowSize = normalizeChapterDownloadBatchWindowSize(
    requestedWindowSize,
  );
  const backendQueueWrite = persist && batchJobs
    ? queueChapterDownloadJobs(batchJobs, batchId)
    : undefined;
  if (!persist && removeBackendQueuedJobsOnCancel && batchJobs && isTauriRuntime()) {
    const write = Promise.resolve();
    for (const job of batchJobs) {
      const status = getChapterDownloadStatus(job.id);
      if (status?.kind !== "queued" && status?.kind !== "running" &&
        !pendingBackendChapterDownloadJobsById.has(job.id)) {
        backendChapterDownloadRegistrations.set(job.id, { ownerId: batchId, sourceId: job.pluginId, write });
      }
    }
  }
  const persistMaterializedJobs = persist && !batchJobs;
  const waitForBatchQueue = persist && Boolean(batchJobs);
  const state: ChapterDownloadBatchState = {
    cancelRequested: false,
    cancelledChapterIds: new Set(),
    cancelled: 0,
    cancelledUnmaterialized: 0,
    failed: 0,
    materializedChapterIds: new Set(),
    queuedChapterIds: new Set(
      persist || removeBackendQueuedJobsOnCancel
        ? (batchJobs?.map((job) => job.id) ?? [])
        : [],
    ),
    settledChapterIds: new Set(),
    succeeded: 0,
    total,
  };
  chapterDownloadBatchStates.set(batchId, state);
  emitChapterDownloadBatchProgress(batchId, state, true);
  const materializedTaskCompletions: Promise<void>[] = [];
  const localWorkScans = new Map<number, Promise<void>>();

  /** Registers one job with the scheduler and returns its settlement, or null when it was not registered. */
  const materializeJob = (job: ChapterDownloadJob): Promise<void> | null => {
    if (chapterDownloadBatchStates.get(batchId)?.cancelRequested) {
      settleChapterDownloadBatchJob(batchId, job.id, "cancelled");
      return null;
    }
    if (persist && isInterceptedChapterDownloadQueued(job.id)) {
      settleChapterDownloadBatchJob(batchId, job.id, "cancelled");
      return null;
    }
    chapterDownloadBatchStates
      .get(batchId)
      ?.materializedChapterIds.add(job.id);
    if (chapterDownloadBatchStates.get(batchId)?.cancelledChapterIds.has(job.id)) {
      settleChapterDownloadBatchJob(batchId, job.id, "cancelled");
      return null;
    }
    try {
      const handle = enqueueChapterDownloadForExecutor(
        {
          ...job,
          batchId,
          batchTitle: title,
        },
        {
          persistBeforeStart: persistMaterializedJobs,
          waitForBackendQueue: waitForBatchQueue || persistMaterializedJobs,
          backendQueueWrite,
          localWorkScans,
          recoveryPolicy,
        },
      );
      return handle.promise.then(
        () => {
          settleChapterDownloadBatchJob(batchId, job.id, "succeeded");
        },
        (error: unknown) => {
          settleChapterDownloadBatchJob(
            batchId,
            job.id,
            isAbortError(error) || isDownloadQueueOwnershipConflictError(error)
              ? "cancelled"
              : "failed",
          );
        },
      );
    } catch (error) {
      settleChapterDownloadBatchJob(
        batchId,
        job.id,
        isAbortError(error) || isDownloadQueueOwnershipConflictError(error)
          ? "cancelled"
          : "failed",
      );
      return null;
    }
  };

  // A known job list registers every task in one scheduler batch: one drain and one
  // snapshot publication, so queue views show the whole request at once. Source
  // concurrency, priority and cooldowns still apply when the scheduler dispatches.
  const tasksMaterialized = materializeAllTasks && batchJobs
    ? Promise.resolve(taskScheduler.batch(() => {
      for (const job of batchJobs) {
        const completion = materializeJob(job);
        if (completion) materializedTaskCompletions.push(completion);
      }
    }))
    : runBoundedTaskBatch({
      items: effectiveJobs,
      windowSize,
      materializeBatch: taskScheduler.batch.bind(taskScheduler),
      shouldContinue: () =>
        !chapterDownloadBatchStates.get(batchId)?.cancelRequested,
      materialize: async (job) => {
        const completion = materializeJob(job);
        if (!completion) return;
        if (materializeAllTasks) {
          materializedTaskCompletions.push(completion);
        } else {
          await completion;
        }
      },
    });
  const materialized = backendQueueWrite
    ? Promise.all([tasksMaterialized, backendQueueWrite]).then(() => undefined)
    : tasksMaterialized;
  void materialized.catch(() => undefined);
  const promise = tasksMaterialized
    .then(() => Promise.all(materializedTaskCompletions))
    .then(() => {
      const state = chapterDownloadBatchStates.get(batchId);
      const result = state
        ? {
            cancelled: chapterDownloadBatchCancelledCount(state),
            failed: state.failed,
            succeeded: state.succeeded,
            total: state.total,
          }
        : { cancelled: 0, failed: 0, succeeded: 0, total };
      if (result.failed > 0) {
        throw new Error(`${result.failed} chapter downloads failed.`);
      }
      return result;
    })
    .finally(() => {
      const state = chapterDownloadBatchStates.get(batchId);
      chapterDownloadBatchStates.delete(batchId);
      if (state) emitChapterDownloadBatchProgress(batchId, state, false);
      emitChapterDownloadBatchSettled(batchId);
    });

  return { id: batchId, materialized, promise };
}

/**
 * Promotes already-queued chapter downloads in the scheduler to a higher priority
 * (moving them to the front of their queue in order) without preempting running work.
 * Returns the chapter IDs that are already running or queued in the scheduler.
 */
export function promoteQueuedChapterDownloads(
  chapterIds: readonly number[],
  priority: TaskPriority,
): Set<number> {
  const activeInScheduler = new Set<number>();
  if (chapterIds.length === 0) return activeInScheduler;
  taskScheduler.batch(() => {
    for (const chapterId of chapterIds) {
      const key = chapterDownloadDedupeKey(chapterId);
      const task = taskScheduler.getTaskByDedupeKey(key);
      if (!task || (task.status !== "queued" && task.status !== "running")) continue;
      activeInScheduler.add(chapterId);
      if (task.status === "queued") {
        taskScheduler.promoteTaskPriority(key, priority, { yieldRunning: false });
      }
    }
  });
  return activeInScheduler;
}

/** Cancel only selected materialized jobs, including tasks outside the UI snapshot. */
export async function cancelChapterDownloadTasks(chapterIds: readonly number[]): Promise<void> {
  const taskIds: string[] = [];
  taskScheduler.batch(() => {
    for (const chapterId of chapterIds) {
      for (const key of [chapterDownloadDedupeKey(chapterId), chapterMediaRepairDedupeKey(chapterId)]) {
        const task = taskScheduler.getTaskByDedupeKey(key);
        if (task && (task.status === "queued" || task.status === "running")) {
          taskIds.push(task.id);
          taskScheduler.cancel(task.id);
        }
      }
    }
  });
  await Promise.all(taskIds.map(id => taskScheduler.waitForSourceTaskSettlement(id)));
}

export function getChapterDownloadStatus(
  chapterId: number,
): ChapterDownloadStatus | undefined {
  const task = taskScheduler.getTaskByDedupeKey(
    chapterDownloadDedupeKey(chapterId),
  );
  return task ? (statusFromTask(task) ?? undefined) : undefined;
}

/** Includes reserved batch jobs before their tasks or database rows exist. */
export function isChapterDownloadQueued(chapterId: number): boolean {
  if (isInterceptedChapterDownloadQueued(chapterId)) return true;
  if (pendingBackendChapterDownloadJobsById.has(chapterId)) return true;
  for (const state of chapterDownloadBatchStates.values()) {
    if (
      !state.cancelRequested &&
      !state.cancelledChapterIds.has(chapterId) &&
      !state.settledChapterIds.has(chapterId) &&
      state.queuedChapterIds.has(chapterId)
    ) {
      return true;
    }
  }
  return [
    chapterDownloadDedupeKey(chapterId),
    chapterMediaRepairDedupeKey(chapterId),
  ].some((key) => {
    const task = taskScheduler.getTaskByDedupeKey(key);
    return task?.status === "queued" || task?.status === "running";
  });
}

export function getChapterMediaRepairStatus(
  chapterId: number,
): ChapterDownloadStatus | undefined {
  const task = taskScheduler.getTaskByDedupeKey(
    chapterMediaRepairDedupeKey(chapterId),
  );
  return task ? (statusFromTask(task) ?? undefined) : undefined;
}

export function listChapterDownloadStatuses(): ReadonlyMap<
  number,
  ChapterDownloadStatus
> {
  const statuses = new Map<number, ChapterDownloadStatus>();

  for (const task of taskScheduler.getSnapshot().records) {
    const event = eventFromTask(task);
    if (event) statuses.set(event.job.id, event.status);
  }

  return statuses;
}

export function subscribeChapterDownloads(
  listener: (event: ChapterDownloadEvent) => void,
): () => void {
  return taskScheduler.subscribeEvents((event: TaskEvent) => {
    const chapterEvent = eventFromTask(event.task);
    if (chapterEvent) listener(chapterEvent);
  });
}

export function subscribeChapterMediaRepairs(
  listener: (event: ChapterMediaRepairEvent) => void,
): () => void {
  return taskScheduler.subscribeEvents((event: TaskEvent) => {
    const repairEvent = mediaRepairEventFromTask(event.task);
    if (repairEvent) listener(repairEvent);
  });
}

export function subscribeChapterDownloadBatchesSettled(
  listener: (batchId: string) => void,
): () => void {
  chapterDownloadBatchSettledListeners.add(listener);
  return () => {
    chapterDownloadBatchSettledListeners.delete(listener);
  };
}

export function subscribeChapterPartialContentUpdates(
  listener: (event: ChapterPartialContentEvent) => void,
): () => void {
  chapterPartialContentListeners.add(listener);
  return () => {
    chapterPartialContentListeners.delete(listener);
  };
}

export function subscribeChapterMediaPatches(
  listener: (event: ChapterMediaPatchEvent) => void,
): () => void {
  chapterMediaPatchListeners.add(listener);
  return () => {
    chapterMediaPatchListeners.delete(listener);
  };
}

async function pendingBackendChapterDownloadJobs(filters?: {
  excludedPluginIds?: readonly string[];
  excludedChapterIds?: readonly number[];
}): Promise<
  BackendChapterDownloadLease
> {
  await waitForChapterDownloadQueueMutations();
  const jobs = await leaseBackendChapterDownloadJobs(undefined, filters);
  if (jobs.length === 0) {
    return { leased: 0, pendingJobs: [] };
  }

  const existingChapterIds = new Set(
    await listExistingChapterIds(jobs.map((job) => job.id)),
  );
  const pendingJobs: ChapterDownloadJob[] = [];
  const completedChapterIds: number[] = [];
  for (const job of jobs) {
    if (existingChapterIds.has(job.id)) {
      pendingJobs.push(job);
    } else {
      completedChapterIds.push(job.id);
    }
  }
  if (completedChapterIds.length > 0) {
    await removeBackendChapterDownloadJobs(completedChapterIds);
    downloadRecovery.forget(completedChapterIds.map((id) => downloadRecoveryKey({ id })), true);
  }
  return { leased: jobs.length, pendingJobs };
}

function tryPruneDownloadRecovery(): void {
  if (!ordinaryChapterDownloadQueueFullyRestored) return;
  const vpnState = getInterceptedDownloadRecoveryState();
  if (vpnState === null) return;
  const activeKeys = new Set<string>(vpnState?.keys);
  const activeSourceIds = new Set<string>(vpnState?.sourceIds);
  for (const job of pendingBackendChapterDownloadJobsById.values()) {
    activeKeys.add(downloadRecoveryKey(job));
    activeSourceIds.add(job.pluginId);
  }
  for (const [id, registration] of backendChapterDownloadRegistrations) {
    activeKeys.add(downloadRecoveryKey({ id }));
    activeSourceIds.add(registration.sourceId);
  }
  for (const state of chapterDownloadBatchStates.values()) {
    if (state.cancelRequested) continue;
    for (const id of state.queuedChapterIds) {
      if (!state.cancelledChapterIds.has(id) && !state.settledChapterIds.has(id)) {
        activeKeys.add(downloadRecoveryKey({ id }));
      }
    }
  }
  for (const id of ordinaryChapterDownloadHandles.keys()) {
    activeKeys.add(downloadRecoveryKey({ id }));
    const task = taskScheduler.getTaskByDedupeKey?.(chapterDownloadDedupeKey(id));
    if (task?.source?.id) activeSourceIds.add(task.source.id);
  }
  for (const [id, tracker] of chapterMediaRepairLatestTask) {
    if (tracker.settled) continue;
    activeKeys.add(downloadRecoveryKey({ id }));
    const task = taskScheduler.getTaskByDedupeKey?.(chapterMediaRepairDedupeKey(id));
    if (task?.source?.id) activeSourceIds.add(task.source.id);
  }
  try {
    downloadRecovery.prune(activeKeys, activeSourceIds);
  } catch (error) {
    console.warn("[chapter-download] failed to prune stale download recovery state:", error);
  }
}

setDownloadRecoveryReconciler(tryPruneDownloadRecovery);

async function runBackendChapterDownloadExecutor(onRestored: () => void): Promise<void> {
  const restoredChapterIds = new Set<number>();
  const activeRestorePromises = new Set<Promise<void>>();
  let restoredNotified = false;
  const markRestored = () => {
    if (restoredNotified) return;
    restoredNotified = true;
    onRestored();
  };

  for (;;) {
    const blocked = getBlockedChapterStorageSources();
    if (!blocked.all && blocked.sourceIds.size === 0 && activeRestorePromises.size === 0 && restoredChapterIds.size === 0) {
      const { leased, restoreHandle } =
        await runExclusiveChapterStorageOperation(
          { kind: "all" },
          undefined,
          async () => {
            const cancelledChapterIds = new Set<number>();
            backendChapterDownloadRestorations.add(cancelledChapterIds);
            try {
              const { leased, pendingJobs } = await pendingBackendChapterDownloadJobs();
              const jobs = pendingJobs.filter((job) => !cancelledChapterIds.has(job.id));
              if (jobs.length === 0) {
                return { leased, restoreHandle: null };
              }
              return {
                leased,
                restoreHandle: enqueueChapterDownloadBatch({
                  jobs: jobs.map((job) => ({ ...job, priority: "background" })),
                  materializeAllTasks: true,
                  persist: false,
                  removeBackendQueuedJobsOnCancel: true,
                  title: "Queued chapter downloads",
                  total: jobs.length,
                }),
              };
            } finally {
              backendChapterDownloadRestorations.delete(cancelledChapterIds);
            }
          },
        );
      await restoreHandle?.materialized;
      ordinaryChapterDownloadQueueFullyRestored = true;
      tryPruneDownloadRecovery();
      markRestored();
      if (!restoreHandle) {
        if (leased === 0) return;
        continue;
      }
      try {
        await restoreHandle.promise;
      } catch (error) {
        console.warn("[chapter-download] queued downloads failed:", error);
        return;
      }
      continue;
    }

    if (blocked.all) {
      await waitForAllChapterStorageOperations();
      continue;
    }

    await waitForChapterDownloadQueueMutations();
    const leasedJobs = await leaseBackendChapterDownloadJobs(undefined, {
      ...(blocked.sourceIds.size > 0 ? { excludedPluginIds: [...blocked.sourceIds] } : {}),
      ...(restoredChapterIds.size > 0 ? { excludedChapterIds: [...restoredChapterIds] } : {}),
    });

    if (leasedJobs.length > 0) {
      const sourceIds = [...new Set(leasedJobs.map((job) => job.pluginId))];
      const restoreHandle = await runExclusiveChapterStorageOperation(
        { kind: "sources", sourceIds },
        undefined,
        async () => {
          const cancelledChapterIds = new Set<number>();
          backendChapterDownloadRestorations.add(cancelledChapterIds);
          try {
            const existingChapterIds = new Set(
              await listExistingChapterIds(leasedJobs.map((job) => job.id)),
            );
            const jobs: ChapterDownloadJob[] = [];
            const completedChapterIds: number[] = [];
            for (const job of leasedJobs) {
              if (!existingChapterIds.has(job.id)) {
                completedChapterIds.push(job.id);
              } else if (!cancelledChapterIds.has(job.id)) {
                jobs.push({ ...job, priority: "background" });
              }
            }
            if (completedChapterIds.length > 0) {
              await removeBackendChapterDownloadJobs(completedChapterIds);
              downloadRecovery.forget(completedChapterIds.map((id) => downloadRecoveryKey({ id })), true);
            }
            if (jobs.length === 0) {
              return null;
            }
            for (const job of jobs) {
              restoredChapterIds.add(job.id);
            }
            return enqueueChapterDownloadBatch({
              jobs,
              materializeAllTasks: true,
              persist: false,
              removeBackendQueuedJobsOnCancel: true,
              title: "Queued chapter downloads",
              total: jobs.length,
            });
          } finally {
            backendChapterDownloadRestorations.delete(cancelledChapterIds);
          }
        },
      );
      if (restoreHandle) {
        await restoreHandle.materialized;
        const tracked = restoreHandle.promise
          .then(
            () => undefined,
            (error) => {
              console.warn("[chapter-download] queued downloads failed:", error);
            },
          )
          .finally(() => {
            activeRestorePromises.delete(tracked);
          });
        activeRestorePromises.add(tracked);
      }
    }

    const nextBlocked = getBlockedChapterStorageSources();
    if (nextBlocked.all) {
      if (leasedJobs.length > 0) markRestored();
      await waitForAllChapterStorageOperations();
      continue;
    }
    markRestored();
    if (nextBlocked.sourceIds.size > 0) {
      const waitController = new AbortController();
      try {
        await Promise.race(
          [...nextBlocked.sourceIds].map((sourceId) =>
            waitForChapterStorageOperation(sourceId, waitController.signal).catch(
              (error) => {
                if (!isAbortError(error)) throw error;
              },
            ),
          ),
        );
      } finally {
        waitController.abort();
      }
      continue;
    }
    if (leasedJobs.length === 0) {
      ordinaryChapterDownloadQueueFullyRestored = true;
      tryPruneDownloadRecovery();
      if (activeRestorePromises.size === 0) return;
      await Promise.race([...activeRestorePromises]);
    }
  }
}

export function waitForChapterDownloadQueueRestoration(): Promise<void> {
  return chapterDownloadQueueRestoration;
}

export function startChapterDownloadQueueExecutor(
  onError?: (error: unknown) => void,
): void {
  if (chapterDownloadQueueExecutorStarted || !isTauriRuntime()) return;
  chapterDownloadQueueExecutorStarted = true;
  ordinaryChapterDownloadQueueFullyRestored = false;

  let onRestored!: () => void;
  chapterDownloadQueueRestoration = new Promise<void>((resolve) => { onRestored = resolve; });
  void restoreChapterDownloadFailureStops().then(() => runBackendChapterDownloadExecutor(onRestored)).catch((error) => {
    onRestored();
    chapterDownloadQueueExecutorStarted = false;
    taskScheduler.reportDownloadFailure(new ChapterStorageError("Restore chapter download queue", error));
    console.warn("[chapter-download] failed to run download queue:", error);
    onError?.(error);
  });
}

/** Restores preserved queued jobs before lifting a user-acknowledged failure stop. */
export async function resumeChapterDownloadQueueAfterFailure(sourceId?: string): Promise<boolean> {
  startChapterDownloadQueueExecutor();
  await waitForChapterDownloadQueueRestoration();
  if (isTauriRuntime() && !chapterDownloadQueueExecutorStarted) return false;
  taskScheduler.resumeSourceQueue(sourceId);
  return true;
}
