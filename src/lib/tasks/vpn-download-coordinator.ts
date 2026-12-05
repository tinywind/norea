import type { DownloadRecoveryAction } from "../../store/download-recovery";
import { isAbortError } from "../abort";
import { yieldToEventLoop } from "../event-loop";
import { isPluginVpnUnavailableError } from "../plugin-vpn/traffic";
import { PluginVpnTransportError } from "../plugin-vpn/transport";
import { sourceAccessScopeKey, type SourceAccessChallenge } from "../plugins/source-access";
import type { ChapterDownloadJob } from "./chapter-download";
import {
  classifyDownloadFailure,
  isContentRejectedFailure,
  isSkippableIncompleteMediaFailure,
  isSourceForbiddenFailure,
  isSourceSiteMovedFailure,
  type DownloadFailureClass,
} from "./download-failure";
import { isHttpNotFoundError } from "../http/status-error";
import { isDownloadRecoveryHold, isDownloadRecoveryNextProfile, isDownloadRecoveryReconnect } from "./download-recovery";
import type { SourceAccessBlock } from "./source-access-gate";
import { isTaskUserCancelledError } from "./task-errors";
import type { ChapterDownloadPhase, TaskHandle } from "./task-types";
import type {
  VpnDownloadPauseReason, VpnDownloadPlan, VpnDownloadProfile, VpnDownloadProfileCandidate, VpnDownloadProfileIssue, VpnDownloadProfileIssueCause,
  VpnDownloadProfileIssueInput, VpnDownloadRangeState, VpnDownloadRangeTarget, VpnDownloadWorkerRef,
} from "./vpn-download-types";
import { isVpnDownloadWorkerSlot, MAX_VPN_DOWNLOAD_WORKERS } from "./vpn-download-types";

export interface ResumeVpnDownloadRangesOptions {
  resumeRecovery?: boolean;
  canContinue?: () => boolean;
  onRangeResumed?: (target: VpnDownloadRangeTarget) => void;
}

/** A saved chapter failure. Earlier automatic retry deadlines never authorize a new attempt. */
export interface VpnDownloadChapterFailure {
  failureClass: DownloadFailureClass;
  nextRetryAt: number | null;
}

export interface VpnDownloadNotice {
  planId: string;
  rangeId: string;
  reason: string;
  error?: unknown;
}

/** All worker operations are generation-scoped; task promises include body and source-owned assets. */
export interface VpnDownloadRuntime {
  generationFloor(): Promise<number>;
  loadPlans(): Promise<VpnDownloadPlan[]>;
  createPlan(plan: VpnDownloadPlan, jobs: readonly ChapterDownloadJob[]): Promise<void>;
  loadJobs(planId: string, rangeId: string): Promise<ChapterDownloadJob[]>;
  updatePlan(plan: VpnDownloadPlan, expectedRevision: number, options?: { restartPassRangeId: string }): Promise<VpnDownloadPlan>;
  settleChapter(planId: string, rangeId: string, chapterId: number, expectedGeneration: number): Promise<VpnDownloadPlan>;
  cancelRange(planId: string, rangeId: string): Promise<VpnDownloadPlan>;
  cancelPlan(planId: string): Promise<void>;
  listProfiles(): Promise<readonly VpnDownloadProfile[]>;
  loadProfileIssues(batchId: string): Promise<VpnDownloadProfileIssue[]>;
  recordProfileIssue(input: VpnDownloadProfileIssueInput): Promise<VpnDownloadProfileIssue>;
  reallowProfile(batchId: string, ip: string, expectedRevision: number): Promise<VpnDownloadProfileIssue>;
  reservedProfileIds(): readonly string[];
  /** A foreground browser owns the shared profile until its explicit interaction ends. */
  canSwitchProfile?(): boolean;
  resumeRecovery?(jobs: readonly Pick<ChapterDownloadJob, "id" | "pluginId">[]): void;
  forgetRecovery?(chapterIds: readonly number[]): void;
  recoveryProfile?(job: ChapterDownloadJob): { id: string; hash: string | null } | null;
  /** Whether the job's recovery policy permits switching to another VPN profile after a tunnel connection failure. */
  allowsConnectionProfileFailover?(job: ChapterDownloadJob): boolean;
  networkRecovery?(job: ChapterDownloadJob, profile: VpnDownloadProfile): { action: DownloadRecoveryAction | null; usedProfileIds: readonly string[] };
  connectWorker(worker: VpnDownloadWorkerRef, profile: VpnDownloadProfile, signal: AbortSignal, job?: ChapterDownloadJob): Promise<"connected" | "authentication-required">;
  /** Untested servers to try; empty when automatic servers are off or the list refresh is throttled. */
  findProfileCandidates(options: { poolEmpty: boolean; excludedIps?: ReadonlySet<string> }): Promise<readonly VpnDownloadProfileCandidate[]>;
  /** Test-connects one candidate; true when it passed and joined the automatic pool. The runtime reports its own errors. */
  testProfileCandidate(candidate: VpnDownloadProfileCandidate, signal: AbortSignal): Promise<boolean>;
  /** Records a worker tunnel outcome so repeatedly failing automatic servers retire. */
  recordProfileResult(profile: VpnDownloadProfile, connected: boolean): void;
  disconnectWorker(worker: VpnDownloadWorkerRef): Promise<void>;
  showWorker(worker: VpnDownloadWorkerRef, url: string): Promise<void>;
  enqueueChapter(job: ChapterDownloadJob, worker: VpnDownloadWorkerRef, planId: string): TaskHandle<unknown>;
  /** Completes a server body before source access; false authorizes the existing source path. */
  tryServerChapter?(job: ChapterDownloadJob, signal: AbortSignal, onPhase?: (phase: ChapterDownloadPhase) => void): Promise<boolean>;
  /** Reads the persisted failure before dispatch so reopening cannot retry a failed chapter. */
  loadChapterFailure(job: ChapterDownloadJob): Promise<VpnDownloadChapterFailure | undefined>;
  /** Persists a failed chapter attempt without scheduling another attempt. */
  recordChapterFailure(job: ChapterDownloadJob, error: unknown): Promise<VpnDownloadChapterFailure>;
  clearChapterFailure(chapterId: number): Promise<void>;
  clearChapterFailures?(chapterIds: readonly number[]): Promise<void>;
  /** Persists download-goal exclusions for user-skipped chapters before clearing their failures. */
  excludeFromDownloadGoals?(chapterIds: readonly number[]): Promise<void>;
  reportFailure(error: unknown, sourceId?: string, worker?: VpnDownloadWorkerRef): void;
  cancelTask(taskId: string): void | Promise<void>;
  waitForTask(taskId: string, worker: VpnDownloadWorkerRef): Promise<void>;
  requestVerification(taskId: string, worker: VpnDownloadWorkerRef, challenge: SourceAccessChallenge): boolean;
  isOnline(): boolean;
  notice(notice: VpnDownloadNotice): void;
}

interface WorkerLease {
  owner: RangeRuntime;
  ref: VpnDownloadWorkerRef;
  profile: VpnDownloadProfile;
  abort: AbortController;
  connected: boolean;
  closing?: Promise<void>;
  cleanupError?: unknown;
}

type ChapterResult = { ok: true } | { ok: false; error: unknown };

interface EnrolledChapter {
  handle: TaskHandle<unknown>;
  lease: WorkerLease;
  epoch: number;
  owned: boolean;
  settled: Promise<void>;
  cancellation?: Promise<void>;
}

interface RangeRun {
  epoch: number;
  mode: "server" | "vpn";
  /** Holds one VPN dispatch budget unit between scheduling and slot allocation. */
  dispatching: boolean;
  /** True once tryServerChapter reports an active Content Server transfer in this run. */
  serverDownloading: boolean;
}

interface RangeRuntime {
  planId: string;
  rangeId: string;
  index: number;
  epoch: number;
  intent: boolean;
  userHeld: boolean;
  failureReason?: VpnDownloadPauseReason;
  manual: boolean;
  networkHeld: boolean;
  jobs: Map<number, ChapterDownloadJob> | null;
  worker?: WorkerLease;
  task?: EnrolledChapter;
  run?: RangeRun;
  serverCheck?: { abort: AbortController; settled: Promise<void> };
  serverMiss?: { chapterId: number; epoch: number };
  /** The epoch whose latest server check succeeded without a VPN worker, so probes wait for serverBudget. */
  serverBackedEpoch?: number;
  transition: Promise<void>;
  /** Leased candidates this range waits for; empty while it waits for discovery. */
  waitingProfiles?: string[];
  awaitingDiscovery?: boolean;
  /** The epoch whose discovery already ran without yielding an eligible profile. */
  discoveredEpoch?: number;
}

interface HaltRangeTarget {
  range: RangeRuntime;
  reason: VpnDownloadPauseReason;
  userPaused: boolean;
  disconnect: boolean;
  intent: boolean;
}

interface ActiveDiscovery {
  promise: Promise<void>;
  abort: AbortController;
  poolEmpty: boolean;
  covered: Set<RangeRuntime>;
  emptyBatches: Set<string>;
}

interface DiscoveryRequest {
  range: RangeRuntime;
  poolEmpty: boolean;
  batchPoolEmpty: boolean;
}

const MAX_PROFILE_TESTS = 3;
const BULK_PLAN_YIELD_INTERVAL = 16;

const clone = <T>(value: T): T => structuredClone(value);
const terminal = (range: VpnDownloadRangeState): boolean => range.phase === "completed" || range.phase === "cancelled";
const key = (planId: string, rangeId: string): string => JSON.stringify([planId, rangeId]);
const addAttempt = (range: VpnDownloadRangeState, profileId: string): void => {
  if (!range.attemptedProfileIds.includes(profileId)) range.attemptedProfileIds.push(profileId);
};
const consumeReallow = (range: VpnDownloadRangeState, profileId: string, issue: VpnDownloadProfileIssue | undefined): void => {
  if (issue?.excluded !== false) return;
  range.consumedReallowRevisions = {
    ...range.consumedReallowRevisions,
    [profileId]: Math.max(range.consumedReallowRevisions?.[profileId] ?? 0, issue.revision),
  };
};
const isRetryableScraperFailure = (error: unknown): boolean => {
  if (isSourceSiteMovedFailure(error)) return false;
  const cause = error instanceof PluginVpnTransportError ? error.cause : error;
  return cause instanceof Error &&
    /^(?:webview_(?:fetch|extract): (?:timeout|timed out)\b|Android scraper (?:fetch|extract) timed out$|scraper: browser (?:fetch|navigation) to https?:\/\/\S+ timed out after \d+ms$|scraper: timed out preparing (?:fetch|extract) context https?:\/\/\S+$|scraper: navigation failed \(-11\): net::ERR_TUNNEL_CONNECTION_FAILED at https?:\/\/)/i.test(cause.message);
};

/** A source refusal excludes its range from automatic and run-level resumption. */
export function isVpnDownloadForbiddenHeld(range: VpnDownloadRangeState): boolean {
  return range.challenge?.kind === "forbidden" || range.pauseReason === "site-forbidden";
}

const SOURCE_STOP_PAUSES: ReadonlySet<VpnDownloadPauseReason> = new Set([
  "source-site-moved",
  "content-rejected",
]);

const FAILURE_PAUSES: ReadonlySet<VpnDownloadPauseReason> = new Set([
  "chapter-failed", "download-failed", "runtime-error", "authentication-required", "verification-unavailable",
  "challenge-captcha", "challenge-cloudflare", "manual-verification", "profile-unavailable",
  "source-site-moved", "content-rejected",
]);

/** A failed range waits for an explicit range resume, including across restarts and bulk actions. */
export function isVpnDownloadFailureHeld(range: VpnDownloadRangeState): boolean {
  return isVpnDownloadForbiddenHeld(range) || (range.pauseReason !== null && FAILURE_PAUSES.has(range.pauseReason));
}

function freezePlan(input: VpnDownloadPlan): VpnDownloadPlan {
  const plan = clone(input);
  for (const range of plan.ranges) {
    Object.freeze(range.chapterIds);
    Object.freeze(range.selectedChapterIds);
    Object.freeze(range.attemptedProfileIds);
    if (range.consumedReallowRevisions) Object.freeze(range.consumedReallowRevisions);
    if (range.challenge) Object.freeze(range.challenge);
    Object.freeze(range);
  }
  Object.freeze(plan.ranges);
  Object.freeze(plan.policies);
  return Object.freeze(plan);
}

export class VpnDownloadCoordinator {
  private readonly plans = new Map<string, VpnDownloadPlan>();
  private readonly ranges = new Map<string, RangeRuntime>();
  private readonly enrolled = new Map<string, RangeRuntime>();
  private readonly writes = new Map<string, Promise<void>>();
  private readonly cancellingPlans = new Set<string>();
  private readonly pausedWorks = new Set<string>();
  private readonly stoppedSources = new Map<string, VpnDownloadPauseReason>();
  private readonly profileIssues = new Map<string, Map<string, VpnDownloadProfileIssue>>();
  private readonly issueLoads = new Map<string, Promise<void>>();
  private readonly pendingExclusions = new Map<string, VpnDownloadProfileIssueInput>();
  private readonly issueWrites = new Map<string, Promise<void>>();
  private readonly slots: (WorkerLease | undefined)[] = Array.from({ length: MAX_VPN_DOWNLOAD_WORKERS });
  private readonly listeners = new Set<() => void>();
  private snapshot: readonly VpnDownloadPlan[] = Object.freeze([]);
  private generation = 0;
  private generationSeed?: Promise<void>;
  private online: boolean;
  private scheduled = false;
  private restoring = false;
  private automaticStopEpoch = 0;
  private workerLimit = 2;
  private readonly probes = new Set<number>();
  private activeDiscovery?: ActiveDiscovery;
  private readonly connectedProfiles = new Map<string, number>();
  private successSequence = 0;
  private readonly failedProfiles = new Map<string, number>();

  constructor(private readonly runtime: VpnDownloadRuntime) {
    this.online = runtime.isOnline();
  }

  getPlans = (): readonly VpnDownloadPlan[] => this.snapshot;

  setWorkerLimit(limit: number): void {
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_VPN_DOWNLOAD_WORKERS) {
      throw new Error("VPN worker count must be an integer from 1 through 10.");
    }
    if (this.workerLimit === limit) return;
    this.workerLimit = limit;
    this.schedule();
  }

  browserActivityChanged(): void { this.schedule(); }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  async restore(): Promise<void> {
    if (this.restoring || this.ranges.size) throw new Error("Restore VPN plans before starting workers.");
    this.restoring = true;
    let registered = false;
    try {
      const plans = await this.runtime.loadPlans();
      await this.seedGeneration();
      await Promise.all(plans.map(plan => this.loadProfileIssues(plan.batchId)));
      for (const plan of plans) {
        for (const range of plan.ranges) this.generation = Math.max(this.generation, range.generation);
      }
      await Promise.all(plans.map(plan => this.serialize(plan.id, async () => {
        const next = clone(plan);
        let changed = false;
        for (const range of next.ranges) {
          if (terminal(range)) continue;
          if (range.userPaused && range.pauseReason === "work-paused") {
            this.pausedWorks.add(JSON.stringify([plan.pluginId, plan.novelId]));
            continue;
          }
          if (isVpnDownloadFailureHeld(range)) {
            const reason = isVpnDownloadForbiddenHeld(range)
              ? range.challenge?.kind === "forbidden" ? "challenge-forbidden" : "site-forbidden"
              : range.pauseReason;
            if (reason && SOURCE_STOP_PAUSES.has(reason)) {
              this.stoppedSources.set(plan.pluginId, reason);
            }
            changed ||= range.phase !== "paused" || range.pauseReason !== reason;
            range.phase = "paused";
            range.pauseReason = reason;
            continue;
          }
          // User pauses and run holds (run Pause, VPN off, device-restore suspension) survive the restart unchanged.
          if (range.phase === "paused" && (range.userPaused || range.pauseReason === "automatic-off" || range.pauseReason === "chapter-failed")) continue;
          changed ||= range.phase !== "paused" || range.pauseReason !== "interrupted";
          range.phase = "paused";
          range.pauseReason = "interrupted";
        }
        this.register(changed ? await this.runtime.updatePlan(next, next.revision) : next, false, undefined, false);
        registered = true;
      })));
    } finally {
      this.restoring = false;
      if (registered) this.publish();
    }
  }

  async start(input: VpnDownloadPlan, inputJobs: readonly ChapterDownloadJob[]): Promise<void> {
    if (this.restoring) throw new Error("VPN plans are being restored.");
    const plan = clone(input);
    const stopEpoch = this.automaticStopEpoch;
    const jobs = clone([...inputJobs]);
    if (!this.online) {
      for (const range of plan.ranges) {
        if (terminal(range) || range.userPaused) continue;
        range.phase = "paused";
        range.pauseReason = "offline";
      }
    }
    await this.serialize(plan.id, async () => {
      if (this.plans.has(plan.id)) throw new Error("VPN download plan is already enrolled.");
      await this.seedGeneration();
      await this.loadProfileIssues(plan.batchId);
      await this.runtime.createPlan(plan, jobs);
      const workPaused = this.pausedWorks.has(JSON.stringify([plan.pluginId, plan.novelId]));
      const sourceStopReason = this.stoppedSources.get(plan.pluginId);
      const automatic = this.automaticStopEpoch === stopEpoch && !workPaused && !sourceStopReason;
      if (!automatic) {
        for (const range of plan.ranges) {
          if (terminal(range)) continue;
          range.phase = "paused";
          range.pauseReason = workPaused ? "work-paused" : sourceStopReason ?? "automatic-off";
          if (workPaused) range.userPaused = true;
        }
      }
      this.register(automatic ? plan : await this.runtime.updatePlan(plan, plan.revision), automatic, jobs);
    });
    this.schedule();
  }

  async resumeRange(planId: string, rangeId: string, options: { restartPass?: boolean; resumeRecovery?: boolean } = {}): Promise<void> {
    if (this.cancellingPlans.has(planId)) throw new Error("VPN download plan is being cancelled.");
    const range = this.requireRange(planId, rangeId);
    const plan = this.plans.get(planId)!;
    if (this.pausedWorks.has(JSON.stringify([plan.pluginId, plan.novelId]))) throw new Error("Resume the paused work before resuming its ranges.");
    const state = this.state(range);
    if (terminal(state)) return;
    if (range.manual) throw new Error("Finish manual VPN verification before resuming.");
    if (range.intent && range.run?.epoch === range.epoch && !range.networkHeld) return;
    let requestedEpoch = range.epoch;
    await this.settleTransition(range);
    if (!this.isEpoch(range, requestedEpoch) || this.cancellingPlans.has(planId)) return;
    if (options.restartPass) {
      const stopped = this.halt(range, state.pauseReason ?? "user-paused", state.userPaused, true, false);
      const stoppedEpoch = range.epoch;
      await stopped;
      if (!this.isEpoch(range, stoppedEpoch)) return;
      requestedEpoch = stoppedEpoch;
    }
    if (options.resumeRecovery !== false) this.resumeRecoveryForRanges([range]);
    if (isVpnDownloadFailureHeld(state) || state.userPaused) {
      const chapterId = state.selectedChapterIds[state.checkpoint];
      if (chapterId !== undefined) await this.runtime.clearChapterFailure(chapterId);
      if (!this.isEpoch(range, requestedEpoch)) return;
    }
    this.stoppedSources.delete(plan.pluginId);
    range.failureReason = undefined;
    range.intent = false;
    range.userHeld = false;
    range.networkHeld = !this.online;
    range.waitingProfiles = undefined;
    range.awaitingDiscovery = false;
    const epoch = ++range.epoch;
    await this.updateRange(range, next => {
      next.userPaused = false;
      next.phase = "paused";
      next.pauseReason = this.online ? null : "offline";
      if (options.restartPass) {
        next.generation = ++this.generation;
        next.attemptedProfileIds = [];
        delete next.consumedReallowRevisions;
        next.attemptProfileId = null;
      }
    }, epoch, options.restartPass);
    if (!this.isEpoch(range, epoch)) return;
    range.intent = true;
    range.networkHeld = !this.online;
    this.schedule();
  }

  async resumeRanges(
    targets: readonly VpnDownloadRangeTarget[],
    options: ResumeVpnDownloadRangesOptions = {},
  ): Promise<void> {
    if (!targets.length) return;
    const seen = new Set<string>();
    const candidates: { range: RangeRuntime; requestedEpoch: number }[] = [];
    let firstError: unknown;
    const recordError = (error: unknown): void => {
      if (firstError === undefined) firstError = error;
    };

    for (const target of targets) {
      const targetKey = key(target.planId, target.rangeId);
      if (seen.has(targetKey)) continue;
      seen.add(targetKey);
      if (this.cancellingPlans.has(target.planId)) {
        recordError(new Error("VPN download plan is being cancelled."));
        continue;
      }
      const range = this.ranges.get(targetKey);
      if (!range) {
        recordError(new Error("VPN download range is not enrolled."));
        continue;
      }
      const plan = this.plans.get(target.planId)!;
      if (this.pausedWorks.has(JSON.stringify([plan.pluginId, plan.novelId]))) {
        recordError(new Error("Resume the paused work before resuming its ranges."));
        continue;
      }
      const state = this.state(range);
      if (terminal(state)) continue;
      if (range.manual) {
        recordError(new Error("Finish manual VPN verification before resuming."));
        continue;
      }
      if (range.intent && range.run?.epoch === range.epoch && !range.networkHeld) continue;
      candidates.push({ range, requestedEpoch: range.epoch });
    }

    if (!candidates.length || options.canContinue?.() === false) {
      if (firstError !== undefined) throw firstError;
      return;
    }

    const settled: { range: RangeRuntime; requestedEpoch: number }[] = [];
    await Promise.all(candidates.map(async candidate => {
      try {
        await this.settleTransition(candidate.range);
      } catch (error) {
        recordError(error);
        return;
      }
      const { range, requestedEpoch } = candidate;
      if (!this.isEpoch(range, requestedEpoch) || this.cancellingPlans.has(range.planId)) return;
      const plan = this.plans.get(range.planId);
      if (!plan || this.pausedWorks.has(JSON.stringify([plan.pluginId, plan.novelId]))) return;
      const state = this.state(range);
      if (terminal(state) || range.manual) return;
      settled.push(candidate);
    }));

    if (!settled.length || options.canContinue?.() === false) {
      if (firstError !== undefined) throw firstError;
      return;
    }

    if (options.resumeRecovery !== false) {
      this.resumeRecoveryForRanges(settled.map(item => item.range));
    }

    const failureChapterIds = new Set<number>();
    for (const { range } of settled) {
      const state = this.state(range);
      if (isVpnDownloadFailureHeld(state) || state.userPaused) {
        const chapterId = state.selectedChapterIds[state.checkpoint];
        if (chapterId !== undefined) failureChapterIds.add(chapterId);
      }
    }
    if (failureChapterIds.size > 0) {
      await this.clearChapterFailures([...failureChapterIds]);
    }
    if (options.canContinue?.() === false) {
      if (firstError !== undefined) throw firstError;
      return;
    }

    const byPlan = new Map<string, { range: RangeRuntime; requestedEpoch: number }[]>();
    for (const item of settled) {
      const { range, requestedEpoch } = item;
      if (!this.isEpoch(range, requestedEpoch) || this.cancellingPlans.has(range.planId)) continue;
      const plan = this.plans.get(range.planId);
      if (!plan || this.pausedWorks.has(JSON.stringify([plan.pluginId, plan.novelId]))) continue;
      const state = this.state(range);
      if (terminal(state) || range.manual) continue;
      let group = byPlan.get(range.planId);
      if (!group) {
        group = [];
        byPlan.set(range.planId, group);
      }
      group.push(item);
    }

    const planEntries = [...byPlan.entries()];
    let dirty = false;
    let resumedAny = false;
    let processedInChunk = 0;
    try {
      for (let index = 0; index < planEntries.length; index++) {
        if (options.canContinue?.() === false) break;
        const [planId, group] = planEntries[index]!;
        const prepared: { range: RangeRuntime; epoch: number }[] = [];
        for (const { range, requestedEpoch } of group) {
          if (!this.isEpoch(range, requestedEpoch) || this.cancellingPlans.has(planId)) continue;
          const plan = this.plans.get(planId);
          if (!plan || this.pausedWorks.has(JSON.stringify([plan.pluginId, plan.novelId]))) continue;
          const state = this.state(range);
          if (terminal(state) || range.manual) continue;
          this.stoppedSources.delete(plan.pluginId);
          range.failureReason = undefined;
          range.intent = false;
          range.userHeld = false;
          range.networkHeld = !this.online;
          range.waitingProfiles = undefined;
          range.awaitingDiscovery = false;
          const epoch = ++range.epoch;
          prepared.push({ range, epoch });
        }
        if (!prepared.length) continue;

        const changed = await this.updatePlanRanges(
          planId,
          prepared.map(({ range, epoch }) => ({
            range,
            epoch,
            update: next => {
              next.userPaused = false;
              next.phase = "paused";
              next.pauseReason = this.online ? null : "offline";
            },
          })),
          { publish: false },
        );
        if (changed) dirty = true;
        for (const { range, epoch } of prepared) {
          if (!this.isEpoch(range, epoch)) continue;
          range.intent = true;
          range.networkHeld = !this.online;
          resumedAny = true;
          options.onRangeResumed?.({ planId: range.planId, rangeId: range.rangeId });
        }

        processedInChunk++;
        if (processedInChunk >= BULK_PLAN_YIELD_INTERVAL && index + 1 < planEntries.length) {
          processedInChunk = 0;
          await yieldToEventLoop();
        }
      }
    } finally {
      if (dirty) this.publish();
      if (resumedAny) this.schedule();
    }

    if (firstError !== undefined) throw firstError;
  }

  /** Settles the failing chapter at a chapter-failed range's checkpoint, excludes it from automatic download goals, clears its failure/recovery state, and resumes remaining chapters. */
  skipFailedChapter(planId: string, rangeId: string): Promise<void> {
    return this.skipFailedChapters([{ planId, rangeId }]);
  }

  /** Batches skipping the failing checkpoint chapter across paused chapter-failed ranges without saturating SQLite or the renderer. */
  async skipFailedChapters(
    targets: readonly VpnDownloadRangeTarget[],
    options: { canContinue?: () => boolean } = {},
  ): Promise<void> {
    if (!targets.length) return;
    const seen = new Set<string>();
    const candidates: { range: RangeRuntime; requestedEpoch: number }[] = [];
    let firstError: unknown;
    const recordError = (error: unknown): void => {
      if (firstError === undefined) firstError = error;
    };

    for (const target of targets) {
      const targetKey = key(target.planId, target.rangeId);
      if (seen.has(targetKey)) continue;
      seen.add(targetKey);
      if (this.cancellingPlans.has(target.planId)) {
        recordError(new Error("VPN download plan is being cancelled."));
        continue;
      }
      const range = this.ranges.get(targetKey);
      if (!range) {
        recordError(new Error("VPN download range is not enrolled."));
        continue;
      }
      const plan = this.plans.get(target.planId)!;
      if (this.pausedWorks.has(JSON.stringify([plan.pluginId, plan.novelId]))) {
        recordError(new Error("Resume the paused work before resuming its ranges."));
        continue;
      }
      const state = this.state(range);
      if (terminal(state)) continue;
      if (range.manual) {
        recordError(new Error("Finish manual VPN verification before resuming."));
        continue;
      }
      if (
        state.phase !== "paused" ||
        state.pauseReason !== "chapter-failed" ||
        state.selectedChapterIds[state.checkpoint] === undefined
      ) continue;
      candidates.push({ range, requestedEpoch: range.epoch });
    }

    if (!candidates.length || options.canContinue?.() === false) {
      if (firstError !== undefined) throw firstError;
      return;
    }

    const settled: { range: RangeRuntime; requestedEpoch: number }[] = [];
    await Promise.all(candidates.map(async candidate => {
      try {
        await this.settleTransition(candidate.range);
      } catch (error) {
        recordError(error);
        return;
      }
      const { range, requestedEpoch } = candidate;
      if (!this.isEpoch(range, requestedEpoch) || this.cancellingPlans.has(range.planId)) return;
      const plan = this.plans.get(range.planId);
      if (!plan || this.pausedWorks.has(JSON.stringify([plan.pluginId, plan.novelId]))) return;
      const state = this.state(range);
      if (
        terminal(state) ||
        range.manual ||
        range.worker !== undefined ||
        state.phase !== "paused" ||
        state.pauseReason !== "chapter-failed" ||
        state.selectedChapterIds[state.checkpoint] === undefined
      ) return;
      settled.push(candidate);
    }));

    if (!settled.length || options.canContinue?.() === false) {
      if (firstError !== undefined) throw firstError;
      return;
    }

    const byPlan = new Map<string, { range: RangeRuntime; requestedEpoch: number }[]>();
    for (const item of settled) {
      let group = byPlan.get(item.range.planId);
      if (!group) {
        group = [];
        byPlan.set(item.range.planId, group);
      }
      group.push(item);
    }

    const planEntries = [...byPlan.entries()];
    const settledChapterIds: number[] = [];
    const rangesToResume: { range: RangeRuntime; epoch: number }[] = [];
    let dirty = false;
    let resumedAny = false;
    let processedInChunk = 0;

    try {
      for (let index = 0; index < planEntries.length; index++) {
        if (options.canContinue?.() === false) break;
        const [planId, group] = planEntries[index]!;
        const prepared: { range: RangeRuntime; epoch: number; chapterId: number; generation: number }[] = [];
        for (const { range, requestedEpoch } of group) {
          if (!this.isEpoch(range, requestedEpoch) || this.cancellingPlans.has(planId)) continue;
          const plan = this.plans.get(planId);
          if (!plan || this.pausedWorks.has(JSON.stringify([plan.pluginId, plan.novelId]))) continue;
          const state = this.state(range);
          const chapterId = state.selectedChapterIds[state.checkpoint];
          if (
            terminal(state) ||
            range.manual ||
            range.worker !== undefined ||
            state.phase !== "paused" ||
            state.pauseReason !== "chapter-failed" ||
            chapterId === undefined
          ) continue;
          range.failureReason = undefined;
          range.intent = false;
          range.userHeld = false;
          range.networkHeld = !this.online;
          range.waitingProfiles = undefined;
          range.awaitingDiscovery = false;
          const epoch = ++range.epoch;
          prepared.push({ range, epoch, chapterId, generation: state.generation });
        }
        if (!prepared.length) continue;

        const settledForPlan: { range: RangeRuntime; epoch: number }[] = [];
        await this.serialize(planId, async () => {
          for (const item of prepared) {
            if (!this.isEpoch(item.range, item.epoch) || this.cancellingPlans.has(planId)) continue;
            const currentState = this.state(item.range);
            if (
              terminal(currentState) ||
              currentState.phase !== "paused" ||
              currentState.pauseReason !== "chapter-failed" ||
              currentState.selectedChapterIds[currentState.checkpoint] !== item.chapterId ||
              currentState.generation !== item.generation
            ) continue;
            const saved = await this.runtime.settleChapter(planId, item.range.rangeId, item.chapterId, item.generation);
            this.install(saved, false);
            item.range.jobs?.delete(item.chapterId);
            if (item.range.serverMiss?.chapterId === item.chapterId) item.range.serverMiss = undefined;
            settledChapterIds.push(item.chapterId);
            settledForPlan.push({ range: item.range, epoch: item.epoch });
            dirty = true;
          }
        });

        if (settledForPlan.length) {
          const changed = await this.updatePlanRanges(
            planId,
            settledForPlan.map(({ range, epoch }) => ({
              range,
              epoch,
              update: next => {
                next.userPaused = false;
                if (terminal(next)) {
                  next.pauseReason = null;
                } else {
                  next.phase = "paused";
                  next.pauseReason = this.online ? null : "offline";
                }
              },
            })),
            { publish: false },
          );
          if (changed) dirty = true;
          for (const item of settledForPlan) {
            if (!this.isEpoch(item.range, item.epoch) || terminal(this.state(item.range))) continue;
            rangesToResume.push(item);
          }
        }

        processedInChunk++;
        if (processedInChunk >= BULK_PLAN_YIELD_INTERVAL && index + 1 < planEntries.length) {
          processedInChunk = 0;
          await yieldToEventLoop();
        }
      }
    } finally {
      const uniqueSettledChapterIds = [...new Set(settledChapterIds)];
      if (uniqueSettledChapterIds.length > 0) {
        try {
          this.runtime.forgetRecovery?.(uniqueSettledChapterIds);
        } catch (recoveryError) {
          recordError(recoveryError);
        }
      }
      if (rangesToResume.length > 0) {
        try {
          this.resumeRecoveryForRanges(rangesToResume.map(item => item.range));
        } catch (recoveryError) {
          recordError(recoveryError);
        }
      }
      if (uniqueSettledChapterIds.length > 0) {
        let excluded = true;
        if (this.runtime.excludeFromDownloadGoals) {
          try {
            await this.runtime.excludeFromDownloadGoals(uniqueSettledChapterIds);
          } catch (excludeError) {
            excluded = false;
            recordError(excludeError);
          }
        }
        if (excluded) {
          try {
            await this.clearChapterFailures(uniqueSettledChapterIds);
          } catch (clearError) {
            recordError(clearError);
          }
        }
      }
      if (options.canContinue?.() !== false) {
        for (const { range, epoch } of rangesToResume) {
          if (!this.isEpoch(range, epoch) || terminal(this.state(range))) continue;
          range.intent = true;
          range.networkHeld = !this.online;
          resumedAny = true;
        }
      }
      if (dirty) this.publish();
      if (resumedAny) this.schedule();
    }

    if (firstError !== undefined) throw firstError;
  }

  pauseRange(planId: string, rangeId: string): Promise<void> {
    const range = this.requireRange(planId, rangeId);
    range.manual = false;
    return this.halt(range, "user-paused", true, true, false);
  }

  pauseWork(pluginId: string, novelId: number): Promise<void> {
    const matching = [...this.ranges.values()].filter(range => {
      const plan = this.plans.get(range.planId)!;
      return plan.pluginId === pluginId && plan.novelId === novelId;
    });
    const ranges = matching.filter(range => {
      const state = this.state(range);
      return !terminal(state) && !(state.phase === "paused" && isVpnDownloadFailureHeld(state)) &&
        (!state.userPaused || state.pauseReason === "work-paused");
    });
    if (!ranges.length && matching.length) return Promise.resolve();
    this.pausedWorks.add(JSON.stringify([pluginId, novelId]));
    return this.haltRanges(ranges.map(range => {
      range.manual = false;
      return { range, reason: "work-paused", userPaused: true, disconnect: true, intent: false };
    }));
  }

  async resumeWork(pluginId: string, novelId: number, canContinue: () => boolean): Promise<void> {
    this.pausedWorks.delete(JSON.stringify([pluginId, novelId]));
    const targets: VpnDownloadRangeTarget[] = [];
    for (const plan of this.getPlans()) {
      if (plan.pluginId !== pluginId || plan.novelId !== novelId) continue;
      for (const range of plan.ranges) {
        if (range.phase === "paused" && !isVpnDownloadFailureHeld(range) &&
          (range.pauseReason === "work-paused" || !range.userPaused && range.pauseReason !== "profiles-exhausted")) {
          if (this.ranges.has(key(plan.id, range.id))) targets.push({ planId: plan.id, rangeId: range.id });
        }
      }
    }
    if (!canContinue() || !targets.length) return;
    await this.resumeRanges(targets, { canContinue });
  }

  clearWorkHolds(): void {
    this.pausedWorks.clear();
    this.stoppedSources.clear();
  }
  clearWorkHold(pluginId: string, novelId: number): void { this.pausedWorks.delete(JSON.stringify([pluginId, novelId])); }

  async reallowProfile(batchId: string, ip: string, expectedRevision: number): Promise<void> {
    const epochs = new Map([...this.ranges.values()].map(range => [range, range.epoch]));
    await this.loadProfileIssues(batchId);
    if (this.pendingExclusions.has(key(batchId, ip))) throw new Error("A new VPN profile failure is still being recorded.");
    const issue = await this.runtime.reallowProfile(batchId, ip, expectedRevision);
    const issues = this.profileIssues.get(batchId)!;
    if ((issues.get(ip)?.revision ?? 0) < issue.revision) issues.set(ip, clone(issue));
    this.activeDiscovery?.emptyBatches.delete(batchId);
    const targets = [...this.ranges.values()]
      .filter(range => {
        const state = this.state(range);
        const plan = this.plans.get(range.planId)!;
        if (plan.batchId === batchId) {
          range.waitingProfiles = undefined;
          range.discoveredEpoch = undefined;
        }
        return epochs.get(range) === range.epoch && !range.userHeld && plan.batchId === batchId && !state.userPaused && !range.manual &&
          !this.cancellingPlans.has(range.planId) && !this.pausedWorks.has(JSON.stringify([plan.pluginId, plan.novelId])) &&
          state.pauseReason === "profiles-exhausted";
      })
      .map(range => ({ planId: range.planId, rangeId: range.rangeId }));
    await this.resumeRanges(targets);
    this.schedule();
  }

  async profilesChanged(): Promise<void> {
    const epochs = new Map([...this.ranges.values()].map(range => [range, range.epoch]));
    const profiles = await this.runtime.listProfiles();
    if (this.activeDiscovery) {
      for (const batchId of [...this.activeDiscovery.emptyBatches]) {
        if (profiles.some(profile => !this.isIpExcludedInBatch(batchId, profile.ip))) {
          this.activeDiscovery.emptyBatches.delete(batchId);
        }
      }
    }
    const targets: VpnDownloadRangeTarget[] = [];
    for (const range of this.ranges.values()) {
      const hasEligible = profiles.some(profile => this.profileEligibleForAttempt(range, profile));
      if (hasEligible) {
        range.waitingProfiles = undefined;
        range.awaitingDiscovery = false;
        range.discoveredEpoch = undefined;
      } else if (range.waitingProfiles?.length) {
        range.waitingProfiles = undefined;
      }
      const state = this.state(range);
      const plan = this.plans.get(range.planId)!;
      if (epochs.get(range) !== range.epoch || range.userHeld || state.pauseReason !== "profiles-exhausted" ||
        state.userPaused || range.manual || this.cancellingPlans.has(range.planId) ||
        this.pausedWorks.has(JSON.stringify([plan.pluginId, plan.novelId]))) continue;
      if (hasEligible) {
        targets.push({ planId: range.planId, rangeId: range.rangeId });
      }
    }
    await this.resumeRanges(targets, { resumeRecovery: false });
    this.schedule();
  }

  async stopAutomatic(): Promise<void> {
    this.automaticStopEpoch++;
    this.activeDiscovery?.abort.abort();
    const targets: HaltRangeTarget[] = [];
    for (const range of this.ranges.values()) {
      const state = this.state(range);
      if (terminal(state)) continue;
      range.manual = false;
      targets.push({
        range,
        reason: state.userPaused ? state.pauseReason ?? "user-paused" : "automatic-off",
        userPaused: state.userPaused,
        disconnect: true,
        intent: false,
      });
    }
    const settled = await Promise.allSettled([this.haltRanges(targets), this.activeDiscovery?.promise]);
    const failed = settled.find(result => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
  }

  async stopForStorageFailure(): Promise<void> {
    this.automaticStopEpoch++;
    this.activeDiscovery?.abort.abort();
    const targets: HaltRangeTarget[] = [];
    for (const range of this.ranges.values()) {
      const state = this.state(range);
      if (terminal(state)) continue;
      range.manual = false;
      const reason = isVpnDownloadFailureHeld(state) ? state.pauseReason ?? "runtime-error"
        : range.failureReason === "site-forbidden" || (range.failureReason !== undefined && SOURCE_STOP_PAUSES.has(range.failureReason))
          ? range.failureReason!
          : "runtime-error";
      range.failureReason = reason;
      targets.push({ range, reason, userPaused: state.userPaused, disconnect: true, intent: false });
    }
    await this.haltRanges(targets);
  }

  async stopForRestore(): Promise<void> {
    await this.stopAutomatic();
    await this.activeDiscovery?.promise;
    await Promise.all([...this.writes.values()]);
    await Promise.all(this.slots.filter((lease): lease is WorkerLease => lease !== undefined).map(lease => this.closeLease(lease)));
  }

  async cancelRange(planId: string, rangeId: string): Promise<void> {
    const range = this.requireRange(planId, rangeId);
    if (terminal(this.state(range))) return;
    const pluginId = this.plans.get(planId)?.pluginId;
    range.manual = false;
    await this.halt(range, "cancelled", true, true, false);
    await this.serialize(planId, async () => {
      this.install(await this.runtime.cancelRange(planId, rangeId));
      range.jobs?.clear();
    });
    if (pluginId) this.releaseClearedSourceStop(pluginId);
  }

  async cancelPlan(planId: string): Promise<void> {
    if (!this.plans.has(planId) && !this.writes.has(planId)) return;
    if (this.cancellingPlans.has(planId)) return;
    this.cancellingPlans.add(planId);
    let pluginId: string | undefined;
    try {
      if (!this.plans.has(planId)) await this.writes.get(planId);
      pluginId = this.plans.get(planId)?.pluginId;
      const ranges = [...this.ranges.values()].filter(range => range.planId === planId);
      await this.haltRanges(ranges.map(range => {
        range.manual = false;
        return { range, reason: "cancelled", userPaused: true, disconnect: true, intent: false };
      }));
      await this.serialize(planId, async () => {
        await this.runtime.cancelPlan(planId);
        this.plans.delete(planId);
        for (const range of ranges) this.ranges.delete(key(planId, range.rangeId));
        this.publish();
      });
    } finally {
      this.cancellingPlans.delete(planId);
    }
    if (pluginId) this.releaseClearedSourceStop(pluginId);
    this.schedule();
  }

  handleTaskChallenge(taskId: string, input: SourceAccessBlock): Promise<boolean> {
    const range = this.enrolled.get(taskId);
    const task = range?.task;
    if (!range || !task || task.owned || range.manual || !range.intent || !this.owns(range, task.epoch, task.lease)) {
      return Promise.resolve(false);
    }
    const plan = this.plans.get(range.planId)!;
    const ref = task.lease.ref;
    if (input.sourceId !== plan.pluginId || input.rangeId !== ref.rangeId || input.workerGeneration !== ref.generation ||
      (input.originTaskId !== undefined && input.originTaskId !== taskId) ||
      !Number.isSafeInteger(input.revision) || input.revision <= 0 ||
      (input.challenge.kind !== "captcha" && input.challenge.kind !== "cloudflare" && input.challenge.kind !== "forbidden")) return Promise.resolve(false);
    try {
      if (sourceAccessScopeKey(input.challenge.url, plan.pluginId, ref.rangeId) !== input.scopeKey) return Promise.resolve(false);
    } catch { return Promise.resolve(false); }

    const block = clone(input);
    range.failureReason = `challenge-${block.challenge.kind}`;
    const epoch = ++range.epoch;
    range.intent = false;
    const previous = range.transition;
    const issue = this.excludeProfile(range, task.lease, block.challenge.kind === "forbidden" ? "site-forbidden" : block.challenge.kind);
    const cancellation = this.cancelEnrolled(range, task);
    const operation = (async () => {
      await Promise.all([this.updateRange(range, next => {
        if (terminal(next) || next.generation !== ref.generation) return;
        if (this.isEpoch(range, epoch)) {
          next.phase = "paused";
          next.pauseReason = `challenge-${block.challenge.kind}`;
        }
        next.challenge = block.challenge;
        next.attemptProfileId = null;
        addAttempt(next, task.lease.profile.id);
      }), previous, cancellation, issue]);
      if (!this.isEpoch(range, epoch)) return;
      this.notice(range, `challenge-${block.challenge.kind}`);
    })();
    range.transition = operation;
    return operation.then(() => { this.schedule(); return true; }, async error => {
      await this.fail(range, epoch, "runtime-error", error);
      throw error;
    });
  }

  async networkChanged(online = this.runtime.isOnline()): Promise<void> {
    this.online = online;
    const pending: Promise<unknown>[] = [];
    const haltTargets: HaltRangeTarget[] = [];
    const onlineByPlan = new Map<string, { range: RangeRuntime; epoch: number }[]>();
    for (const range of this.ranges.values()) {
      const state = this.state(range);
      if (terminal(state) || !range.intent || range.manual || state.userPaused) continue;
      if (!online) {
        const active = range.worker !== undefined || range.task !== undefined;
        const job = range.jobs?.get(state.selectedChapterIds[state.checkpoint]!);
        let recover = false;
        try {
          const recovery = job && range.worker && this.runtime.networkRecovery?.(clone(job), clone(range.worker.profile));
          recover = Boolean(recovery?.action && recovery.action !== "pause");
          if (recovery?.action === "nextProfile") {
            pending.push(this.updateRange(range, next => {
              for (const profileId of recovery.usedProfileIds) addAttempt(next, profileId);
              next.attemptProfileId = null;
            }));
          }
        } catch (error) {
          pending.push(this.fail(range, range.epoch, "runtime-error", error));
          continue;
        }
        range.networkHeld = !active || recover;
        haltTargets.push({ range, reason: active && !recover ? "download-failed" : "offline", userPaused: false, disconnect: true, intent: !active || recover });
      } else if (range.networkHeld) {
        range.networkHeld = false;
        let group = onlineByPlan.get(range.planId);
        if (!group) {
          group = [];
          onlineByPlan.set(range.planId, group);
        }
        group.push({ range, epoch: range.epoch });
      }
    }
    if (haltTargets.length) pending.push(this.haltRanges(haltTargets));
    if (onlineByPlan.size) {
      const entries = [...onlineByPlan.entries()];
      pending.push((async () => {
        let dirty = false;
        let processedInChunk = 0;
        try {
          for (let index = 0; index < entries.length; index++) {
            const [planId, group] = entries[index]!;
            const changed = await this.updatePlanRanges(
              planId,
              group.map(({ range, epoch }) => ({
                range,
                epoch,
                update: next => { next.pauseReason = null; },
              })),
              { publish: false },
            );
            if (changed) dirty = true;
            processedInChunk++;
            if (processedInChunk >= BULK_PLAN_YIELD_INTERVAL && index + 1 < entries.length) {
              processedInChunk = 0;
              await yieldToEventLoop();
            }
          }
        } finally {
          if (dirty) this.publish();
        }
      })());
    }
    await Promise.all(pending);
    if (online) this.schedule();
  }

  async openVerification(planId: string, rangeId: string): Promise<boolean> {
    const range = this.requireRange(planId, rangeId);
    const lease = range.worker;
    const challenge = this.state(range).challenge;
    if (!lease?.connected || lease.closing || !challenge || terminal(this.state(range))) return false;
    range.manual = true;
    await this.halt(range, "manual-verification", this.state(range).userPaused, false, range.intent);
    if (!range.manual || range.worker !== lease) return false;
    await this.runtime.showWorker(lease.ref, challenge.url);
    return true;
  }

  async finishVerification(planId: string, rangeId: string, options: { resume: boolean }): Promise<void> {
    const range = this.requireRange(planId, rangeId);
    range.manual = false;
    if (options.resume) await this.resumeRange(planId, rangeId);
    else {
      range.intent = false;
      await this.updateRange(range, next => { if (!terminal(next)) next.pauseReason = "manual-verification"; });
    }
  }

  private register(plan: VpnDownloadPlan, automatic: boolean, jobs?: ChapterDownloadJob[], shouldPublish = true): void {
    for (const [index, state] of plan.ranges.entries()) {
      this.generation = Math.max(this.generation, state.generation);
      this.ranges.set(key(plan.id, state.id), {
        planId: plan.id, rangeId: state.id, index, epoch: 0, intent: automatic && !state.userPaused && !terminal(state),
        manual: false, userHeld: state.userPaused, networkHeld: automatic && !this.online,
        jobs: jobs ? new Map(jobs.filter(job => state.selectedChapterIds.includes(job.id)).map(job => [job.id, clone(job)])) : null,
        transition: Promise.resolve(),
      });
    }
    this.install(plan, shouldPublish);
  }

  private install(plan: VpnDownloadPlan, shouldPublish = true): void {
    this.plans.set(plan.id, freezePlan(plan));
    if (shouldPublish) this.publish();
  }

  private publish(): void {
    this.snapshot = Object.freeze([...this.plans.values()]);
    for (const listener of this.listeners) listener();
  }

  private requireRange(planId: string, rangeId: string): RangeRuntime {
    const range = this.ranges.get(key(planId, rangeId));
    if (!range) throw new Error("VPN download range is not enrolled.");
    return range;
  }

  private state(range: RangeRuntime): VpnDownloadRangeState {
    const ranges = this.plans.get(range.planId)!.ranges;
    const indexed = ranges[range.index];
    return indexed?.id === range.rangeId ? indexed : ranges.find(candidate => candidate.id === range.rangeId)!;
  }

  private isEpoch(range: RangeRuntime, epoch: number): boolean {
    return this.ranges.get(key(range.planId, range.rangeId)) === range && range.epoch === epoch;
  }

  private canWork(range: RangeRuntime, epoch: number): boolean {
    const plan = this.plans.get(range.planId)!;
    return this.isEpoch(range, epoch) && range.intent && !range.manual && !range.networkHeld && this.online &&
      !this.pausedWorks.has(JSON.stringify([plan.pluginId, plan.novelId])) &&
      !this.stoppedSources.has(plan.pluginId) &&
      !this.cancellingPlans.has(range.planId) && !this.state(range).userPaused && !terminal(this.state(range));
  }

  private owns(range: RangeRuntime, epoch: number, lease: WorkerLease): boolean {
    return this.canWork(range, epoch) && range.worker === lease && this.slots[lease.ref.slot] === lease && !lease.closing;
  }

  private serialize<T>(planId: string, operation: () => Promise<T>): Promise<T> {
    const result = (this.writes.get(planId) ?? Promise.resolve()).then(operation);
    const settled = result.then(() => undefined, () => undefined);
    this.writes.set(planId, settled);
    void settled.then(() => { if (this.writes.get(planId) === settled) this.writes.delete(planId); });
    return result;
  }

  private updateRange(range: RangeRuntime, update: (state: VpnDownloadRangeState, plan: VpnDownloadPlan) => void, epoch?: number, restartPass = false): Promise<boolean> {
    return this.updatePlanRanges(
      range.planId,
      [{ range, epoch, update }],
      restartPass ? { restartPassRangeId: range.rangeId } : undefined,
    );
  }

  private updatePlanRanges(
    planId: string,
    updates: readonly { range: RangeRuntime; epoch?: number; update: (state: VpnDownloadRangeState, plan: VpnDownloadPlan) => void }[],
    options: { publish?: boolean; restartPassRangeId?: string } = {},
  ): Promise<boolean> {
    return this.serialize(planId, async () => {
      const current = this.plans.get(planId);
      if (!current) return false;
      let next: VpnDownloadPlan | undefined;
      let rangeById: Map<string, VpnDownloadRangeState> | null = null;
      for (const item of updates) {
        if (item.epoch !== undefined && !this.isEpoch(item.range, item.epoch)) continue;
        if (!next) {
          next = clone(current);
          if (updates.length > 1) {
            rangeById = new Map(next.ranges.map(candidate => [candidate.id, candidate]));
          }
        }
        const target = rangeById
          ? rangeById.get(item.range.rangeId)
          : next.ranges[item.range.index]?.id === item.range.rangeId
            ? next.ranges[item.range.index]
            : next.ranges.find(candidate => candidate.id === item.range.rangeId);
        if (target) item.update(target, next);
      }
      if (!next || JSON.stringify(current) === JSON.stringify(next)) return false;
      const saved = await this.runtime.updatePlan(
        next,
        current.revision,
        options.restartPassRangeId ? { restartPassRangeId: options.restartPassRangeId } : undefined,
      );
      this.install(saved, options.publish ?? true);
      return true;
    });
  }

  private async clearChapterFailures(chapterIds: readonly number[]): Promise<void> {
    if (!chapterIds.length) return;
    if (this.runtime.clearChapterFailures) {
      await this.runtime.clearChapterFailures(chapterIds);
      return;
    }
    for (const chapterId of chapterIds) await this.runtime.clearChapterFailure(chapterId);
  }

  private isVpnDispatching(range: RangeRuntime): boolean {
    return range.run?.epoch === range.epoch && range.run.dispatching && !range.worker;
  }

  private isServerSyncing(range: RangeRuntime): boolean {
    return range.run?.epoch === range.epoch && range.run.mode === "server" && !range.worker;
  }

  private isRangeServerBacked(range: RangeRuntime): boolean {
    return range.serverBackedEpoch === range.epoch || (!range.worker && this.state(range).phase === "running");
  }

  private isConfirmedServerSyncing(range: RangeRuntime): boolean {
    return this.isServerSyncing(range) && (range.run!.serverDownloading || this.isRangeServerBacked(range));
  }

  private activeServerRuns(): number {
    let count = 0;
    for (const range of this.ranges.values()) {
      if (this.isServerSyncing(range)) count++;
    }
    return count;
  }

  private clearVpnDispatch(range: RangeRuntime, epoch: number): void {
    if (range.run?.epoch === epoch) range.run.dispatching = false;
  }

  private canDispatchVpn(range: RangeRuntime, budget: number): boolean {
    if (this.runtime.canSwitchProfile?.() === false) return false;
    if (range.waitingProfiles?.every(id => this.profileReserved(range, id))) return false;
    const plan = this.plans.get(range.planId);
    if (plan && this.activeDiscovery?.emptyBatches.has(plan.batchId)) return false;
    if (budget <= 0 || !this.availableSlot(range)) return false;
    const cap = plan!.mode === "single" ? 1 : MAX_VPN_DOWNLOAD_WORKERS;
    let planSlots = this.slots.filter(lease => lease?.owner.planId === range.planId).length;
    for (const other of this.ranges.values()) {
      if (other !== range && other.planId === range.planId && this.isVpnDispatching(other)) planSlots++;
    }
    return planSlots < cap;
  }

  private tryClaimVpnDispatch(range: RangeRuntime, run: RangeRun): boolean {
    let dispatchingCount = 0;
    for (const other of this.ranges.values()) {
      if (this.isVpnDispatching(other)) dispatchingCount++;
    }
    const budget = this.freeSlots() - dispatchingCount;
    if (!this.canDispatchVpn(range, budget)) return false;
    run.mode = "vpn";
    run.dispatching = true;
    run.serverDownloading = false;
    this.schedule();
    return true;
  }

  private schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      const ranges = [...this.ranges.values()];
      let budget = this.freeSlots() - ranges.filter(range => this.isVpnDispatching(range)).length;
      let serverBudget = this.workerLimit - ranges.filter(range => this.isServerSyncing(range)).length;
      let unclassifiedServerRuns = ranges.filter(range => this.isServerSyncing(range) && !this.isConfirmedServerSyncing(range)).length;
      for (const range of this.dispatchOrder()) {
        if (!this.canWork(range, range.epoch) || range.run?.epoch === range.epoch) continue;
        let run: RangeRun;
        if (!range.worker) {
          if (this.needsServerCheck(range)) {
            if (serverBudget > 0) {
              serverBudget--;
              if (!this.isRangeServerBacked(range)) unclassifiedServerRuns++;
              run = { epoch: range.epoch, mode: "server", dispatching: false, serverDownloading: false };
            } else if (!this.isRangeServerBacked(range) && this.canDispatchVpn(range, budget - unclassifiedServerRuns)) {
              budget--;
              run = { epoch: range.epoch, mode: "vpn", dispatching: true, serverDownloading: false };
            } else {
              continue;
            }
          } else {
            if (!this.canDispatchVpn(range, budget)) continue;
            budget--;
            run = { epoch: range.epoch, mode: "vpn", dispatching: true, serverDownloading: false };
          }
        } else {
          run = { epoch: range.epoch, mode: "vpn", dispatching: false, serverDownloading: false };
        }
        range.run = run;
        void this.drive(range, run)
          .catch(error => this.fail(range, run.epoch, "runtime-error", error))
          .catch(error => this.notice(range, "runtime-error", error))
          .finally(() => {
            run.dispatching = false;
            run.serverDownloading = false;
            if (range.run === run) {
              range.run = undefined;
              this.schedule();
            }
          });
      }
    });
  }

  /** Plan creation order, then range order inside the plan. */
  private dispatchOrder(): RangeRuntime[] {
    const plans = [...this.plans.values()].sort((left, right) => left.createdAt - right.createdAt || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
    return plans.flatMap(plan => plan.ranges.map(state => this.ranges.get(key(plan.id, state.id))).filter((range): range is RangeRuntime => range !== undefined));
  }

  private occupiedSlots(): number {
    return this.slots.filter(Boolean).length + this.probes.size;
  }

  private freeSlots(): number {
    return Math.max(0, this.workerLimit - this.occupiedSlots());
  }

  private freeSlotIndex(): number {
    return this.slots.findIndex((lease, slot) => !lease && !this.probes.has(slot));
  }

  private availableSlot(range: RangeRuntime): boolean {
    const cap = this.plans.get(range.planId)!.mode === "single" ? 1 : MAX_VPN_DOWNLOAD_WORKERS;
    return this.occupiedSlots() < this.workerLimit &&
      this.slots.filter(lease => lease?.owner.planId === range.planId).length < cap && this.freeSlotIndex() >= 0;
  }

  private workerAboveLimit(lease: WorkerLease): boolean {
    return this.slots.slice(0, lease.ref.slot + 1).filter(Boolean).length > this.workerLimit;
  }

  private async releaseWorkerToPaused(range: RangeRuntime, epoch: number, lease: WorkerLease): Promise<void> {
    await this.updateRange(range, next => {
      next.phase = "paused";
      next.pauseReason = null;
      next.attemptProfileId = null;
    }, epoch);
    if (this.owns(range, epoch, lease)) await this.closeLease(lease);
  }

  private profileReserved(range: RangeRuntime, profileId: string): boolean {
    return this.runtime.reservedProfileIds().includes(profileId) ||
      this.slots.some(lease => lease && lease.owner !== range && lease.profile.id === profileId);
  }

  /** Recent successes first, then servers that have not failed this session, then O-approved before automatic, then test score. */
  private rankProfiles(profiles: readonly VpnDownloadProfile[]): VpnDownloadProfile[] {
    return [...profiles].sort((left, right) =>
      (this.connectedProfiles.get(right.id) ?? 0) - (this.connectedProfiles.get(left.id) ?? 0) ||
      (this.failedProfiles.get(left.id) ?? 0) - (this.failedProfiles.get(right.id) ?? 0) ||
      Number(left.automatic === true) - Number(right.automatic === true) ||
      (right.score ?? 0) - (left.score ?? 0));
  }

  private recordProfileResult(profile: VpnDownloadProfile, connected: boolean): void {
    if (connected) {
      this.connectedProfiles.set(profile.id, ++this.successSequence);
      this.failedProfiles.delete(profile.id);
    } else {
      this.connectedProfiles.delete(profile.id);
      this.failedProfiles.set(profile.id, (this.failedProfiles.get(profile.id) ?? 0) + 1);
    }
    if (profile.automatic) this.runtime.recordProfileResult(clone(profile), connected);
  }

  /** Discovery tests servers only while a runnable range lacks a free eligible profile, and only in idle slots. */
  private profileDemand(): boolean {
    return [...this.ranges.values()].some(range => !range.worker && this.canWork(range, range.epoch) &&
      (range.awaitingDiscovery || range.waitingProfiles !== undefined));
  }

  /** A range that waits for discovery is covered by the active empty-pool run; once exhausted, waiting ranges settle together. */
  private requestDiscovery(request?: DiscoveryRequest): Promise<void> {
    if (this.activeDiscovery) {
      if (request && this.canWork(request.range, request.range.epoch) && !this.activeDiscovery.abort.signal.aborted) {
        if (!request.poolEmpty || this.activeDiscovery.poolEmpty) {
          this.activeDiscovery.covered.add(request.range);
          if (request.batchPoolEmpty) {
            const plan = this.plans.get(request.range.planId);
            if (plan) this.activeDiscovery.emptyBatches.add(plan.batchId);
          }
        }
      }
      return this.activeDiscovery.promise;
    }
    const covered = new Set<RangeRuntime>();
    for (const range of this.ranges.values()) {
      if (this.canWork(range, range.epoch) && (range.awaitingDiscovery || range.waitingProfiles !== undefined)) {
        covered.add(range);
      }
    }
    if (request && this.canWork(request.range, request.range.epoch)) covered.add(request.range);
    const poolEmpty = [...covered].some(range => range.awaitingDiscovery);
    const emptyBatches = new Set<string>();
    if (request?.batchPoolEmpty) {
      const plan = this.plans.get(request.range.planId);
      if (plan) emptyBatches.add(plan.batchId);
    }
    const abort = new AbortController();
    const active: ActiveDiscovery = { promise: Promise.resolve(), abort, poolEmpty, covered, emptyBatches };
    const promise = (async () => {
      const { exhausted } = await this.runDiscovery(active);
      if (!exhausted || !active.poolEmpty || abort.signal.aborted || this.runtime.canSwitchProfile?.() === false) return;
      const profiles = await this.runtime.listProfiles();
      if (abort.signal.aborted || this.runtime.canSwitchProfile?.() === false) return;
      const exhaustTargets: HaltRangeTarget[] = [];
      for (const range of this.ranges.values()) {
        if (!this.canWork(range, range.epoch) || range.worker) continue;
        if (profiles.some(profile => this.profileEligibleForAttempt(range, profile))) continue;
        const state = this.state(range);
        if (!active.covered.has(range) && (this.needsServerCheck(range) || state.selectedChapterIds[state.checkpoint] === undefined)) {
          range.discoveredEpoch = range.epoch;
          continue;
        }
        range.awaitingDiscovery = false;
        range.waitingProfiles = undefined;
        range.discoveredEpoch = range.epoch;
        exhaustTargets.push({ range, reason: "profiles-exhausted", userPaused: false, disconnect: true, intent: false });
      }
      if (!exhaustTargets.length) return;
      for (const target of exhaustTargets) this.notice(target.range, "profiles-exhausted");
      try {
        await this.haltRanges(exhaustTargets, { waitForDiscovery: false });
      } catch (error) {
        if (classifyDownloadFailure(error).failureClass === "storage") {
          const first = exhaustTargets[0]!.range;
          const plan = this.plans.get(first.planId);
          if (plan) this.runtime.reportFailure(error, plan.pluginId, first.worker?.ref);
          if (this.activeDiscovery === active) this.activeDiscovery = undefined;
          await this.stopForStorageFailure();
        }
        throw error;
      }
    })().catch(error => {
      for (const range of active.covered) {
        range.awaitingDiscovery = false;
        range.waitingProfiles = undefined;
        if (!this.canWork(range, range.epoch)) continue;
        void this.fail(range, range.epoch, "download-failed", error).catch(failure => this.notice(range, "runtime-error", failure));
      }
      throw error;
    }).finally(() => {
      if (this.activeDiscovery === active) this.activeDiscovery = undefined;
      const browserBlocked = this.runtime.canSwitchProfile?.() === false;
      const aborted = abort.signal.aborted;
      for (const range of active.covered) {
        if (!range.awaitingDiscovery) continue;
        range.awaitingDiscovery = false;
        range.waitingProfiles = undefined;
        range.discoveredEpoch = browserBlocked || aborted ? undefined : range.epoch;
      }
      if (!browserBlocked && !aborted && [...this.ranges.values()].some(range => range.awaitingDiscovery && this.canWork(range, range.epoch))) {
        void this.requestDiscovery();
      }
      this.schedule();
    });
    active.promise = promise;
    this.activeDiscovery = active;
    void promise.catch(() => undefined);
    return promise;
  }

  private discoveryExcludedIps(covered: ReadonlySet<RangeRuntime>): ReadonlySet<string> {
    const batchIds = new Set<string>();
    for (const range of this.ranges.values()) {
      if (!range.worker && this.canWork(range, range.epoch)) {
        const plan = this.plans.get(range.planId);
        if (plan) batchIds.add(plan.batchId);
      }
    }
    if (!batchIds.size) {
      for (const range of covered) {
        const plan = this.plans.get(range.planId);
        if (plan) batchIds.add(plan.batchId);
      }
    }
    let intersection: Set<string> | undefined;
    for (const batchId of batchIds) {
      const batchExcluded = new Set<string>();
      for (const [ip, issue] of this.profileIssues.get(batchId) ?? []) {
        if (issue.excluded) batchExcluded.add(ip);
      }
      for (const pending of this.pendingExclusions.values()) {
        if (pending.batchId === batchId) batchExcluded.add(pending.ip);
      }
      if (!intersection) {
        intersection = batchExcluded;
      } else {
        for (const ip of intersection) {
          if (!batchExcluded.has(ip)) intersection.delete(ip);
        }
      }
      if (!intersection.size) break;
    }
    return intersection ?? new Set();
  }

  private async runDiscovery(active: ActiveDiscovery): Promise<{ exhausted: boolean }> {
    const signal = active.abort.signal;
    const excludedIps = this.discoveryExcludedIps(active.covered);
    const candidates = [...await this.runtime.findProfileCandidates({
      poolEmpty: active.poolEmpty,
      ...(excludedIps.size ? { excludedIps } : {}),
    })];
    const inFlight = new Set<Promise<void>>();
    const failures: unknown[] = [];
    while (candidates.length || inFlight.size) {
      while (!signal.aborted && this.runtime.canSwitchProfile?.() !== false && candidates.length && inFlight.size < MAX_PROFILE_TESTS && this.freeSlots() > 0 && this.freeSlotIndex() >= 0 && this.profileDemand()) {
        const slot = this.freeSlotIndex();
        const candidate = candidates.shift()!;
        this.probes.add(slot);
        const test: Promise<void> = this.runtime.testProfileCandidate(clone(candidate), signal)
          .then(async passed => { if (passed && !signal.aborted) await this.profilesChanged(); })
          .catch(error => {
            if (signal.aborted && isAbortError(error)) return;
            failures.push(error);
            active.abort.abort();
          })
          .finally(() => { this.probes.delete(slot); inFlight.delete(test); this.schedule(); });
        inFlight.add(test);
      }
      if (!inFlight.size) break;
      await Promise.race(inFlight);
    }
    if (failures.length) throw failures[0];
    return { exhausted: candidates.length === 0 };
  }

  private loadProfileIssues(batchId: string): Promise<void> {
    if (!this.issueLoads.has(batchId)) {
      const loading = this.runtime.loadProfileIssues(batchId).then(issues => {
        this.profileIssues.set(batchId, new Map(issues.map(issue => [issue.ip, clone(issue)])));
      });
      this.issueLoads.set(batchId, loading);
      void loading.catch(() => { if (this.issueLoads.get(batchId) === loading) this.issueLoads.delete(batchId); });
    }
    return this.issueLoads.get(batchId)!;
  }

  private seedGeneration(): Promise<void> {
    this.generationSeed ??= this.runtime.generationFloor().then(floor => {
      if (!Number.isSafeInteger(floor) || floor < 0) throw new Error("Invalid native VPN worker generation floor.");
      this.generation = Math.max(this.generation, floor);
    });
    return this.generationSeed;
  }

  private isIpExcludedInBatch(batchId: string, ip: string): boolean {
    return this.pendingExclusions.has(key(batchId, ip)) || this.profileIssues.get(batchId)?.get(ip)?.excluded === true;
  }

  private profileExcluded(range: RangeRuntime, profile: VpnDownloadProfile): boolean {
    const batchId = this.plans.get(range.planId)!.batchId;
    return this.isIpExcludedInBatch(batchId, profile.ip);
  }

  private profileEligibleForAttempt(range: RangeRuntime, profile: VpnDownloadProfile): boolean {
    const plan = this.plans.get(range.planId)!;
    const state = this.state(range);
    const issue = this.profileIssues.get(plan.batchId)?.get(profile.ip);
    return !this.profileExcluded(range, profile) && (!state.attemptedProfileIds.includes(profile.id) ||
      issue?.excluded === false && (state.consumedReallowRevisions?.[profile.id] ?? 0) < issue.revision);
  }

  private async excludeProfile(range: RangeRuntime, lease: WorkerLease, cause: VpnDownloadProfileIssueCause): Promise<void> {
    const plan = this.plans.get(range.planId)!;
    const input: VpnDownloadProfileIssueInput = {
      batchId: plan.batchId, planId: plan.id, rangeId: range.rangeId, generation: lease.ref.generation,
      profileId: lease.profile.id, profileHash: lease.profile.hash, ip: lease.profile.ip, cause,
    };
    this.pendingExclusions.set(key(plan.batchId, input.ip), input);
    for (const waiting of this.ranges.values()) {
      if (this.plans.get(waiting.planId)?.batchId === plan.batchId) waiting.waitingProfiles = undefined;
    }
    await this.persistProfileIssue(input);
  }

  private persistProfileIssue(input: VpnDownloadProfileIssueInput): Promise<void> {
    const pendingKey = key(input.batchId, input.ip);
    const active = this.issueWrites.get(pendingKey);
    if (active) return active;
    const write = this.serialize(input.planId, () => this.runtime.recordProfileIssue(clone(input))).then(issue => {
      const issues = this.profileIssues.get(issue.batchId)!;
      if ((issues.get(issue.ip)?.revision ?? 0) < issue.revision) issues.set(issue.ip, clone(issue));
      if (this.pendingExclusions.get(pendingKey) === input) this.pendingExclusions.delete(pendingKey);
    });
    this.issueWrites.set(pendingKey, write);
    const release = () => { if (this.issueWrites.get(pendingKey) === write) this.issueWrites.delete(pendingKey); };
    void write.then(release, release);
    return write;
  }

  private async settleTransition(range: RangeRuntime): Promise<void> {
    const transition = range.transition;
    let failure: { error: unknown } | undefined;
    try { await transition; } catch (error) { failure = { error }; }
    const pending = this.pendingExclusions.size
      ? [...this.pendingExclusions.values()].filter(issue => issue.planId === range.planId)
      : [];
    if (failure && !pending.length) {
      if (!range.worker || range.worker.cleanupError !== failure.error) throw failure.error;
      await this.closeLease(range.worker);
    }
    await Promise.all(pending.map(issue => this.persistProfileIssue(issue)));
    if (failure && range.transition === transition) range.transition = Promise.resolve();
  }

  private needsServerCheck(range: RangeRuntime): boolean {
    const state = this.state(range);
    const chapterId = state.selectedChapterIds[state.checkpoint];
    return Boolean(this.runtime.tryServerChapter) && chapterId !== undefined &&
      (range.serverMiss?.chapterId !== chapterId || range.serverMiss.epoch !== range.epoch);
  }

  private async markServerRunning(range: RangeRuntime, epoch: number): Promise<void> {
    if (!this.canWork(range, epoch) || range.worker) return;
    const currentState = this.state(range);
    const shouldClearProfile = !currentState.challenge &&
      (currentState.profileId !== null || currentState.profileHash !== null || currentState.attemptProfileId !== null);
    if (currentState.phase === "running" && currentState.pauseReason === null && !shouldClearProfile) return;
    await this.updateRange(range, next => {
      if (terminal(next) || range.worker) return;
      next.phase = "running";
      next.pauseReason = null;
      if (!next.challenge) {
        next.profileId = null;
        next.profileHash = null;
        next.attemptProfileId = null;
      }
    }, epoch);
  }

  private async clearServerRunningPhase(range: RangeRuntime, epoch: number): Promise<void> {
    if (!this.canWork(range, epoch) || range.worker) return;
    if (this.state(range).phase !== "running") return;
    await this.updateRange(range, next => {
      if (terminal(next) || range.worker) return;
      next.phase = "paused";
      next.pauseReason = null;
    }, epoch);
  }

  private async tryServerChapter(range: RangeRuntime, run: RangeRun, job: ChapterDownloadJob): Promise<"downloaded" | "missed" | "halted"> {
    const { epoch } = run;
    const abort = new AbortController();
    let markRunning: Promise<void> | undefined;
    const onPhase = (phase: ChapterDownloadPhase): void => {
      if (phase !== "server-download" || markRunning || !this.canWork(range, epoch)) return;
      if (!range.worker && run.mode === "server" && !run.serverDownloading) {
        run.serverDownloading = true;
        this.schedule();
      }
      markRunning = this.markServerRunning(range, epoch);
      void markRunning.catch(() => undefined);
    };
    const result = Promise.resolve().then(() => this.runtime.tryServerChapter!(clone(job), abort.signal, onPhase));
    const settled = result.then(() => undefined, () => undefined)
      .then(() => markRunning?.then(() => undefined, () => undefined));
    const check = { abort, settled };
    range.serverCheck = check;
    let downloaded: boolean;
    try {
      downloaded = await result;
    } catch (error) {
      if (range.serverCheck === check) range.serverCheck = undefined;
      if (markRunning) await markRunning.catch(() => undefined);
      if (!this.canWork(range, epoch)) return "halted";
      await this.recordChapterFailure(job, error);
      if (this.canWork(range, epoch)) await this.fail(range, epoch, "chapter-failed", error);
      return "halted";
    } finally {
      if (range.serverCheck === check) range.serverCheck = undefined;
    }
    if (!this.canWork(range, epoch)) {
      if (markRunning) await markRunning.catch(() => undefined);
      return "halted";
    }
    if (markRunning) {
      await markRunning;
      if (!this.canWork(range, epoch)) return "halted";
    }
    if (!downloaded) {
      range.serverMiss = { chapterId: job.id, epoch };
      if (range.serverBackedEpoch === epoch) range.serverBackedEpoch = undefined;
      run.serverDownloading = false;
      await this.clearServerRunningPhase(range, epoch);
      return this.canWork(range, epoch) ? "missed" : "halted";
    }
    await this.runtime.clearChapterFailure(job.id);
    if (!this.canWork(range, epoch)) return "halted";
    let settledChapter = false;
    await this.serialize(range.planId, async () => {
      if (!this.canWork(range, epoch)) return;
      this.install(await this.runtime.settleChapter(range.planId, range.rangeId, job.id, this.state(range).generation));
      range.jobs!.delete(job.id);
      settledChapter = true;
    });
    if (settledChapter) this.runtime.forgetRecovery?.([job.id]);
    if (!this.isEpoch(range, epoch)) return "halted";
    if (terminal(this.state(range))) {
      range.intent = false;
      if (range.worker) await this.closeLease(range.worker);
      return "downloaded";
    }
    if (!range.worker) {
      const newlyConfirmed = range.serverBackedEpoch !== epoch;
      range.serverBackedEpoch = epoch;
      if (newlyConfirmed && run.mode === "server") this.schedule();
    }
    return "downloaded";
  }

  private async drive(range: RangeRuntime, run: RangeRun): Promise<void> {
    const { epoch } = run;
    await range.transition;
    if (!this.canWork(range, epoch)) return;
    if (!range.jobs) {
      const jobs = await this.runtime.loadJobs(range.planId, range.rangeId);
      if (!this.canWork(range, epoch)) return;
      range.jobs = new Map(jobs.map(job => [job.id, clone(job)]));
    }
    while (this.canWork(range, epoch)) {
      const pendingId = this.state(range).selectedChapterIds[this.state(range).checkpoint];
      const pendingJob = pendingId === undefined ? undefined : range.jobs.get(pendingId);
      if (pendingId !== undefined) {
        const plan = this.plans.get(range.planId)!;
        if (!pendingJob || pendingJob.pluginId !== plan.pluginId || pendingJob.novelId !== plan.novelId) {
          throw new Error("VPN range is missing its next owned chapter job.");
        }
        if (this.needsServerCheck(range)) {
          const serverOutcome = await this.tryServerChapter(range, run, pendingJob);
          if (serverOutcome === "halted" || !this.canWork(range, epoch)) return;
          if (serverOutcome === "downloaded") {
            if (!range.worker) {
              if (run.dispatching) {
                run.dispatching = false;
                if (this.activeServerRuns() < this.workerLimit) {
                  run.mode = "server";
                  run.serverDownloading = true;
                  this.schedule();
                } else {
                  await this.clearServerRunningPhase(range, epoch);
                  return;
                }
              } else if (run.mode === "server" && this.activeServerRuns() > this.workerLimit) {
                await this.clearServerRunningPhase(range, epoch);
                return;
              }
              await this.markServerRunning(range, epoch);
            }
            continue;
          }
        }
      }
      if (pendingJob) {
        const failure = await this.runtime.loadChapterFailure(clone(pendingJob));
        if (!this.canWork(range, epoch)) return;
        if (failure) {
          await this.fail(range, epoch, "chapter-failed");
          return;
        }
      }
      if (!range.worker && run.mode === "server" && !this.tryClaimVpnDispatch(range, run)) {
        await this.clearServerRunningPhase(range, epoch);
        return;
      }
      const lease = range.worker?.connected ? range.worker : await this.connectRange(range, epoch);
      if (!lease || !this.owns(range, epoch, lease)) return;
      await this.updateRange(range, next => { next.phase = "running"; next.pauseReason = null; }, epoch);
      if (!this.owns(range, epoch, lease)) return;
      const profiles = await this.runtime.listProfiles();
      if (!this.owns(range, epoch, lease)) return;
      if (!profiles.some(profile => profile.id === lease.profile.id && profile.hash === lease.profile.hash)) {
        await this.updateRange(range, next => { next.phase = "paused"; next.pauseReason = null; next.attemptProfileId = null; }, epoch);
        if (!this.owns(range, epoch, lease)) return;
        await this.closeLease(lease);
        continue;
      }
      if (!this.runtime.isOnline()) { await this.networkChanged(false); return; }
      if (this.workerAboveLimit(lease)) { await this.releaseWorkerToPaused(range, epoch, lease); return; }
      const state = this.state(range);
      const chapterId = state.selectedChapterIds[state.checkpoint];
      if (chapterId === undefined) {
        await this.updateRange(range, next => { next.phase = "completed"; next.pauseReason = null; }, epoch);
        range.intent = false;
        await this.closeLease(lease);
        return;
      }
      const job = range.jobs.get(chapterId);
      const plan = this.plans.get(range.planId)!;
      if (!job || job.pluginId !== plan.pluginId || job.novelId !== plan.novelId) {
        throw new Error("VPN range is missing its next owned chapter job.");
      }
      const handle = this.runtime.enqueueChapter(clone(job), lease.ref, range.planId);
      const result = handle.promise.then<ChapterResult, ChapterResult>(() => ({ ok: true }), error => ({ ok: false, error }));
      const task: EnrolledChapter = {
        handle, lease, epoch, owned: false,
        settled: result.then(() => this.runtime.waitForTask(handle.id, lease.ref)),
      };
      void task.settled.catch(() => undefined);
      range.task = task;
      this.enrolled.set(handle.id, range);
      if (state.challenge && !this.runtime.requestVerification(handle.id, lease.ref, clone(state.challenge))) {
        await this.fail(range, epoch, "verification-unavailable");
        return;
      }
      const outcome = await result;
      await task.settled;
      if (task.owned || !this.owns(range, epoch, lease) || range.task !== task) return;
      this.detach(range, task);
      if (!outcome.ok) {
        if (isTaskUserCancelledError(outcome.error)) {
          await this.halt(range, "user-paused", true, true, false);
          return;
        }
        if (isDownloadRecoveryNextProfile(outcome.error)) {
          const usedProfileIds = outcome.error.usedProfileIds;
          await this.updateRange(range, next => {
            if (next.generation !== lease.ref.generation || next.checkpoint !== state.checkpoint || terminal(next)) return;
            for (const profileId of usedProfileIds) addAttempt(next, profileId);
            next.attemptProfileId = null;
            next.phase = "paused";
            next.pauseReason = null;
          }, epoch);
          if (!this.owns(range, epoch, lease)) return;
          await this.closeLease(lease);
          continue;
        }
        const serverFailure = outcome.error !== null && typeof outcome.error === "object" &&
          "code" in outcome.error && outcome.error.code === "content-server-request-failed";
        const sourceMissing =
          (isHttpNotFoundError(outcome.error) || isSkippableIncompleteMediaFailure(outcome.error)) &&
          !serverFailure &&
          !isDownloadRecoveryHold(outcome.error);
        const sourceStopReason = !sourceMissing
          ? isSourceSiteMovedFailure(outcome.error)
            ? "source-site-moved"
            : isContentRejectedFailure(outcome.error)
              ? "content-rejected"
              : undefined
          : undefined;
        if (!sourceMissing) {
          range.failureReason = isSourceForbiddenFailure(outcome.error)
            ? "site-forbidden"
            : sourceStopReason ?? "chapter-failed";
        }
        if (isSourceForbiddenFailure(outcome.error)) {
          await this.excludeProfile(range, lease, "site-forbidden");
          await this.fail(range, epoch, "site-forbidden", outcome.error);
          return;
        }
        await this.recordChapterFailure(job, outcome.error);
        if (!this.owns(range, epoch, lease)) return;
        if (!sourceMissing) {
          if (sourceStopReason) {
            await this.stopForSourceFailure(plan.pluginId, sourceStopReason, range, epoch, outcome.error);
            return;
          }
          if (isPluginVpnUnavailableError(outcome.error)) {
            this.recordProfileResult(lease.profile, false);
            await this.excludeProfile(range, lease, "tunnel-lost");
          } else if (isRetryableScraperFailure(outcome.error)) {
            await this.excludeProfile(range, lease, "page-unresponsive");
          }
          if (isPluginVpnUnavailableError(outcome.error) || isRetryableScraperFailure(outcome.error)) {
            await this.updateRange(range, next => {
              if (next.generation !== lease.ref.generation || next.checkpoint !== state.checkpoint || terminal(next)) return;
              addAttempt(next, lease.profile.id);
              next.attemptProfileId = null;
            });
          }
          await this.fail(range, epoch, "chapter-failed", outcome.error);
          return;
        }
      }
      let settled = false;
      await this.serialize(range.planId, async () => {
        if (!this.owns(range, epoch, lease)) return;
        this.install(await this.runtime.settleChapter(range.planId, range.rangeId, chapterId, lease.ref.generation));
        range.jobs!.delete(chapterId);
        settled = true;
      });
      if (settled && !outcome.ok) this.runtime.forgetRecovery?.([chapterId]);
      if (this.isEpoch(range, epoch) && terminal(this.state(range))) {
        range.intent = false;
        await this.closeLease(lease);
        return;
      }
    }
  }

  private async connectRange(range: RangeRuntime, epoch: number): Promise<WorkerLease | undefined> {
    while (this.canWork(range, epoch)) {
      if (this.runtime.canSwitchProfile?.() === false) return;
      const profiles = await this.runtime.listProfiles();
      if (!this.canWork(range, epoch)) return;
      if (!this.runtime.isOnline()) { await this.networkChanged(false); return; }
      const state = this.state(range);
      const plan = this.plans.get(range.planId)!;
      const pendingJob = range.jobs?.get(state.selectedChapterIds[state.checkpoint]!);
      const retryProfile = pendingJob && this.runtime.recoveryProfile?.(clone(pendingJob));
      // A pause-policy challenge keeps the range on the server the user is asked to verify.
      const pinned = state.challenge !== null && (state.challenge.kind === "forbidden" || plan.policies[state.challenge.kind] === "pause") &&
        profiles.some(profile => profile.id === state.profileId && profile.hash === state.profileHash);
      const candidates = this.rankProfiles(profiles.filter(profile => this.profileEligibleForAttempt(range, profile) &&
        (!retryProfile || profile.id === retryProfile.id && (!retryProfile.hash || profile.hash === retryProfile.hash)) &&
        (!pinned || profile.id === state.profileId && profile.hash === state.profileHash)));
      if (!candidates.length) {
        if (pinned || retryProfile || range.discoveredEpoch === epoch) {
          await this.fail(range, epoch, "profiles-exhausted");
          return;
        }
        const batchPoolEmpty = profiles.every(profile => this.profileExcluded(range, profile));
        range.awaitingDiscovery = true;
        range.waitingProfiles = [];
        this.clearVpnDispatch(range, epoch);
        await this.updateRange(range, next => { next.phase = "paused"; next.pauseReason = null; }, epoch);
        if (!this.canWork(range, epoch)) return;
        void this.requestDiscovery({ range, poolEmpty: true, batchPoolEmpty });
        return;
      }
      const selected = candidates.find(profile => !this.profileReserved(range, profile.id));
      if (!selected) {
        // Every eligible profile is leased; wait for a release while discovery looks for more servers.
        range.waitingProfiles = candidates.map(profile => profile.id);
        this.clearVpnDispatch(range, epoch);
        await this.updateRange(range, next => { next.phase = "paused"; next.pauseReason = null; }, epoch);
        if (!this.canWork(range, epoch)) return;
        if (this.freeSlots() > 0) void this.requestDiscovery({ range, poolEmpty: false, batchPoolEmpty: false });
        return;
      }
      if (!this.availableSlot(range)) return;
      range.waitingProfiles = undefined;
      const slot = this.freeSlotIndex();
      if (!isVpnDownloadWorkerSlot(slot)) return;
      const candidate = clone(selected);
      const ref = Object.freeze({ rangeId: range.rangeId, slot, generation: ++this.generation });
      const lease: WorkerLease = { owner: range, ref, profile: clone(candidate), abort: new AbortController(), connected: false };
      range.worker = lease;
      this.clearVpnDispatch(range, epoch);
      this.slots[slot] = lease;
      await this.updateRange(range, (next, plan) => {
        next.profileId = candidate.id;
        next.profileHash = candidate.hash;
        next.attemptProfileId = candidate.id;
        next.generation = ref.generation;
        next.phase = "connecting";
        next.pauseReason = null;
        consumeReallow(next, candidate.id, this.profileIssues.get(plan.batchId)?.get(candidate.ip));
      }, epoch);
      if (!this.owns(range, epoch, lease)) { await this.closeLease(lease); return; }
      if (this.workerAboveLimit(lease) || this.runtime.canSwitchProfile?.() === false) {
        await this.releaseWorkerToPaused(range, epoch, lease);
        return;
      }
      const canFailoverProfile = () =>
        !pinned && !retryProfile && Boolean(pendingJob && this.runtime.allowsConnectionProfileFailover?.(clone(pendingJob)));
      let outcome: "connected" | "authentication-required";
      try {
        outcome = await this.runtime.connectWorker(ref, clone(candidate), lease.abort.signal, pendingJob && clone(pendingJob));
      } catch (error) {
        if (!this.owns(range, epoch, lease)) { await this.runtime.disconnectWorker(ref); return; }
        if (classifyDownloadFailure(error).failureClass !== "storage" && !this.runtime.isOnline()) {
          await this.networkChanged(false);
          return;
        }
        if (isDownloadRecoveryReconnect(error) || isDownloadRecoveryNextProfile(error)) {
          const used = isDownloadRecoveryNextProfile(error) ? error.usedProfileIds : [];
          await this.updateRange(range, next => {
            for (const id of used) addAttempt(next, id);
            next.attemptProfileId = null;
            next.phase = "paused";
            next.pauseReason = null;
          }, epoch);
          if (!this.owns(range, epoch, lease)) return;
          await this.closeLease(lease);
          continue;
        }
        if (isPluginVpnUnavailableError(error)) {
          const resolution = await this.handleProfileConnectionFailure(range, epoch, lease, candidate, "connection-failed", canFailoverProfile());
          if (resolution === "continue") continue;
          if (resolution === "aborted") return;
        }
        await this.fail(range, epoch, "runtime-error", error);
        return;
      }
      if (!this.owns(range, epoch, lease)) { await this.runtime.disconnectWorker(ref); return; }
      if (!this.runtime.isOnline()) { await this.networkChanged(false); return; }
      if (outcome === "authentication-required") {
        const resolution = await this.handleProfileConnectionFailure(range, epoch, lease, candidate, "authentication-required", canFailoverProfile());
        if (resolution === "continue") continue;
        if (resolution === "aborted") return;
        await this.fail(range, epoch, "authentication-required");
        return;
      }
      lease.connected = true;
      this.recordProfileResult(candidate, true);
      await this.updateRange(range, next => {
        next.phase = "running";
        next.pauseReason = null;
        next.attemptProfileId = null;
        if (next.challenge || next.attemptedProfileIds.length) addAttempt(next, candidate.id);
      }, epoch);
      return lease;
    }
  }

  private async handleProfileConnectionFailure(
    range: RangeRuntime,
    epoch: number,
    lease: WorkerLease,
    candidate: VpnDownloadProfile,
    cause: "connection-failed" | "authentication-required",
    failover: boolean,
  ): Promise<"continue" | "fail" | "aborted"> {
    this.recordProfileResult(candidate, false);
    await this.excludeProfile(range, lease, cause);
    await this.updateRange(range, next => {
      addAttempt(next, candidate.id);
      next.attemptProfileId = null;
      if (failover) {
        next.phase = "paused";
        next.pauseReason = null;
      }
    }, epoch);
    if (!this.owns(range, epoch, lease)) return "aborted";
    if (!failover) return "fail";
    await this.closeLease(lease);
    return "continue";
  }

  private async recordChapterFailure(job: ChapterDownloadJob, error: unknown): Promise<VpnDownloadChapterFailure> {
    try {
      return await this.runtime.recordChapterFailure(clone(job), error);
    } catch (recordError) {
      this.runtime.notice({ planId: job.vpnPlanId ?? "", rangeId: job.vpnRangeId ?? "", reason: "chapter-failure-record", error: recordError });
      throw recordError;
    }
  }

  private detach(range: RangeRuntime, task: EnrolledChapter): void {
    if (this.enrolled.get(task.handle.id) === range) this.enrolled.delete(task.handle.id);
    if (range.task === task) range.task = undefined;
  }

  private cancelEnrolled(range: RangeRuntime, task?: EnrolledChapter): Promise<void> {
    if (!task) return Promise.resolve();
    task.owned = true;
    this.enrolled.delete(task.handle.id);
    if (!task.cancellation) {
      const cancelled = this.runtime.cancelTask(task.handle.id);
      task.cancellation = Promise.all([cancelled, task.settled]).then(() => { this.detach(range, task); });
    }
    return task.cancellation;
  }

  private halt(
    range: RangeRuntime,
    reason: VpnDownloadPauseReason,
    userPaused: boolean,
    disconnect: boolean,
    intent: boolean,
    options: { waitForDiscovery?: boolean } = {},
  ): Promise<void> {
    const state = this.state(range);
    const pauseReason: VpnDownloadPauseReason = ["automatic-off", "work-paused", "user-paused"].includes(reason) && (range.failureReason || isVpnDownloadFailureHeld(state))
      ? range.failureReason ?? (isVpnDownloadForbiddenHeld(state)
        ? state.challenge?.kind === "forbidden" ? "challenge-forbidden" : "site-forbidden"
        : state.pauseReason ?? reason)
      : reason;
    range.intent = intent;
    range.userHeld = userPaused;
    const epoch = ++range.epoch;
    const previous = this.settleTransition(range);
    const lease = range.worker;
    if (lease && !lease.connected) lease.abort.abort();
    const cancellation = this.cancelEnrolled(range, range.task);
    const serverCheck = range.serverCheck;
    serverCheck?.abort.abort();
    const operation = (async () => {
      await Promise.all([this.updateRange(range, next => {
        if (terminal(next)) return;
        next.phase = "paused";
        next.pauseReason = pauseReason;
        next.userPaused = userPaused;
      }, epoch), previous, cancellation, serverCheck?.settled]);
      if (disconnect && lease) await this.closeLease(lease);
    })();
    range.transition = operation;
    const discovery = options.waitForDiscovery === false || this.profileDemand() ? undefined : this.activeDiscovery;
    if (!discovery) return operation;
    discovery.abort.abort();
    return Promise.allSettled([operation, discovery.promise]).then(settled => {
      const failed = settled.find(result => result.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
    });
  }

  private closeLease(lease: WorkerLease): Promise<void> {
    if (!lease.closing) {
      lease.abort.abort();
      const closing = this.runtime.disconnectWorker(lease.ref).then(() => {
        if (this.slots[lease.ref.slot] === lease) this.slots[lease.ref.slot] = undefined;
        if (lease.owner.worker === lease) lease.owner.worker = undefined;
        this.schedule();
      });
      lease.closing = closing;
      void closing.catch(error => {
        lease.cleanupError = error;
        if (lease.closing === closing) lease.closing = undefined;
      });
    }
    return lease.closing;
  }

  private async fail(range: RangeRuntime, epoch: number, reason: VpnDownloadPauseReason, error?: unknown): Promise<void> {
    if (!this.isEpoch(range, epoch)) return;
    if (FAILURE_PAUSES.has(reason) || reason === "site-forbidden") range.failureReason = reason;
    if (error !== undefined && classifyDownloadFailure(error).failureClass === "storage") {
      const plan = this.plans.get(range.planId)!;
      this.runtime.reportFailure(error, plan.pluginId, range.worker?.ref);
      if (!this.isEpoch(range, epoch)) return;
      const stopped = this.stopForStorageFailure();
      this.notice(range, reason, error);
      await stopped;
      return;
    }
    const stopped = this.halt(range, reason, false, true, false);
    this.notice(range, reason, error);
    await stopped;
  }

  private haltRanges(
    targets: readonly HaltRangeTarget[],
    options: { waitForDiscovery?: boolean } = {},
  ): Promise<void> {
    if (!targets.length) return Promise.resolve();
    if (targets.length === 1) {
      const target = targets[0]!;
      return this.halt(target.range, target.reason, target.userPaused, target.disconnect, target.intent, options);
    }

    interface PreparedHalt {
      range: RangeRuntime;
      pauseReason: VpnDownloadPauseReason;
      userPaused: boolean;
      disconnect: boolean;
      epoch: number;
      previous: Promise<void>;
      lease: WorkerLease | undefined;
      cancellation: Promise<void>;
      serverCheck: Promise<void> | undefined;
    }

    const byPlan = new Map<string, PreparedHalt[]>();
    for (const target of targets) {
      const { range, reason, userPaused, disconnect, intent } = target;
      const state = this.state(range);
      const pauseReason: VpnDownloadPauseReason = ["automatic-off", "work-paused", "user-paused"].includes(reason) && (range.failureReason || isVpnDownloadFailureHeld(state))
        ? range.failureReason ?? (isVpnDownloadForbiddenHeld(state)
          ? state.challenge?.kind === "forbidden" ? "challenge-forbidden" : "site-forbidden"
          : state.pauseReason ?? reason)
        : reason;
      range.intent = intent;
      range.userHeld = userPaused;
      const epoch = ++range.epoch;
      const previous = this.settleTransition(range);
      const lease = range.worker;
      if (lease && !lease.connected) lease.abort.abort();
      const cancellation = this.cancelEnrolled(range, range.task);
      const serverCheck = range.serverCheck;
      serverCheck?.abort.abort();
      let group = byPlan.get(range.planId);
      if (!group) {
        group = [];
        byPlan.set(range.planId, group);
      }
      group.push({ range, pauseReason, userPaused, disconnect, epoch, previous, lease, cancellation, serverCheck: serverCheck?.settled });
    }

    const planEntries = [...byPlan.entries()].sort(([, left], [, right]) => {
      const leftActive = left.some(item => item.lease !== undefined || item.serverCheck !== undefined);
      const rightActive = right.some(item => item.lease !== undefined || item.serverCheck !== undefined);
      return Number(rightActive) - Number(leftActive);
    });

    const planHandles = new Map<string, { resolve: () => void; reject: (error: unknown) => void }>();
    const transitions: Promise<void>[] = [];
    for (const [planId, group] of planEntries) {
      let resolve!: () => void;
      let reject!: (error: unknown) => void;
      const persisted = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
      void persisted.catch(() => undefined);
      planHandles.set(planId, { resolve, reject });
      for (const item of group) {
        const rangeOp = (async () => {
          await Promise.all([persisted, item.previous, item.cancellation, item.serverCheck]);
          if (item.disconnect && item.lease) await this.closeLease(item.lease);
        })();
        void rangeOp.catch(() => undefined);
        item.range.transition = rangeOp;
        transitions.push(rangeOp);
      }
    }

    const operation = (async () => {
      let dirty = false;
      let firstError: unknown;
      let processedInChunk = 0;
      try {
        for (let index = 0; index < planEntries.length; index++) {
          const [planId, group] = planEntries[index]!;
          const handle = planHandles.get(planId)!;
          try {
            const changed = await this.updatePlanRanges(
              planId,
              group.map(item => ({
                range: item.range,
                epoch: item.epoch,
                update: next => {
                  if (terminal(next)) return;
                  next.phase = "paused";
                  next.pauseReason = item.pauseReason;
                  next.userPaused = item.userPaused;
                },
              })),
              { publish: false },
            );
            if (changed) dirty = true;
            handle.resolve();
          } catch (error) {
            handle.reject(error);
            if (firstError === undefined) firstError = error;
          }
          processedInChunk++;
          if (processedInChunk >= BULK_PLAN_YIELD_INTERVAL && index + 1 < planEntries.length) {
            processedInChunk = 0;
            await yieldToEventLoop();
          }
        }
      } finally {
        if (dirty) this.publish();
      }
      const settled = await Promise.allSettled(transitions);
      const failed = settled.find(result => result.status === "rejected");
      if (firstError !== undefined) throw firstError;
      if (failed?.status === "rejected") throw failed.reason;
    })();

    const discovery = options.waitForDiscovery === false || this.profileDemand() ? undefined : this.activeDiscovery;
    if (!discovery) return operation;
    discovery.abort.abort();
    return Promise.allSettled([operation, discovery.promise]).then(settled => {
      const failed = settled.find(result => result.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
    });
  }

  private resumeRecoveryForRanges(ranges: readonly RangeRuntime[]): void {
    if (!this.runtime.resumeRecovery || !ranges.length) return;
    const jobs: Pick<ChapterDownloadJob, "id" | "pluginId">[] = [];
    for (const range of ranges) {
      const plan = this.plans.get(range.planId);
      if (!plan) continue;
      const state = this.state(range);
      for (let index = state.checkpoint; index < state.selectedChapterIds.length; index++) {
        jobs.push({ id: state.selectedChapterIds[index]!, pluginId: plan.pluginId });
      }
    }
    if (jobs.length) this.runtime.resumeRecovery(jobs);
  }

  private releaseClearedSourceStop(pluginId: string): void {
    if (!this.stoppedSources.has(pluginId)) return;
    const stillStopped = [...this.ranges.values()].some(range => {
      const plan = this.plans.get(range.planId);
      if (!plan || plan.pluginId !== pluginId) return false;
      const state = this.state(range);
      return !terminal(state) && state.pauseReason !== null && SOURCE_STOP_PAUSES.has(state.pauseReason);
    });
    if (!stillStopped) this.stoppedSources.delete(pluginId);
  }

  private async stopForSourceFailure(
    pluginId: string,
    reason: VpnDownloadPauseReason,
    originRange: RangeRuntime,
    originEpoch: number,
    error: unknown,
  ): Promise<void> {
    if (!this.isEpoch(originRange, originEpoch)) return;
    this.stoppedSources.set(pluginId, reason);
    originRange.failureReason = reason;
    const targets: HaltRangeTarget[] = [{ range: originRange, reason, userPaused: false, disconnect: true, intent: false }];
    for (const candidate of this.ranges.values()) {
      if (candidate === originRange) continue;
      const plan = this.plans.get(candidate.planId);
      if (!plan || plan.pluginId !== pluginId) continue;
      const state = this.state(candidate);
      if (terminal(state) || state.userPaused || isVpnDownloadFailureHeld(state) || candidate.failureReason) continue;
      candidate.manual = false;
      candidate.failureReason = reason;
      targets.push({ range: candidate, reason, userPaused: false, disconnect: true, intent: false });
    }
    this.notice(originRange, reason, error);
    await this.haltRanges(targets);
  }

  private notice(range: RangeRuntime, reason: string, error?: unknown): void {
    this.runtime.notice({ planId: range.planId, rangeId: range.rangeId, reason, ...(error === undefined ? {} : { error }) });
  }
}
