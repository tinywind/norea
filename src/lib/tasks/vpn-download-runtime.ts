import { translate } from "../../i18n";
import { useAppearanceStore } from "../../store/appearance";
import { listChaptersByNovel } from "../../db/queries/chapter";
import {
  cancelPendingVpnDownloadBatch, cancelPendingVpnDownloadJobs,
  enqueuePendingVpnDownloadJobs, listPendingVpnDownloadJobs,
  setPendingVpnDownloadJobsPaused,
} from "../../db/queries/chapter-download-queue";
import {
  cancelVpnDownloadPlan, cancelVpnDownloadRange as cancelStoredRange, createVpnDownloadPlan,
  getVpnDownloadRangeJobs, listVpnDownloadPlans,
  settleVpnDownloadChapter, updateVpnDownloadPlan,
} from "../../db/queries/vpn-download-plans";
import { listVpnDownloadProfileIssues, recordVpnDownloadProfileIssue, reallowVpnDownloadProfile } from "../../db/queries/vpn-download-profile-issues";
import { cancelSourceAccessWait } from "./source-access-coordinator";
import { usePluginVpnStore } from "../../store/plugin-vpn";
import { useVpnDownloadStore } from "../../store/vpn-download";
import { useSiteBrowserStore } from "../../store/site-browser";
import { downloadRecovery, downloadRecoveryKey, type DownloadRecoveryJob } from "./download-recovery";
import { androidCloseVpnDownloadWorker, androidConfigureVpnDownloadWorker, androidShowVpnDownloadWorker } from "../android-scraper";
import { describeError } from "../errors";
import { isAbortError } from "../abort";
import { ChapterStorageError, isChapterStorageError, waitForTransientDatabaseRetry } from "../chapter-storage-error";
import { tryDownloadServerChapter } from "../content-sync/novel-source";
import { getChapterDownloadFailure } from "../../db/queries/chapter-download-failure";
import { excludeChaptersFromDownloadGoals } from "../../db/queries/novel-download-goal";
import { pluginManager } from "../plugins/manager";
import { releaseVpnDownloadPlanLocalWorkScans } from "./chapter-download";
import { isNetworkOnline, useNetworkStore } from "../network";
import { getPluginVpnStatus, isPluginVpnRecoveryStopped, loadPluginVpnFinderServers, PLUGIN_VPN_PROFILE_RELEASED_EVENT } from "../plugin-vpn";
import { listAutomaticPluginVpnProfiles, recordAutomaticPluginVpnProfileResult, testAutomaticPluginVpnCandidate } from "../plugin-vpn/automatic";
import { connectPluginVpnDownloadWorker, disconnectPluginVpnDownloadWorker, getPluginVpnDownloadGenerationFloor, stopPluginVpnDownloadWorkers, type PluginVpnDownloadWorkerStatus } from "../plugin-vpn/download-workers";
import { isPluginVpnUnavailableError, PluginVpnUnavailableError } from "../plugin-vpn/traffic";
import { listSavedPluginVpnProfiles, SAVED_PLUGIN_VPN_PROFILES_CHANGED_EVENT } from "../plugin-vpn/profiles";
import { isAndroidRuntime, isTauriRuntime } from "../tauri-runtime";
import {
  installChapterDownloadBatchInterceptor,
  notifyInterceptedDownloadRecoveryRestored,
} from "./chapter-download-batch-interceptor";
import { cancelChapterDownloadRequest, getChapterDownloadRequestSnapshot, subscribeChapterDownloadRequests } from "./chapter-download-requests";
import { beginChapterDownloadVpnHandover, cancelChapterDownloadTasks, discardQueuedChapterDownloads, enqueueVpnDownloadChapter, publishVpnDownloadBatchProgress, type ChapterDownloadVpnHandover, type ChapterDownloadBatchHandle, type ChapterDownloadBatchJob, type ChapterDownloadBatchResult, type ChapterDownloadJob } from "./chapter-download";
import { forgetChapterDownloadFailures, recordFailedChapterDownloadAttempt } from "./chapter-download-failures";
import { taskScheduler } from "./scheduler";
import type { TaskHandle } from "./task-types";
import { isVpnDownloadFailureHeld, VpnDownloadCoordinator, type VpnDownloadRuntime } from "./vpn-download-coordinator";
import type { VpnDownloadDraftWork, VpnDownloadHandoverWork, VpnDownloadRuntimeSnapshot } from "./vpn-download-drafts";
import { planVpnDownloadRanges, vpnDownloadChunkCount, type VpnDownloadRangeAssignment } from "./vpn-download-ranges";
import type {
  VpnDownloadLaunchOptions, VpnDownloadPlan, VpnDownloadProfile, VpnDownloadProfileCandidate, VpnDownloadRangeState,
  VpnDownloadRangeTarget, VpnDownloadRunSnapshot, VpnDownloadWorkerRef,
} from "./vpn-download-types";
import { MAX_VPN_DOWNLOAD_WORKERS } from "./vpn-download-types";
import { registerVpnDownloadWorkerContext, vpnDownloadExecutor } from "./vpn-worker-context";

interface PendingBatch {
  id: string;
  total: number;
  cancelled: number;
  materializing: boolean;
  draftIds: Set<string>;
  planIds: Set<string>;
  planResults: Map<string, ChapterDownloadBatchResult>;
  resolve: (result: ChapterDownloadBatchResult) => void;
  reject: (error: unknown) => void;
  runBatchId: string;
  jobs: ChapterDownloadJob[];
  handle?: ChapterDownloadBatchHandle;
  cancelRequested: boolean;
  persistence: Promise<void>;
  cancellation?: Promise<void>;
}

interface PendingDraft {
  work: VpnDownloadDraftWork;
  jobs: ChapterDownloadJob[];
  starting: false | "profiles" | "publishing";
  planId?: string;
  cancelling?: Promise<void>;
  preparation?: Promise<void>;
}

interface WorkerSession {
  planId: string;
  worker: VpnDownloadWorkerRef;
  sourceId: string;
  profileId: string;
  profileHash: string;
  sharedProfile: boolean;
  browserStarted: boolean;
  unregister?: () => void;
  closing?: Promise<void>;
}

interface ActiveRun {
  id: string;
  options: VpnDownloadLaunchOptions;
  status: VpnDownloadRunSnapshot["status"];
  handover?: ChapterDownloadVpnHandover;
  handoverReady?: Promise<ChapterDownloadVpnHandover>;
  originalPlanIds: Set<string>;
  transfers: Set<Promise<void>>;
  receivedWork: boolean;
  resumeRangeIds: Set<string>;
  waitingHandover: Map<number, ChapterDownloadJob>;
  cancellation?: Promise<void>;
}

const batches = new Map<string, PendingBatch>();
const drafts = new Map<string, PendingDraft>();
const sessions = new Map<string, WorkerSession>();
const ownedUnfinishedChapterIds = new Set<number>();
const listeners = new Set<() => void>();
const chapterObservers = new Map<string, () => void>();
const pausedWorks = new Set<string>();
let reservedProfiles: string[] = [];
let automaticStopEpoch = 0;
let deviceRestore: symbol | undefined;
let initialization: Promise<void> | undefined;
let vpnRuntimeRestored = false;
let activeRun: ActiveRun | undefined;
let snapshot: VpnDownloadRuntimeSnapshot = {
  drafts: [], plans: [], loading: true, error: null,
  capabilities: { supported: false, parallelSupported: false, maxWorkers: 0 }, chapterLabels: {},
};

function publish(update: Partial<VpnDownloadRuntimeSnapshot> = {}): void {
  const plans = coordinator.getPlans();
  const currentSessions = [...sessions.values()];
  ownedUnfinishedChapterIds.clear();
  for (const draft of drafts.values()) for (const job of draft.jobs) ownedUnfinishedChapterIds.add(job.id);
  for (const plan of plans) for (const range of plan.ranges) {
    if (range.phase !== "cancelled") {
      for (let index = range.checkpoint; index < range.selectedChapterIds.length; index++) {
        ownedUnfinishedChapterIds.add(range.selectedChapterIds[index]!);
      }
    }
  }
  const handover = new Map<string, VpnDownloadHandoverWork>();
  for (const job of activeRun?.waitingHandover.values() ?? []) {
    ownedUnfinishedChapterIds.add(job.id);
    const id = JSON.stringify([job.pluginId, job.novelId]);
    const work = handover.get(id) ?? { id, pluginId: job.pluginId, novelId: job.novelId!, title: job.novelName ?? job.title, chapterIds: [] };
    handover.set(id, { ...work, chapterIds: [...work.chapterIds, job.id], userPaused: pausedWorks.has(id) });
  }
  snapshot = { ...snapshot, ...update, drafts: [...drafts.values()].map(draft => draft.work), plans,
    run: activeRun ? { id: activeRun.id, ...activeRun.options, status: activeRun.status,
      activeWorkers: currentSessions.filter(session => !session.closing && session.unregister).length,
      connectingWorkers: currentSessions.filter(session => !session.closing && !session.unregister).length,
      closingWorkers: currentSessions.filter(session => session.closing).length } : null,
    ownedChapterIds: [...ownedUnfinishedChapterIds], handover: [...handover.values()],
  };
  for (const listener of listeners) listener();
}

function report(error: unknown): void { publish({ error: describeError(error) }); }

/**
 * VPN Gate list refreshes for discovery happen at most every 6 hours, or every 10 minutes while no server is eligible.
 * Failed candidates stay suppressed across refreshes until the full list has been scanned and their cooldown expires.
 */
const FINDER_REFRESH_MS = 6 * 60 * 60 * 1000;
const EMPTY_POOL_REFRESH_MS = 10 * 60 * 1000;
const FAILED_CANDIDATE_COOLDOWN_MS = 60 * 60 * 1000;
const MAX_CANDIDATES_PER_DISCOVERY = 12;
let finderRefreshedAt = 0;
const failedCandidateIds = new Map<string, number>();
const failedCandidateEndpoints = new Map<string, number>();
const inFlightCandidateIds = new Set<string>();

function candidateEndpointKey(candidate: Pick<VpnDownloadProfileCandidate, "ip" | "protocol">): string {
  return candidate.protocol ? `${candidate.ip}:${candidate.protocol}` : candidate.ip;
}

function pruneFailedCandidates(now: number): void {
  for (const [id, failedAt] of failedCandidateIds) {
    if (now - failedAt >= FINDER_REFRESH_MS) failedCandidateIds.delete(id);
  }
  for (const [endpoint, failedAt] of failedCandidateEndpoints) {
    if (now - failedAt >= FINDER_REFRESH_MS) failedCandidateEndpoints.delete(endpoint);
  }
}

function candidateFailureTimestamp(candidate: Pick<VpnDownloadProfileCandidate, "candidateId" | "ip" | "protocol">): number | undefined {
  const byId = failedCandidateIds.get(candidate.candidateId);
  const byEndpoint = failedCandidateEndpoints.get(candidateEndpointKey(candidate));
  if (byId === undefined) return byEndpoint;
  if (byEndpoint === undefined) return byId;
  return Math.max(byId, byEndpoint);
}

async function availableProfiles(): Promise<readonly VpnDownloadProfile[]> {
  const automaticEnabled = useVpnDownloadStore.getState().useTestedServers;
  const [vault, status, automatic] = await Promise.all([
    listSavedPluginVpnProfiles(), getPluginVpnStatus(), automaticEnabled ? listAutomaticPluginVpnProfiles() : Promise.resolve([]),
  ]);
  if (vault.cleanupError) throw new Error(vault.cleanupError);
  const profiles: VpnDownloadProfile[] = [
    ...vault.profiles,
    ...automatic.map(({ id, ip, protocol, hash, score }) => ({ id, ip, protocol, hash, score, automatic: true })),
  ];
  // Native leases refuse the foreground profile while its connection is requested, including the disabled reconnect backoff;
  // stopped recovery releases it.
  const requested = usePluginVpnStore.getState().enabled && !isPluginVpnRecoveryStopped();
  const foreground = status.phase !== "disabled" || requested ? status.profile : null;
  reservedProfiles = foreground
    ? profiles.filter(profile => profile.hash === foreground.hash || profile.ip === foreground.remoteHost).map(profile => profile.id) : [];
  return profiles;
}

async function findProfileCandidates(
  { poolEmpty, excludedIps }: { poolEmpty: boolean; excludedIps?: ReadonlySet<string> },
): Promise<readonly VpnDownloadProfileCandidate[]> {
  if (!useVpnDownloadStore.getState().useTestedServers || !snapshot.capabilities.supported || !isNetworkOnline()) return [];
  const age = Date.now() - finderRefreshedAt;
  const refresh = age >= FINDER_REFRESH_MS || poolEmpty && age >= EMPTY_POOL_REFRESH_MS;
  try {
    const [servers, known] = await Promise.all([loadPluginVpnFinderServers(refresh), availableProfiles()]);
    const now = Date.now();
    if (refresh) finderRefreshedAt = now;
    pruneFailedCandidates(now);
    const knownIps = new Set(known.map(profile => profile.ip));
    const eligible = servers
      .filter(server => !inFlightCandidateIds.has(server.candidateId) && !knownIps.has(server.ip) && !excludedIps?.has(server.ip))
      .sort((left, right) => right.score - left.score);
    const untested = eligible.filter(server => candidateFailureTimestamp(server) === undefined);
    const selected = untested.length > 0
      ? untested.slice(0, MAX_CANDIDATES_PER_DISCOVERY)
      : eligible
        .filter(server => now - (candidateFailureTimestamp(server) ?? now) >= FAILED_CANDIDATE_COOLDOWN_MS)
        .sort((left, right) => (candidateFailureTimestamp(left) ?? 0) - (candidateFailureTimestamp(right) ?? 0) || right.score - left.score)
        .slice(0, MAX_CANDIDATES_PER_DISCOVERY);
    return selected.map(({ candidateId, ip, score, protocol }) =>
      protocol ? { candidateId, ip, score, protocol } : { candidateId, ip, score });
  } catch (error) { report(error); throw error; }
}

async function testProfileCandidate(candidate: VpnDownloadProfileCandidate, signal: AbortSignal): Promise<boolean> {
  inFlightCandidateIds.add(candidate.candidateId);
  try {
    const passed = await testAutomaticPluginVpnCandidate(candidate.candidateId, signal);
    if (!signal.aborted) {
      const endpoint = candidateEndpointKey(candidate);
      if (passed) {
        failedCandidateIds.delete(candidate.candidateId);
        failedCandidateEndpoints.delete(endpoint);
      } else {
        const failedAt = Date.now();
        failedCandidateIds.set(candidate.candidateId, failedAt);
        failedCandidateEndpoints.set(endpoint, failedAt);
      }
    }
    return passed;
  } catch (error) {
    if (signal.aborted) {
      if (!isAbortError(error)) throw error;
      return false;
    }
    report(error);
    throw error;
  } finally {
    inFlightCandidateIds.delete(candidate.candidateId);
  }
}

async function disconnectWorker(worker: VpnDownloadWorkerRef): Promise<void> {
  const executor = vpnDownloadExecutor(worker);
  const session = sessions.get(executor);
  if (!session) { await disconnectPluginVpnDownloadWorker(worker); return; }
  session.closing ??= Promise.all([
    session.browserStarted ? androidCloseVpnDownloadWorker(worker, session.sourceId) : Promise.resolve(),
    disconnectPluginVpnDownloadWorker(worker),
  ]).then(() => {
    session.unregister?.();
    pluginManager.releaseExecutorRuntimes(executor);
    if (sessions.get(executor) === session) sessions.delete(executor);
    syncBatches();
    retryPendingDrafts();
  });
  const closing = session.closing;
  publish();
  try { await closing; } catch (error) {
    if (session.closing === closing) session.closing = undefined;
    throw error;
  }
}

const RECOVERED_CHAPTER_PATH_PREFIX = "norea-folder:";
const VPN_PLAN_VALIDATION_ERROR =
  /^(?:A selected chapter is missing from its source work catalog\.|A new VPN download plan must start at revision zero\.|A VPN download plan requires at least one selected chapter\.|Invalid VPN download |VPN (?:jobs (?:must cover|contain)|range (?:contains|must preserve|is reversed)|ranges are not in canonical catalog order|download (?:chapter \d+ source\/work path|source\/work identity|job belongs))|Download queue chapter \d+ ownership differs|Queued chapter \d+ (?:already has a download owner|is missing, stale or changed owners)|Pending (?:VPN )?chapter \d+ (?:is missing or was cancelled|content payload changed during VPN enrollment|changed owners)|Chapter \d+ (?:has a different pending download owner|already has another VPN owner|conflicts with an existing download owner|no longer has ordinary ownership))/;

function isVpnPlanValidationError(error: unknown): boolean {
  if (error == null || isAbortError(error) || isChapterStorageError(error)) return false;
  return VPN_PLAN_VALIDATION_ERROR.test(describeError(error));
}

async function persistVpnDownload<T>(operation: string, run: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try { return await run(); }
    catch (error) {
      if (await waitForTransientDatabaseRetry(error, attempt)) continue;
      if (isAbortError(error) || isVpnPlanValidationError(error)) throw error;
      const failure = new ChapterStorageError(operation, error);
      taskScheduler.reportDownloadFailure(failure);
      holdVpnDownloadsForStorageFailure();
      throw failure;
    }
  }
}

const VPN_AUTHENTICATION_ERROR_PATTERN = /(?:^|[^a-z])auth(?:_failed|entication|\b)|credential|username|password/i;

function isVpnAuthenticationError(error: unknown): boolean {
  if (error == null) return false;
  const message = typeof error === "string" ? error : describeError(error);
  return VPN_AUTHENTICATION_ERROR_PATTERN.test(message);
}

const adapter: VpnDownloadRuntime = {
  generationFloor: getPluginVpnDownloadGenerationFloor,
  loadPlans: () => persistVpnDownload("loading VPN plans", listVpnDownloadPlans),
  createPlan: (plan, jobs) => persistVpnDownload("creating a VPN plan", async () => {
    downloadRecovery.register(jobs);
    await createVpnDownloadPlan(plan, jobs);
  }),
  loadJobs: (planId, rangeId) => persistVpnDownload("loading VPN jobs", () => getVpnDownloadRangeJobs(planId, rangeId)),
  updatePlan: (plan, revision, options) => persistVpnDownload("saving a VPN plan", () => updateVpnDownloadPlan(plan, revision, options)),
  settleChapter: (planId, rangeId, chapterId, generation) => persistVpnDownload("settling a VPN chapter", () => settleVpnDownloadChapter(planId, rangeId, chapterId, generation)),
  cancelRange: (planId, rangeId) => persistVpnDownload("cancelling a VPN range", async () => {
    const existing = coordinator.getPlans().find(plan => plan.id === planId)?.ranges.find(range => range.id === rangeId);
    const jobs = await getVpnDownloadRangeJobs(planId, rangeId);
    const plan = await cancelStoredRange(planId, rangeId);
    const keys = new Set(jobs.map(downloadRecoveryKey));
    if (existing) {
      for (const id of existing.selectedChapterIds.slice(existing.checkpoint)) {
        keys.add(downloadRecoveryKey({ id }));
      }
    }
    downloadRecovery.forget(keys, true);
    return plan;
  }),
  cancelPlan: async id => {
    const plan = coordinator.getPlans().find(plan => plan.id === id);
    await persistVpnDownload("cancelling a VPN plan", async () => {
      await cancelVpnDownloadPlan(id);
      if (plan) downloadRecovery.forget(plan.ranges.filter(range => range.phase !== "cancelled")
        .flatMap(range => range.selectedChapterIds.slice(range.checkpoint).map(id => downloadRecoveryKey({ id }))), true);
    });
    releaseVpnDownloadPlanLocalWorkScans(id);
  },
  listProfiles: availableProfiles,
  loadProfileIssues: batchId => persistVpnDownload("loading VPN profile issues", () => listVpnDownloadProfileIssues(batchId)),
  recordProfileIssue: issue => persistVpnDownload("saving a VPN profile issue", () => recordVpnDownloadProfileIssue(issue)),
  reallowProfile: (batchId, ip, revision) => persistVpnDownload("allowing a VPN profile", () => reallowVpnDownloadProfile(batchId, ip, revision)),
  reservedProfileIds: () => reservedProfiles,
  canSwitchProfile: () => !usesSharedMainProcessWorker() || (
    !useSiteBrowserStore.getState().visible &&
    !(taskScheduler.getSnapshot().records ?? []).some(task =>
      task.lane === "source" && task.status === "running" && !task.vpnWorker)
  ),
  resumeRecovery: jobs => {
    const bySource = new Map<string, Set<string>>();
    for (const job of jobs) {
      let keys = bySource.get(job.pluginId);
      if (!keys) {
        keys = new Set<string>();
        bySource.set(job.pluginId, keys);
      }
      keys.add(downloadRecoveryKey(job));
    }
    for (const [sourceId, keys] of bySource) {
      downloadRecovery.resume(sourceId, keys);
    }
  },
  forgetRecovery: chapterIds => {
    if (chapterIds.length > 0) {
      downloadRecovery.forget(chapterIds.map(id => downloadRecoveryKey({ id })));
    }
  },
  recoveryProfile: job => downloadRecovery.retryProfile(downloadRecoveryKey(job)),
  allowsConnectionProfileFailover: job => downloadRecovery.allowsConnectionProfileFailover(job),
  networkRecovery: (job, profile) => {
    const key = downloadRecoveryKey(job);
    const action = downloadRecovery.networkLost(key, new Error("Network connection was lost."), { profile });
    return { action, usedProfileIds: downloadRecovery.usedProfiles(key) };
  },
  findProfileCandidates,
  testProfileCandidate,
  recordProfileResult: (profile, connected) => { void recordAutomaticPluginVpnProfileResult(profile, connected).catch(report); },
  connectWorker: async (worker, profile, signal, job) => {
    if (!job) throw new Error("VPN connection is missing its owned chapter job.");
    return downloadRecovery.connect(job, profile, signal, async () => {
    if (!snapshot.capabilities.supported) throw new Error("Isolated VPN download workers are not supported on this device.");
    const plan = coordinator.getPlans().find(plan => plan.ranges.some(range => range.id === worker.rangeId));
    if (!plan) throw new Error("VPN worker has no enrolled plan.");
    const sharedProfile = worker.slot === 0 && usesSharedMainProcessWorker();
    const session: WorkerSession = {
      planId: plan.id, worker, sourceId: plan.pluginId, profileId: profile.id, profileHash: profile.hash,
      sharedProfile, browserStarted: false,
    };
    sessions.set(vpnDownloadExecutor(worker), session);
    publish();
    const abort = () => { void disconnectPluginVpnDownloadWorker(worker).catch(report); };
    signal.addEventListener("abort", abort, { once: true });
    try {
      if (signal.aborted) throw new DOMException("VPN worker cancelled.", "AbortError");
      let status: PluginVpnDownloadWorkerStatus;
      try {
        status = await connectPluginVpnDownloadWorker(worker, profile);
      } catch (error) {
        if (signal.aborted) throw new DOMException("VPN worker cancelled.", "AbortError");
        if (isPluginVpnUnavailableError(error) && isVpnAuthenticationError(error)) return "authentication-required";
        throw error;
      }
      if (signal.aborted) throw new DOMException("VPN worker cancelled.", "AbortError");
      if (!status.supported || status.worker.rangeId !== worker.rangeId || status.worker.generation !== worker.generation || status.worker.slot !== worker.slot) {
        throw new Error("Native VPN worker identity changed.");
      }
      if (status.phase !== "connected") {
        if (isVpnAuthenticationError(status.error)) return "authentication-required";
        throw new PluginVpnUnavailableError(true, status.error ?? "The VPN worker did not connect.");
      }
      if (status.profile?.id !== profile.id || status.profile.hash !== profile.hash) throw new Error("Native VPN profile identity changed.");
      session.browserStarted = true;
      await androidConfigureVpnDownloadWorker(worker, {
        sourceId: plan.pluginId, profileId: profile.id, profileHash: profile.hash, proxyPort: status.proxyPort, sharedProfile,
      });
      if (signal.aborted || session.closing) throw new DOMException("VPN worker cancelled.", "AbortError");
      session.unregister = registerVpnDownloadWorkerContext(worker);
      return "connected";
    } finally { signal.removeEventListener("abort", abort); }
    }, { isProfileRejected: outcome => outcome === "authentication-required" });
  },
  disconnectWorker,
  showWorker: async (worker) => {
    const session = sessions.get(vpnDownloadExecutor(worker));
    if (!session || session.closing) throw new Error("VPN worker browser is unavailable.");
    await androidShowVpnDownloadWorker(worker, session.sourceId);
  },
  enqueueChapter: (job, worker, planId) => {
    if (job.vpnPlanId !== planId || job.vpnRangeId !== worker.rangeId) throw new Error("VPN chapter ownership changed.");
    // The coordinator serializes the durable checkpoint only after executor cleanup.
    const session = sessions.get(vpnDownloadExecutor(worker));
    if (!session || session.closing) throw new Error("VPN chapter has no active connection session.");
    return enqueueVpnDownloadChapter(job, worker, async () => undefined, { id: session.profileId, hash: session.profileHash });
  },
  tryServerChapter: (job, signal, onPhase) => tryDownloadServerChapter(job, signal, onPhase),
  recordChapterFailure: async (job, error) => {
    const stored = await persistVpnDownload("saving a chapter failure", () => recordFailedChapterDownloadAttempt(job, error));
    return { failureClass: stored?.failureClass ?? "transient", nextRetryAt: stored?.nextRetryAt ?? null };
  },
  clearChapterFailure: chapterId => persistVpnDownload("clearing a chapter failure", () => forgetChapterDownloadFailures([chapterId])),
  clearChapterFailures: chapterIds => persistVpnDownload("clearing chapter failures", () => forgetChapterDownloadFailures(chapterIds)),
  excludeFromDownloadGoals: chapterIds => persistVpnDownload("excluding skipped chapters from download goals", () => excludeChaptersFromDownloadGoals(chapterIds)),
  reportFailure: (error, sourceId, worker) => taskScheduler.reportDownloadFailure(error, sourceId, worker),
  loadChapterFailure: async job => {
    const failure = await persistVpnDownload("loading a chapter failure", () => getChapterDownloadFailure(job.id));
    return failure && { failureClass: failure.failureClass, nextRetryAt: failure.nextRetryAt };
  },
  cancelTask: id => {
    for (const block of taskScheduler.getSnapshot().sourceAccessBlocks) {
      if (block.rangeId && (block.originTaskId === id || block.verificationTaskId === id)) {
        cancelSourceAccessWait(block.scopeKey, block.revision);
      }
    }
    taskScheduler.cancel(id);
  },
  waitForTask: id => taskScheduler.waitForSourceTaskSettlement(id),
  requestVerification: (id, worker, challenge) => taskScheduler.beginVpnSourceAccessVerification(id, worker, challenge),
  isOnline: isNetworkOnline,
  notice: notice => { if (notice.error !== undefined) report(notice.error); },
};

const coordinator = new VpnDownloadCoordinator(adapter);
let storageStopObserved = false;

function requireNoStorageFailure(): void {
  const error = taskScheduler.getSnapshot().downloadFailureStops?.globalError;
  if (error) throw new Error(error);
}

function holdVpnDownloadsForStorageFailure(): void {
  const error = taskScheduler.getSnapshot().downloadFailureStops?.globalError;
  if (!error) {
    if (storageStopObserved) publish({ error: null });
    storageStopObserved = false;
    return;
  }
  if (storageStopObserved) return;
  storageStopObserved = true;
  automaticStopEpoch++;
  if (activeRun && ["starting", "running"].includes(activeRun.status)) holdRunAdmission(activeRun);
  publish({ error });
  void coordinator.stopForStorageFailure().catch(report);
}

function syncBatches(): void {
  const plans = coordinator.getPlans();
  for (const plan of plans) {
    if (plan.ranges.every(range => range.phase === "completed" || range.phase === "cancelled") &&
        ![...sessions.values()].some(session => session.planId === plan.id)) releaseVpnDownloadPlanLocalWorkScans(plan.id);
  }
  publish();
  for (const batch of batches.values()) {
    const owned = new Map(plans.filter(plan => batch.planIds.has(plan.id)).map(plan => [plan.id, plan]));
    const ranges = [...owned.values()].flatMap(plan => plan.ranges);
    let succeeded = 0;
    let cancelled = batch.cancelled;
    for (const id of batch.planIds) {
      const plan = owned.get(id);
      let result = batch.planResults.get(id);
      if (plan) {
        result = {
          total: plan.ranges.reduce((count, range) => count + range.selectedChapterIds.length, 0),
          succeeded: plan.ranges.reduce((count, range) => count + range.checkpoint, 0), failed: 0,
          cancelled: plan.ranges.filter(range => range.phase === "cancelled")
            .reduce((count, range) => count + range.selectedChapterIds.length - range.checkpoint, 0),
        };
        batch.planResults.set(id, result);
      } else if (result) result.cancelled = result.total - result.succeeded;
      if (result) { succeeded += result.succeeded; cancelled += result.cancelled; }
    }
    const workersActive = [...sessions.values()].some(session => batch.planIds.has(session.planId));
    const active = batch.materializing || batch.draftIds.size > 0 || workersActive || ranges.some(range => range.phase !== "completed" && range.phase !== "cancelled");
    const result = { total: batch.total, succeeded, failed: 0, cancelled };
    if (batch.planIds.size) publishVpnDownloadBatchProgress({ batchId: batch.id, active, progress: { ...result, current: succeeded + cancelled } });
    if (!active) { batches.delete(batch.id); batch.resolve(result); }
  }
  if (activeRun?.status === "running" && activeRun.receivedWork && activeRun.transfers.size === 0 &&
    batches.size === 0 && sessions.size === 0 && !getChapterDownloadRequestSnapshot().some(request => request.phase !== "failed") &&
    plans.every(plan => plan.ranges.every(range => range.phase === "completed" || range.phase === "cancelled"))) {
    activeRun.status = "completed";
    activeRun.handover?.release();
    publish();
  }
}
coordinator.subscribe(syncBatches);
useSiteBrowserStore.subscribe(() => coordinator.browserActivityChanged());

function capabilities(): VpnDownloadRuntimeSnapshot["capabilities"] {
  const unsupported = { supported: false, parallelSupported: false, maxWorkers: 0 };
  if (!isAndroidRuntime()) return unsupported;
  try {
    const value: unknown = JSON.parse(window.__NoreaAndroidVpnWorkers?.capabilities() ?? "null");
    if (!value || typeof value !== "object" || !("supported" in value) || value.supported !== true ||
      !("maxWorkers" in value) || typeof value.maxWorkers !== "number" || !Number.isInteger(value.maxWorkers) ||
      value.maxWorkers < 1 || value.maxWorkers > MAX_VPN_DOWNLOAD_WORKERS) return unsupported;
    const parallelSupported = "parallelSupported" in value && value.parallelSupported === true && value.maxWorkers > 1;
    return { supported: true, parallelSupported, maxWorkers: parallelSupported ? value.maxWorkers : 1 };
  } catch { return unsupported; }
}

function maxSupportedWorkers(): number {
  if (!snapshot.capabilities.supported) return 1;
  return snapshot.capabilities.parallelSupported ? Math.max(1, snapshot.capabilities.maxWorkers) : 1;
}

function effectiveWorkerLimit(settings = useVpnDownloadStore.getState()): number {
  const cap = snapshot.capabilities.supported ? maxSupportedWorkers() : MAX_VPN_DOWNLOAD_WORKERS;
  return settings.mode === "single" ? 1 : Math.max(1, Math.min(settings.workerCount, cap));
}

function usesSharedMainProcessWorker(settings = useVpnDownloadStore.getState()): boolean {
  return !snapshot.capabilities.parallelSupported || effectiveWorkerLimit(settings) === 1;
}

function defaultVpnDownloadsTitle(): string {
  return translate(useAppearanceStore.getState().appLocale, "vpnDownload.fallbackTitle");
}

function fallbackVpnBatchTitle(jobs: readonly ChapterDownloadJob[]): string {
  const workKeys = new Set(jobs.map(job => JSON.stringify([job.pluginId, job.novelId])));
  if (workKeys.size === 1) {
    return jobs[0]?.novelName ?? jobs[0]?.title ?? defaultVpnDownloadsTitle();
  }
  return defaultVpnDownloadsTitle();
}

export function initializeVpnDownloadRuntime(): Promise<void> {
  initialization ??= (async () => {
    const afterDeviceRestore = takeDeviceRestoreMarker();
    publish({ capabilities: capabilities() });
    const settings = useVpnDownloadStore.getState();
    coordinator.setWorkerLimit(effectiveWorkerLimit(settings));
    if (!isTauriRuntime()) {
      vpnRuntimeRestored = true;
      notifyInterceptedDownloadRecoveryRestored();
      publish({ loading: false });
      return;
    }
    await coordinator.restore();
    for (const plan of coordinator.getPlans()) if (plan.ranges.some(range => range.userPaused && range.pauseReason === "work-paused")) {
      pausedWorks.add(JSON.stringify([plan.pluginId, plan.novelId]));
    }
    const pending = await persistVpnDownload("loading pending VPN jobs", listPendingVpnDownloadJobs);
    const restored = new Map<string, ChapterDownloadJob[]>();
    for (const { job } of pending) {
      if (job.vpnWorkPaused) pausedWorks.add(JSON.stringify([job.pluginId, job.novelId]));
      const group = restored.get(job.vpnBatchId!) ?? [];
      group.push(job); restored.set(job.vpnBatchId!, group);
    }
    for (const [batchId, jobs] of restored) stageBatch({ jobs, title: fallbackVpnBatchTitle(jobs) }, batchId, false);
    if (!activeRun && (pending.length || coordinator.getPlans().some(plan => plan.ranges.some(range => range.phase !== "completed" && range.phase !== "cancelled")))) {
      const settings = useVpnDownloadStore.getState();
      const restoredWorkerCount = effectiveWorkerLimit(settings);
      activeRun = { id: pending[0]?.job.vpnBatchId ?? coordinator.getPlans().find(plan => plan.ranges.some(range => range.phase !== "completed" && range.phase !== "cancelled"))?.batchId ?? `vpn-run-${crypto.randomUUID()}`,
        options: { workerCount: restoredWorkerCount, captchaPolicy: settings.captchaPolicy, cloudflarePolicy: settings.cloudflarePolicy },
        status: "interrupted", originalPlanIds: new Set(coordinator.getPlans().map(plan => plan.id)), transfers: new Set(), receivedWork: true, resumeRangeIds: new Set(), waitingHandover: new Map() };
    }
    const resumeAfterRestart = activeRun?.status === "interrupted" && !afterDeviceRestore && resumesAfterRestart(pending.map(({ job }) => job));
    const labels: Record<string, Record<number, string>> = {};
    const restoredRecoveryJobs: DownloadRecoveryJob[] = pending.map(({ job }) => job);
    for (const plan of coordinator.getPlans()) {
      const catalog = await persistVpnDownload("loading VPN chapter labels", () => listChaptersByNovel(plan.novelId));
      labels[plan.id] = Object.fromEntries(catalog.map(chapter => [chapter.id, chapter.name]));
      for (const range of plan.ranges) {
        if (range.phase === "cancelled") continue;
        for (const id of range.selectedChapterIds.slice(range.checkpoint)) {
          restoredRecoveryJobs.push({ id, pluginId: plan.pluginId, title: labels[plan.id]?.[id] ?? plan.title });
        }
      }
    }
    if (restoredRecoveryJobs.length > 0) downloadRecovery.restore(restoredRecoveryJobs);
    vpnRuntimeRestored = true;
    notifyInterceptedDownloadRecoveryRestored();
    publish({ loading: false, chapterLabels: labels });
    const seen = new Set<string>();
    subscribeChapterDownloadRequests(syncBatches);
    taskScheduler.subscribe(() => {
      coordinator.browserActivityChanged();
      holdVpnDownloadsForStorageFailure();
      for (const block of taskScheduler.getSnapshot().sourceAccessBlocks) {
        if (!block.rangeId || !block.originTaskId || block.verificationRequested || block.verificationTaskId) continue;
        const identity = JSON.stringify([block.scopeKey, block.revision, block.originTaskId, block.workerGeneration]);
        if (seen.has(identity)) continue;
        seen.add(identity);
        queueMicrotask(() => { void coordinator.handleTaskChallenge(block.originTaskId!, block).catch(report); });
      }
    });
    useNetworkStore.subscribe((next, previous) => {
      if (next.revision === previous.revision && next.connectivity === previous.connectivity) return;
      void (async () => {
        if (previous.connectivity === "online" && next.revision !== previous.revision) await coordinator.networkChanged(false);
        await coordinator.networkChanged(next.connectivity === "online");
      })().catch(report);
    });
    useVpnDownloadStore.subscribe((next, previous) => {
      coordinator.setWorkerLimit(effectiveWorkerLimit(next));
      if (next.mode !== previous.mode || next.workerCount !== previous.workerCount) coordinator.browserActivityChanged();
      if (next.useTestedServers !== previous.useTestedServers && !deviceRestore) void coordinator.profilesChanged().catch(report);
      if (next.mode === "off" && previous.mode !== "off") {
        automaticStopEpoch++;
        if (activeRun && ["starting", "running"].includes(activeRun.status)) { holdRunAdmission(activeRun); publish(); }
        void coordinator.stopAutomatic().catch(report);
      }
    });
    window.addEventListener(SAVED_PLUGIN_VPN_PROFILES_CHANGED_EVENT, () => {
      if (!deviceRestore) { void coordinator.profilesChanged().catch(report); retryPendingDrafts(); }
    });
    window.addEventListener(PLUGIN_VPN_PROFILE_RELEASED_EVENT, () => {
      if (deviceRestore || activeRun?.status !== "running") return;
      void coordinator.profilesChanged().catch(report);
      retryPendingDrafts();
    });
    window.addEventListener("norea-plugin-vpn-explicit-off", () => {
      useVpnDownloadStore.getState().setMode("off");
      void Promise.all([coordinator.stopAutomatic(), stopPluginVpnDownloadWorkers()]).catch(report);
    });
    window.addEventListener("norea-vpn-worker-browser-hidden", event => {
      if (taskScheduler.getSnapshot().downloadFailureStops?.globalError) return;
      const detail: unknown = (event as CustomEvent<unknown>).detail;
      if (!detail || typeof detail !== "object" || !("queue" in detail) || !("sourceId" in detail)) return;
      const session = typeof detail.queue === "string" ? sessions.get(detail.queue) : undefined;
      if (!session || session.sourceId !== detail.sourceId || session.closing) return;
      const plan = coordinator.getPlans().find(plan => plan.pluginId === session.sourceId && plan.ranges.some(range => range.id === session.worker.rangeId && range.generation === session.worker.generation && range.pauseReason === "manual-verification"));
      if (plan) void coordinator.finishVerification(plan.id, session.worker.rangeId, { resume: true }).catch(report);
    });
    holdVpnDownloadsForStorageFailure();
    const run = activeRun;
    if (resumeAfterRestart && run) queueMicrotask(() => {
      if (activeRun !== run || run.status !== "interrupted" || deviceRestore) return;
      void launchVpnDownloadRun(run.options, range => !range.userPaused && !isVpnDownloadFailureHeld(range) && range.pauseReason === "interrupted").catch(() => undefined);
    });
  })().catch(error => { publish({ loading: false, error: describeError(error) }); throw error; });
  return initialization;
}

export function getVpnDownloadRuntimeSnapshot(): VpnDownloadRuntimeSnapshot { return snapshot; }
export function subscribeVpnDownloadRuntime(listener: () => void): () => void {
  listeners.add(listener); return () => { listeners.delete(listener); };
}

const DEVICE_RESTORE_MARKER = "norea.vpnDownloads.deviceRestore";

function setDeviceRestoreMarker(present: boolean): void {
  try {
    if (present) sessionStorage.setItem(DEVICE_RESTORE_MARKER, "1");
    else sessionStorage.removeItem(DEVICE_RESTORE_MARKER);
  } catch { /* Without session storage a restored database still pauses as interrupted. */ }
}

function takeDeviceRestoreMarker(): boolean {
  try {
    const present = sessionStorage.getItem(DEVICE_RESTORE_MARKER) !== null;
    sessionStorage.removeItem(DEVICE_RESTORE_MARKER);
    return present;
  } catch { return false; }
}

/** An ordinary restart resumes the run unless the user turned that off or a run hold (run Pause, VPN off) was in place. */
function resumesAfterRestart(pending: readonly ChapterDownloadJob[]): boolean {
  const settings = useVpnDownloadStore.getState();
  if (!settings.resumeAfterRestart || settings.mode === "off" || !snapshot.capabilities.supported || taskScheduler.getSnapshot().downloadFailureStops?.globalError) return false;
  const ranges = coordinator.getPlans().flatMap(plan => plan.ranges).filter(range => range.phase !== "completed" && range.phase !== "cancelled" && !range.userPaused);
  if (ranges.some(range => range.pauseReason === "automatic-off")) return false;
  return ranges.some(range => range.pauseReason === "interrupted") || pending.some(job => !job.vpnWorkPaused);
}

function requireNoDeviceRestore(): void {
  if (deviceRestore) throw new Error("VPN downloads are suspended for device restore.");
}

function holdRunAdmission(run: ActiveRun): void {
  run.status = "paused";
  for (const plan of coordinator.getPlans()) for (const range of plan.ranges) {
    if (!range.userPaused && range.phase !== "completed" && range.phase !== "cancelled") {
      run.resumeRangeIds.add(JSON.stringify([plan.id, range.id]));
    }
  }
}

export async function suspendVpnDownloadsForRestore(): Promise<() => void> {
  requireNoDeviceRestore();
  const hold = Symbol();
  deviceRestore = hold;
  automaticStopEpoch++;
  const run = activeRun;
  if (run && ["starting", "running"].includes(run.status)) holdRunAdmission(run);
  publish();
  const release = () => { if (deviceRestore === hold) { deviceRestore = undefined; setDeviceRestoreMarker(false); } };
  try {
    await initializeVpnDownloadRuntime();
    setDeviceRestoreMarker(true);
    await coordinator.stopForRestore();
    await run?.handoverReady;
    await Promise.all(run?.transfers ?? []);
    await Promise.all([...batches.values()].map(batch => batch.persistence));
    await Promise.all([...sessions.values()].map(session => disconnectWorker(session.worker)));
    await stopPluginVpnDownloadWorkers();
    return release;
  } catch (error) { release(); throw error; }
}

function validateLaunchOptions(options: VpnDownloadLaunchOptions): void {
  if (!Number.isInteger(options.workerCount) || options.workerCount < 1 || options.workerCount > MAX_VPN_DOWNLOAD_WORKERS ||
    !["pause", "nextProfile"].includes(options.captchaPolicy) || !["pause", "nextProfile"].includes(options.cloudflarePolicy)) {
    throw new Error("Invalid VPN download launch options.");
  }
}

function canAdmitRunWork(run: ActiveRun): boolean {
  return activeRun === run && !deviceRestore && !taskScheduler.getSnapshot().downloadFailureStops?.globalError && ["starting", "running", "paused"].includes(run.status);
}

export function startVpnDownloadRun(options: VpnDownloadLaunchOptions): Promise<void> {
  return launchVpnDownloadRun(options, range => !range.userPaused);
}

async function launchVpnDownloadRun(options: VpnDownloadLaunchOptions, shouldResume: (range: VpnDownloadRangeState) => boolean): Promise<void> {
  validateLaunchOptions(options);
  requireNoDeviceRestore();
  requireNoStorageFailure();
  if (activeRun && (["starting", "running", "cancelling"].includes(activeRun.status) ||
    (activeRun.status === "paused" && activeRun.handover))) throw new Error("A VPN download run is already active. Resume or cancel it first.");
  const run: ActiveRun = { id: activeRun && ["paused", "interrupted"].includes(activeRun.status) ? activeRun.id : `vpn-run-${crypto.randomUUID()}`,
    options: { ...options }, status: "starting", originalPlanIds: new Set(), transfers: new Set(), receivedWork: false, resumeRangeIds: new Set(), waitingHandover: new Map() };
  const epoch = automaticStopEpoch;
  const current = () => activeRun === run && run.status === "running" && !deviceRestore && epoch === automaticStopEpoch;
  activeRun = run;
  publish();
  try {
    run.handoverReady = beginChapterDownloadVpnHandover().then(handover => {
      run.handover = handover;
      for (const pending of handover.pending) run.waitingHandover.set(pending.job.job.id, pending.job.job);
      publish();
      return handover;
    });
    void run.handoverReady.catch(() => undefined);
    await initializeVpnDownloadRuntime();
    if (!snapshot.capabilities.supported) throw new Error("Isolated VPN downloads are not supported on this device.");
    if (options.workerCount > maxSupportedWorkers()) throw new Error("Parallel VPN downloads are not supported on this device.");
    if (activeRun !== run || deviceRestore || !["starting", "running"].includes(run.status)) return;
    const settings = useVpnDownloadStore.getState();
    settings.setWorkerCount(options.workerCount);
    settings.setCaptchaPolicy(options.captchaPolicy);
    settings.setCloudflarePolicy(options.cloudflarePolicy);
    settings.setMode(options.workerCount === 1 ? "single" : "parallel");
    run.originalPlanIds = new Set(coordinator.getPlans().map(plan => plan.id));
    const handover = await run.handoverReady;
    const admitReady = async () => {
      if (!canAdmitRunWork(run)) return;
      const jobs = await handover.commitReady(run.id);
      if (!canAdmitRunWork(run)) return;
      if (jobs.length) {
        run.receivedWork = true;
        const handle = stageBatch({ jobs, title: fallbackVpnBatchTitle(jobs) }, run.id, false);
        await handle.materialized;
      }
    };
    const initial = admitReady();
    run.transfers.add(initial);
    try { await initial; } finally { run.transfers.delete(initial); }
    if (!canAdmitRunWork(run)) return;
    for (const pending of handover.pending) {
      const transfer = pending.settled.then(async () => {
        run.waitingHandover.delete(pending.job.job.id);
        await admitReady();
      }).catch(report).finally(() => { run.transfers.delete(transfer); syncBatches(); });
      run.transfers.add(transfer);
    }
    if (run.status !== "paused") run.status = "running";
    run.receivedWork ||= batches.size > 0 || run.originalPlanIds.size > 0 || run.transfers.size > 0;
    const resuming = (async () => {
      const targets: VpnDownloadRangeTarget[] = [];
      for (const plan of coordinator.getPlans()) {
        for (const range of plan.ranges) {
          if (range.phase === "paused" && !isVpnDownloadFailureHeld(range) && shouldResume(range)) {
            targets.push({ planId: plan.id, rangeId: range.id });
          }
        }
      }
      if (!current() || !targets.length) return;
      await coordinator.resumeRanges(targets, { canContinue: current });
    })();
    run.transfers.add(resuming);
    try { await resuming; } finally { run.transfers.delete(resuming); }
    if (current()) { resetFailedDrafts(); retryPendingDrafts(); }
    publish();
  } catch (error) {
    if (!["cancelling", "cancelled"].includes(run.status)) run.status = "paused";
    await run.handoverReady?.catch(() => undefined);
    if (!["cancelling", "cancelled"].includes(run.status)) {
      run.handover?.release();
      run.handover = undefined;
      run.handoverReady = undefined;
      run.waitingHandover.clear();
    }
    report(error);
    throw error;
  }
}

export async function pauseVpnDownloadRun(): Promise<void> {
  if (!activeRun || !["starting", "running"].includes(activeRun.status)) return;
  holdRunAdmission(activeRun);
  automaticStopEpoch++;
  publish();
  await coordinator.stopAutomatic();
}

export async function pauseVpnDownloadWork(pluginId: string, novelId: number): Promise<void> {
  const pending = [...drafts.values()].filter(draft => draft.work.pluginId === pluginId && draft.work.novelId === novelId);
  const waiting = [...activeRun?.waitingHandover.values() ?? []].some(job => job.pluginId === pluginId && job.novelId === novelId);
  const canPauseRange = coordinator.getPlans().some(plan => plan.pluginId === pluginId && plan.novelId === novelId &&
    plan.ranges.some(range => range.phase !== "completed" && range.phase !== "cancelled" &&
      !(range.phase === "paused" && isVpnDownloadFailureHeld(range)) &&
      (!range.userPaused || range.pauseReason === "work-paused")));
  if (!pending.length && !waiting && !canPauseRange) return;
  pausedWorks.add(JSON.stringify([pluginId, novelId]));
  for (const draft of pending) {
    draft.work = { ...draft.work, userPaused: true, phase: "paused" };
    draft.jobs = draft.jobs.map(job => ({ ...job, vpnWorkPaused: true }));
  }
  publish();
  await Promise.all([
    coordinator.pauseWork(pluginId, novelId),
    ...pending.map(async draft => {
      const batch = batches.get(draft.work.batchId);
      await batch?.persistence;
      if (batch) await persistVpnDownload("pausing pending VPN jobs", () => setPendingVpnDownloadJobsPaused(batch.runBatchId, draft.jobs.map(job => job.id), true));
    }),
  ]);
}

export async function resumeVpnDownloadWork(pluginId: string, novelId: number): Promise<void> {
  requireNoDeviceRestore();
  requireNoStorageFailure();
  const run = activeRun;
  const epoch = automaticStopEpoch;
  const current = () => activeRun === run && run?.status === "running" && !deviceRestore && epoch === automaticStopEpoch;
  if (!current()) throw new Error("Resume the VPN run before resuming its work.");
  const pending = [...drafts.values()].filter(draft => draft.work.pluginId === pluginId && draft.work.novelId === novelId);
  for (const draft of pending) {
    const batch = batches.get(draft.work.batchId);
    await batch?.persistence;
    if (batch) await persistVpnDownload("resuming pending VPN jobs", () => setPendingVpnDownloadJobsPaused(batch.runBatchId, draft.jobs.map(job => job.id), false));
  }
  if (!current()) return;
  pausedWorks.delete(JSON.stringify([pluginId, novelId]));
  for (const draft of pending) {
    draft.work = { ...draft.work, userPaused: false, phase: "preparing", error: null };
    draft.jobs = draft.jobs.map(({ vpnWorkPaused: _paused, ...job }) => job);
  }
  await coordinator.resumeWork(pluginId, novelId, current);
  if (current()) retryPendingDrafts();
  publish();
}

function releaseFinishedWorkHold(pluginId: string, novelId: number): void {
  if ([...drafts.values()].some(draft => draft.work.pluginId === pluginId && draft.work.novelId === novelId) ||
    [...activeRun?.waitingHandover.values() ?? []].some(job => job.pluginId === pluginId && job.novelId === novelId) ||
    coordinator.getPlans().some(plan => plan.pluginId === pluginId && plan.novelId === novelId &&
      plan.ranges.some(range => range.phase !== "completed" && range.phase !== "cancelled"))) return;
  pausedWorks.delete(JSON.stringify([pluginId, novelId]));
  coordinator.clearWorkHold(pluginId, novelId);
}

export async function resumeVpnDownloadRun(): Promise<void> {
  await initializeVpnDownloadRuntime();
  requireNoDeviceRestore();
  requireNoStorageFailure();
  if (!activeRun) throw new Error("There is no VPN download run to resume.");
  if (activeRun.status === "interrupted" || (activeRun.status === "paused" && !activeRun.handover)) { await startVpnDownloadRun(activeRun.options); return; }
  if (activeRun.status !== "paused") return;
  const run = activeRun;
  const epoch = automaticStopEpoch;
  run.status = "running";
  useVpnDownloadStore.getState().setMode(run.options.workerCount === 1 ? "single" : "parallel");
  const current = () => activeRun === run && run.status === "running" && !deviceRestore && epoch === automaticStopEpoch;
  const resuming = (async () => {
    const ready = await run.handover?.commitReady(run.id);
    if (!current()) return;
    if (ready?.length) { run.receivedWork = true; stageBatch({ jobs: ready, title: fallbackVpnBatchTitle(ready) }, run.id, false); }
    const pending = await persistVpnDownload("loading pending VPN jobs", listPendingVpnDownloadJobs);
    if (!current()) return;
    const unassigned = new Map<string, ChapterDownloadJob[]>();
    for (const { job } of pending) {
      if (ownedUnfinishedChapterIds.has(job.id)) continue;
      const group = unassigned.get(job.vpnBatchId!) ?? [];
      group.push(job); unassigned.set(job.vpnBatchId!, group);
    }
    for (const [batchId, jobs] of unassigned) {
      run.receivedWork = true;
      stageBatch({ jobs, title: fallbackVpnBatchTitle(jobs) }, batchId, false);
    }
    const targets: VpnDownloadRangeTarget[] = [];
    for (const plan of coordinator.getPlans()) {
      for (const range of plan.ranges) {
        const key = JSON.stringify([plan.id, range.id]);
        if (range.phase === "paused" && !isVpnDownloadFailureHeld(range) && (!range.userPaused || run.resumeRangeIds.has(key))) {
          targets.push({ planId: plan.id, rangeId: range.id });
        }
      }
    }
    if (!current()) return;
    if (targets.length) {
      await coordinator.resumeRanges(targets, {
        canContinue: current,
        onRangeResumed: ({ planId, rangeId }) => {
          run.resumeRangeIds.delete(JSON.stringify([planId, rangeId]));
        },
      });
    }
    if (current()) { resetFailedDrafts(); retryPendingDrafts(); }
  })();
  run.transfers.add(resuming);
  try { await resuming; }
  catch (error) {
    if (current()) {
      holdRunAdmission(run);
      automaticStopEpoch++;
      await coordinator.stopAutomatic();
    }
    report(error);
    throw error;
  }
  finally { run.transfers.delete(resuming); syncBatches(); }
}

export async function cancelVpnDownloadRun(): Promise<void> {
  const run = activeRun;
  if (!run || run.status === "cancelled") return;
  if (run.cancellation) return run.cancellation;
  run.status = "cancelling";
  automaticStopEpoch++;
  publish();
  const cancellation = (async () => {
    for (const request of getChapterDownloadRequestSnapshot()) if (request.phase !== "failed") cancelChapterDownloadRequest(request.id);
    await coordinator.stopAutomatic();
    await run.handoverReady?.catch(() => undefined);
    const ordinary = run.handover?.jobs.map(row => row.job.id) ?? [];
    if (ordinary.length) {
      await cancelChapterDownloadTasks(ordinary);
      await discardQueuedChapterDownloads(ordinary);
    }
    await Promise.all(run.transfers);
    const requested = [...batches.values()];
    for (const batch of requested) cancelBatch(batch.id);
    await Promise.all(requested.map(batch => batch.cancellation));
    for (const plan of coordinator.getPlans()) {
      if (!run.originalPlanIds.has(plan.id)) continue;
      for (const range of plan.ranges) if (range.phase !== "completed" && range.phase !== "cancelled") await coordinator.cancelRange(plan.id, range.id);
    }
    await persistVpnDownload("cancelling pending VPN jobs", async () => {
      const pending = await listPendingVpnDownloadJobs();
      await cancelPendingVpnDownloadBatch(run.id);
      downloadRecovery.forget(pending.filter(({ job }) => job.vpnBatchId === run.id).map(({ job }) => downloadRecoveryKey(job)), true);
    });
    run.handover?.release();
    run.waitingHandover.clear();
    pausedWorks.clear(); coordinator.clearWorkHolds();
    run.status = "cancelled";
  })();
  run.cancellation = cancellation;
  try { await cancellation; }
  catch (error) {
    if (run.cancellation === cancellation) run.cancellation = undefined;
    run.status = "paused";
    report(error);
    throw error;
  } finally { publish(); }
}

export async function cancelVpnDownloadHandoverWork(workId: string): Promise<void> {
  const run = activeRun;
  if (!run) return;
  const jobs = [...run.waitingHandover.values()].filter(job => JSON.stringify([job.pluginId, job.novelId]) === workId);
  const ids = jobs.map(job => job.id);
  if (!ids.length) return;
  await cancelChapterDownloadTasks(ids);
  for (const id of ids) run.waitingHandover.delete(id);
  if (jobs[0]?.novelId) releaseFinishedWorkHold(jobs[0].pluginId, jobs[0].novelId);
  publish();
}

function enqueueBatch(request: ChapterDownloadBatchJob): ChapterDownloadBatchHandle | null {
  requireNoDeviceRestore();
  if (!activeRun || !["starting", "running", "paused"].includes(activeRun.status) || request.persist === false) return null;
  activeRun.receivedWork = true;
  return stageBatch(request, activeRun.id, true);
}

function enqueueSingleChapter(job: ChapterDownloadJob): TaskHandle<void> | null {
  const observing = ownedUnfinishedChapterIds.has(job.id);
  const existingPlanIds = new Set(coordinator.getPlans().filter(plan => plan.ranges.some(range =>
    range.phase !== "cancelled" && range.selectedChapterIds.slice(range.checkpoint).includes(job.id))).map(plan => plan.id));
  const batch = enqueueBatch({ jobs: [job], title: job.novelName ?? job.title });
  if (!batch && !observing) return null;
  const owner = batch ? batches.get(batch.id) : undefined;
  const id = `vpn-chapter-${crypto.randomUUID()}`;
  let resolve!: () => void, reject!: (error: unknown) => void;
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
  let settled = false;
  let unsubscribe = () => {};
  const finish = (error?: unknown) => {
    if (settled) return;
    settled = true; unsubscribe(); chapterObservers.delete(id);
    if (error) reject(error); else resolve();
  };
  const cancelled = () => new DOMException("Chapter download cancelled.", "AbortError");
  const check = () => {
    for (const plan of coordinator.getPlans()) {
      if (batch && !owner?.planIds.has(plan.id) && !existingPlanIds.has(plan.id)) continue;
      for (const range of plan.ranges) {
        const index = range.selectedChapterIds.indexOf(job.id);
        if (index < 0) continue;
        if (range.checkpoint > index) { finish(); return; }
        if (range.phase === "cancelled") { finish(cancelled()); return; }
      }
    }
    if (!batch && !ownedUnfinishedChapterIds.has(job.id)) {
      finish(cancelled());
    }
  };
  unsubscribe = subscribeVpnDownloadRuntime(check);
  chapterObservers.set(id, () => {
    if (!observing && batch) cancelBatch(batch.id);
    finish(cancelled());
  });
  if (batch) {
    void batch.materialized.catch(finish);
    void batch.promise.then(result => { if (result.cancelled && !settled) finish(cancelled()); else check(); }, finish);
  }
  void promise.catch(() => undefined);
  check();
  return { id, promise };
}

function stageBatch(request: ChapterDownloadBatchJob, runBatchId: string, persist: boolean): ChapterDownloadBatchHandle {
  let requested = [...request.jobs].map(job => pausedWorks.has(JSON.stringify([job.pluginId, job.novelId])) ? { ...job, vpnWorkPaused: true } : job);
  const requestedIds = new Set(requested.map(job => job.id));
  const duplicate = [...batches.values()].find(batch => !batch.cancelRequested && batch.jobs.length === requestedIds.size && batch.jobs.every(job => requestedIds.has(job.id)));
  if (duplicate?.handle) return duplicate.handle;
  if (persist) {
    const owned = new Set([...drafts.values()].flatMap(draft => draft.jobs.map(job => job.id)));
    for (const plan of coordinator.getPlans()) {
      for (const range of plan.ranges) if (range.phase !== "cancelled") for (const id of range.selectedChapterIds.slice(range.checkpoint)) owned.add(id);
    }
    requested = requested.filter(job => !owned.has(job.id));
    if (!requested.length) {
      const owner = [...batches.values()].find(batch => !batch.cancelRequested && [...requestedIds].every(id => batch.jobs.some(job => job.id === id)));
      if (owner?.handle) return owner.handle;
      return { id: `vpn-batch-${crypto.randomUUID()}`, materialized: Promise.resolve(), promise: Promise.resolve({ total: 0, succeeded: 0, failed: 0, cancelled: 0 }) };
    }
  }
  const id = `vpn-batch-${crypto.randomUUID()}`;
  let resolve!: PendingBatch["resolve"];
  let reject!: PendingBatch["reject"];
  const promise = new Promise<ChapterDownloadBatchResult>((done, fail) => { resolve = done; reject = fail; });
  const batch: PendingBatch = { id, total: 0, cancelled: 0, materializing: true, draftIds: new Set(), planIds: new Set(), planResults: new Map(), resolve, reject,
    runBatchId, jobs: requested, cancelRequested: false, persistence: Promise.resolve() };
  const groups = new Map<string, ChapterDownloadJob[]>();
  const groupChapterIds = new Map<string, Set<number>>();
  for (const input of requested) {
      if (!input.novelId || input.vpnPlanId || input.vpnRangeId) throw new Error("A VPN batch requires ordinary source chapter jobs with a work identity.");
      const groupKey = JSON.stringify([input.pluginId, input.novelId]);
      const group = groups.get(groupKey) ?? [];
      const chapterIds = groupChapterIds.get(groupKey) ?? new Set<number>();
      if (chapterIds.has(input.id)) throw new Error("Duplicate chapter in VPN batch.");
      chapterIds.add(input.id); groupChapterIds.set(groupKey, chapterIds);
      group.push({ ...input }); groups.set(groupKey, group);
      batch.total++;
  }
  batches.set(id, batch);
  for (const group of groups.values()) {
    const first = group[0]!;
    const draft: PendingDraft = { work: { id: `vpn-draft-${crypto.randomUUID()}`, batchId: id, title: first.novelName ?? (groups.size === 1 ? request.title : first.title || request.title),
      pluginId: first.pluginId, novelId: first.novelId!, chapters: [], selectedChapterIds: group.map(job => job.id), error: null,
      phase: first.vpnWorkPaused ? "paused" : "preparing", userPaused: first.vpnWorkPaused === true }, jobs: group, starting: false };
    drafts.set(draft.work.id, draft); batch.draftIds.add(draft.work.id);
  }
  publish();
  let persisted = !persist;
  const materialized = (async () => {
    if (batch.cancelRequested) return;
    batch.persistence = persist ? persistVpnDownload("saving pending VPN jobs", async () => {
      downloadRecovery.register(requested);
      await enqueuePendingVpnDownloadJobs(runBatchId, requested);
    })
      : requested.some(job => job.vpnWorkPaused) ? persistVpnDownload("pausing pending VPN jobs", () => setPendingVpnDownloadJobsPaused(runBatchId, requested.filter(job => job.vpnWorkPaused).map(job => job.id), true)).then(() => undefined) : Promise.resolve();
    await batch.persistence;
    persisted = true;
    if (batch.cancelRequested || batches.get(id) !== batch) return;
    batch.materializing = false;
    await initializeVpnDownloadRuntime();
    if (batch.cancelRequested || batches.get(id) !== batch) return;
    for (const draftId of batch.draftIds) {
      const draft = drafts.get(draftId);
      if (draft) void prepareDraft(draft).catch(() => undefined);
    }
    retryPendingDrafts();
    syncBatches();
  })().catch(error => {
    if (batches.get(id) !== batch) return;
    if (!persisted) {
      for (const draftId of batch.draftIds) drafts.delete(draftId);
      batches.delete(id);
    } else {
      batch.materializing = false;
      for (const draftId of batch.draftIds) {
        const draft = drafts.get(draftId);
        if (draft) draft.work = { ...draft.work, phase: "failed", error: describeError(error) };
      }
    }
    report(error); reject(error); throw error;
  });
  void promise.catch(() => undefined); void materialized.catch(() => undefined);
  batch.handle = { id, promise, materialized };
  return batch.handle;
}

function prepareDraft(draft: PendingDraft): Promise<void> {
  draft.preparation ??= (async () => {
    const catalog = await persistVpnDownload("loading VPN chapters", () => listChaptersByNovel(draft.work.novelId));
    if (drafts.get(draft.work.id) !== draft || draft.cancelling) return;
    const catalogById = new Map(catalog.map(chapter => [chapter.id, chapter]));
    const selected = new Set(draft.jobs.map(job => job.id));
    const selectedChapterIds = catalog.filter(chapter => selected.has(chapter.id)).map(chapter => chapter.id);
    if (selected.size !== selectedChapterIds.length) throw new Error("A selected chapter is missing from its source work catalog.");
    draft.jobs = draft.jobs.map(job => {
      const chapter = catalogById.get(job.id);
      return chapter && typeof chapter.path === "string" && chapter.path !== "" &&
        job.chapterPath !== chapter.path &&
        job.chapterPath.startsWith(RECOVERED_CHAPTER_PATH_PREFIX) &&
        !chapter.path.startsWith(RECOVERED_CHAPTER_PATH_PREFIX)
        ? { ...job, chapterPath: chapter.path }
        : job;
    });
    draft.work = { ...draft.work, chapters: catalog.map(({ id, name, chapterNumber }) => ({ id, name, chapterNumber })), selectedChapterIds };
    publish();
  })().catch(error => {
    draft.preparation = undefined;
    if (drafts.get(draft.work.id) === draft && !draft.cancelling) {
      if (isVpnPlanValidationError(error) && !draft.starting) {
        void cancelVpnDownloadDraft(draft.work.id)
          .catch(report)
          .finally(() => { report(error); });
      } else {
        draft.work = { ...draft.work, phase: "failed", error: describeError(error) };
        publish();
      }
    }
    throw error;
  });
  return draft.preparation;
}

function resetFailedDrafts(): void {
  for (const draft of drafts.values()) {
    if (draft.work.phase === "failed" && !draft.cancelling) draft.work = { ...draft.work, phase: "preparing", error: null };
  }
}

function retryPendingDrafts(): void {
  if (activeRun?.status !== "running" || deviceRestore || taskScheduler.getSnapshot().downloadFailureStops?.globalError) return;
  for (const draft of drafts.values()) {
    const batch = batches.get(draft.work.batchId);
    if (!batch || batch.materializing || batch.cancelRequested || draft.starting || draft.planId || draft.cancelling || draft.work.userPaused || draft.work.phase === "failed") continue;
    void startVpnDownloadDraft(draft.work.id).catch(error => {
      if (drafts.get(draft.work.id) !== draft) return;
      draft.work = { ...draft.work, phase: "failed", error: describeError(error) };
      publish();
    });
  }
}

/** Explicit assignments are bounded by the active worker limit; automatic chunks are not. */
function requireDraftStartSettings(assignmentCount?: number) {
  requireNoStorageFailure();
  const settings = useVpnDownloadStore.getState();
  if (settings.mode === "off" || !snapshot.capabilities.supported || (settings.mode === "parallel" && !snapshot.capabilities.parallelSupported)) {
    throw new Error("Automatic VPN downloads are disabled or unsupported.");
  }
  const cap = effectiveWorkerLimit(settings);
  if (assignmentCount !== undefined && (!assignmentCount || assignmentCount > cap)) throw new Error("VPN range count exceeds the configured worker limit.");
  return { mode: settings.mode, captchaPolicy: settings.captchaPolicy, cloudflarePolicy: settings.cloudflarePolicy };
}

export async function startVpnDownloadDraft(draftId: string, assignments?: readonly VpnDownloadRangeAssignment[]): Promise<void> {
  await initializeVpnDownloadRuntime();
  requireNoDeviceRestore();
  const draft = drafts.get(draftId);
  if (!draft || draft.starting || draft.planId) throw new Error("VPN draft is unavailable or already starting.");
  if (draft.work.userPaused) return;
  if (assignments) requireDraftStartSettings(assignments.length);
  const stopEpoch = automaticStopEpoch;
  draft.starting = "profiles";
  try {
    await prepareDraft(draft);
    if (drafts.get(draftId) !== draft || draft.cancelling || draft.work.userPaused || stopEpoch !== automaticStopEpoch) return;
    if (useVpnDownloadStore.getState().mode === "off") return;
    // Chunks lease a server only when a worker takes them, so their count follows the selection, not the workers or the saved pool.
    const count = assignments?.length ?? vpnDownloadChunkCount(draft.work.selectedChapterIds.length);
    const settings = requireDraftStartSettings(assignments?.length);
    draft.starting = "publishing";
    const ranges = planVpnDownloadRanges(draft.work.chapters, draft.work.selectedChapterIds, count, assignments);
    const id = `vpn-plan-${crypto.randomUUID()}`;
    const batch = batches.get(draft.work.batchId)!;
    const plan: VpnDownloadPlan = { id, batchId: batch.runBatchId, pluginId: draft.work.pluginId, novelId: draft.work.novelId, title: draft.work.title,
      mode: settings.mode, policies: { captcha: activeRun?.options.captchaPolicy ?? settings.captchaPolicy, cloudflare: activeRun?.options.cloudflarePolicy ?? settings.cloudflarePolicy }, createdAt: Date.now(), revision: 0,
      ranges: ranges.map((range, index) => ({ ...range, id: `${id}-${index}`, profileId: null, profileHash: null,
        checkpoint: 0, phase: "paused", userPaused: false, pauseReason: null, attemptedProfileIds: [], attemptProfileId: null, generation: 0, challenge: null })),
    };
    const jobs = draft.jobs.map(job => ({ ...job, batchId: batch.runBatchId, vpnBatchId: batch.runBatchId, batchTitle: draft.work.title,
      vpnPlanId: id, vpnRangeId: plan.ranges.find(range => range.selectedChapterIds.includes(job.id))!.id }));
    batch.planIds.add(id);
    draft.planId = id;
    try { await coordinator.start(plan, jobs); } catch (error) {
      batch.planIds.delete(id); batch.planResults.delete(id); draft.planId = undefined; throw error;
    }
    if (draft.cancelling) { await draft.cancelling; return; }
    drafts.delete(draftId); batch.draftIds.delete(draftId);
    publish({ chapterLabels: { ...snapshot.chapterLabels, [id]: Object.fromEntries(draft.work.chapters.map(chapter => [chapter.id, chapter.name])) } });
    syncBatches();
  } catch (error) {
    if (isVpnPlanValidationError(error) && drafts.get(draftId) === draft && !draft.cancelling) {
      draft.starting = false;
      await cancelVpnDownloadDraft(draftId).catch(report);
      report(error);
    }
    throw error;
  } finally {
    draft.starting = false;
  }
}

export function cancelVpnDownloadDraft(draftId: string): Promise<void> {
  const draft = drafts.get(draftId);
  if (!draft) return Promise.resolve();
  if (draft.cancelling) return draft.cancelling;
  const finish = () => {
    if (drafts.get(draftId) !== draft) return;
    drafts.delete(draftId);
    const batch = batches.get(draft.work.batchId);
    if (batch) {
      if (draft.planId) { batch.planIds.delete(draft.planId); batch.planResults.delete(draft.planId); }
      batch.draftIds.delete(draftId); batch.cancelled += draft.jobs.length;
    }
    releaseFinishedWorkHold(draft.work.pluginId, draft.work.novelId);
    syncBatches();
    if (batch?.cancelRequested && !batch.cancellation) cancelBatch(batch.id);
  };
  const batch = batches.get(draft.work.batchId);
  const cancelling = (async () => {
    await batch?.persistence;
    if (draft.planId) await coordinator.cancelPlan(draft.planId);
    if (batch) await persistVpnDownload("cancelling pending VPN jobs", async () => {
      await cancelPendingVpnDownloadJobs(batch.runBatchId, draft.jobs.map(job => job.id));
      downloadRecovery.forget(draft.jobs.map(downloadRecoveryKey), true);
    });
    finish();
  })();
  draft.cancelling = cancelling;
  void cancelling.catch(error => {
    if (draft.cancelling === cancelling) draft.cancelling = undefined;
    report(error);
  });
  return cancelling;
}

function cancelBatch(id: string): boolean {
  const observer = chapterObservers.get(id);
  if (observer) { observer(); return true; }
  const batch = batches.get(id);
  if (!batch) return false;
  if (batch.cancellation) return true;
  batch.cancelRequested = true;
  batch.materializing = true;
  batch.cancellation = (async () => {
    await batch.persistence;
    const pending = [...batch.draftIds].map(id => drafts.get(id)).filter((draft): draft is PendingDraft => Boolean(draft));
    for (const draft of pending) cancelVpnDownloadDraft(draft.work.id);
    await Promise.all(pending.map(draft => draft.cancelling));
    for (const planId of batch.planIds) await coordinator.cancelPlan(planId);
    // Drafts and plans removed their currently owned jobs above. A completed
    // chapter from this batch may already belong to a later explicit request.
    for (const job of batch.jobs) if (job.novelId) releaseFinishedWorkHold(job.pluginId, job.novelId);
    batch.materializing = false;
    syncBatches();
  })();
  const cancellation = batch.cancellation;
  void cancellation.catch(error => {
    if (batch.cancellation === cancellation) batch.cancellation = undefined;
    report(error);
  });
  return true;
}

function restoredVpnDownloadRecoveryState() {
  if (!vpnRuntimeRestored) return null;
  const keys = new Set<string>();
  const sourceIds = new Set<string>();
  for (const draft of drafts.values()) {
    if (draft.jobs.length > 0) sourceIds.add(draft.work.pluginId);
    for (const job of draft.jobs) keys.add(downloadRecoveryKey(job));
  }
  for (const plan of coordinator.getPlans()) {
    for (const range of plan.ranges) {
      if (range.phase === "cancelled") continue;
      const remaining = range.selectedChapterIds.slice(range.checkpoint);
      if (remaining.length > 0) sourceIds.add(plan.pluginId);
      for (const id of remaining) keys.add(downloadRecoveryKey({ id }));
    }
  }
  for (const job of activeRun?.waitingHandover.values() ?? []) {
    keys.add(downloadRecoveryKey(job));
    sourceIds.add(job.pluginId);
  }
  return { keys, sourceIds };
}

installChapterDownloadBatchInterceptor({
  enqueue: enqueueBatch,
  enqueueChapter: enqueueSingleChapter,
  cancel: cancelBatch,
  isQueued: id => ownedUnfinishedChapterIds.has(id),
  getRestoredRecoveryState: restoredVpnDownloadRecoveryState,
});

export async function resumeVpnDownloadRange(planId: string, rangeId: string, restartPass = false): Promise<void> {
  await initializeVpnDownloadRuntime();
  requireNoDeviceRestore();
  requireNoStorageFailure();
  if (useVpnDownloadStore.getState().mode === "off" || !snapshot.capabilities.supported) throw new Error("Automatic VPN downloads are disabled or unsupported.");
  await coordinator.resumeRange(planId, rangeId, { restartPass });
}
export async function resumeVpnDownloadRanges(ranges: readonly VpnDownloadRangeTarget[]): Promise<void> {
  await initializeVpnDownloadRuntime();
  requireNoDeviceRestore();
  requireNoStorageFailure();
  if (useVpnDownloadStore.getState().mode === "off" || !snapshot.capabilities.supported) throw new Error("Automatic VPN downloads are disabled or unsupported.");
  await coordinator.resumeRanges(ranges);
}
export async function skipFailedVpnDownloadRange(planId: string, rangeId: string): Promise<void> {
  await skipFailedVpnDownloadRanges([{ planId, rangeId }]);
}
export async function skipFailedVpnDownloadRanges(ranges: readonly VpnDownloadRangeTarget[]): Promise<void> {
  await initializeVpnDownloadRuntime();
  requireNoDeviceRestore();
  requireNoStorageFailure();
  if (useVpnDownloadStore.getState().mode === "off" || !snapshot.capabilities.supported) throw new Error("Automatic VPN downloads are disabled or unsupported.");
  const affectedWorks = new Map<string, { pluginId: string; novelId: number }>();
  const targetPlanIds = new Set(ranges.map(range => range.planId));
  for (const plan of coordinator.getPlans()) {
    if (targetPlanIds.has(plan.id)) {
      affectedWorks.set(JSON.stringify([plan.pluginId, plan.novelId]), { pluginId: plan.pluginId, novelId: plan.novelId });
    }
  }
  try {
    await coordinator.skipFailedChapters(ranges);
  } finally {
    for (const { pluginId, novelId } of affectedWorks.values()) {
      releaseFinishedWorkHold(pluginId, novelId);
    }
  }
}
export async function reallowVpnDownloadBatchProfile(batchId: string, ip: string, expectedRevision: number): Promise<void> {
  await initializeVpnDownloadRuntime();
  requireNoDeviceRestore();
  await coordinator.reallowProfile(batchId, ip, expectedRevision);
}
export async function notifyVpnDownloadProfilesChanged(): Promise<void> {
  await initializeVpnDownloadRuntime();
  requireNoDeviceRestore();
  await coordinator.profilesChanged();
}
export async function pauseVpnDownloadRange(planId: string, rangeId: string): Promise<void> {
  await initializeVpnDownloadRuntime();
  activeRun?.resumeRangeIds.delete(JSON.stringify([planId, rangeId]));
  await coordinator.pauseRange(planId, rangeId);
}
export async function cancelVpnDownloadRange(planId: string, rangeId: string): Promise<void> {
  await initializeVpnDownloadRuntime();
  const plan = coordinator.getPlans().find(plan => plan.id === planId);
  await coordinator.cancelRange(planId, rangeId);
  if (plan) releaseFinishedWorkHold(plan.pluginId, plan.novelId);
}
export async function openVpnDownloadVerification(planId: string, rangeId: string): Promise<void> {
  await initializeVpnDownloadRuntime();
  if (!await coordinator.openVerification(planId, rangeId)) throw new Error("The owning VPN verification session is no longer available. Resume the range first.");
}
