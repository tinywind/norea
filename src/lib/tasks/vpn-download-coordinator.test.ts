import { describe, expect, it, vi } from "vitest";
import { ChapterMediaIncompleteError } from "../chapter-media/errors";
import type { SavedVpnProfile } from "../plugin-vpn/profiles";
import { SourceAccessRequiredError, sourceAccessScopeKey } from "../plugins/source-access";
import { PluginVpnUnavailableError } from "../plugin-vpn/traffic";
import { PluginVpnTransportError } from "../plugin-vpn/transport";
import type { ChapterDownloadJob } from "./chapter-download";
import type { SourceAccessBlock } from "./source-access-gate";
import type { ChapterDownloadPhase, TaskHandle } from "./task-types";
import { TaskUserCancelledError } from "./task-errors";
import { DownloadRecoveryHoldError, DownloadRecoveryNextProfileError, DownloadRecoveryReconnectError } from "./download-recovery";
import type {
  VpnDownloadPlan, VpnDownloadProfile, VpnDownloadProfileCandidate, VpnDownloadProfileIssue, VpnDownloadProfileIssueInput,
  VpnDownloadRangeState, VpnDownloadWorkerRef,
} from "./vpn-download-types";
import { VpnDownloadCoordinator, type VpnDownloadChapterFailure, type VpnDownloadRuntime } from "./vpn-download-coordinator";
import { hasActiveVpnDownloads } from "./vpn-download-notifications";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const copy = <T>(value: T): T => structuredClone(value);
const until = (assertion: () => void) => vi.waitFor(assertion, { interval: 1, timeout: 1_000 });
const profile = (id: string): SavedVpnProfile => ({
  id, hash: `hash-${id}`, ip: `192.0.2.${id.charCodeAt(0)}`, protocol: "tcp", approvedAt: 1, approvalSequence: id.charCodeAt(0),
});

function range(id: string, profileId: string, ids: number[]): VpnDownloadRangeState {
  return {
    id, profileId, profileHash: `hash-${profileId}`, startChapterId: ids[0]!, endChapterId: ids.at(-1)!,
    chapterIds: [...ids], selectedChapterIds: [...ids], checkpoint: 0, phase: "paused", userPaused: false,
    pauseReason: null, attemptedProfileIds: [], attemptProfileId: null, generation: 0, challenge: null,
  };
}

function plan(ranges = [range("a", "a", [9, 2, 7])], id = "plan"): VpnDownloadPlan {
  return {
    id, batchId: `batch-${id}`, pluginId: "source", novelId: 10, title: "Work", mode: ranges.length > 1 ? "parallel" : "single",
    policies: { captcha: "nextProfile", cloudflare: "nextProfile" }, createdAt: 1, revision: 0, ranges,
  };
}

async function resumeOnAnotherProfile(coordinator: VpnDownloadCoordinator, rangeId: string): Promise<void> {
  const plan = coordinator.getPlans().find(value => value.ranges.some(range => range.id === rangeId))!;
  await coordinator.pauseRange(plan.id, rangeId);
  await coordinator.resumeRange(plan.id, rangeId);
}

function jobsFor(value: VpnDownloadPlan): ChapterDownloadJob[] {
  return value.ranges.flatMap(item => item.selectedChapterIds.map(id => Object.assign({
    id, title: `Chapter ${id}`, pluginId: value.pluginId, novelId: value.novelId, chapterPath: `/chapter/${id}`,
  }, { batchId: value.batchId, vpnPlanId: value.id, vpnRangeId: item.id })));
}

interface FakeTask {
  job: ChapterDownloadJob;
  worker: VpnDownloadWorkerRef;
  result: ReturnType<typeof deferred<unknown>>;
  cleanup: ReturnType<typeof deferred>;
  cancelled: boolean;
}

class Runtime implements VpnDownloadRuntime {
  readonly stored = new Map<string, VpnDownloadPlan>();
  readonly jobs = new Map<string, ChapterDownloadJob[]>();
  readonly tasks = new Map<string, FakeTask>();
  readonly native = new Map<number, { worker: VpnDownloadWorkerRef; profile: SavedVpnProfile }>();
  readonly events: string[] = [];
  readonly notices: { planId: string; rangeId: string; reason: string; error?: unknown }[] = [];
  readonly verifications: string[] = [];
  readonly issues: VpnDownloadProfileIssue[] = [];
  profiles = [profile("a"), profile("b"), profile("c"), profile("d")];
  defaultProfiles: string[] = [];
  online = true;
  switchAllowed = true;
  recoveryProfile?: VpnDownloadRuntime["recoveryProfile"];
  allowsConnectionProfileFailover?: VpnDownloadRuntime["allowsConnectionProfileFailover"];
  resumeRecovery?: VpnDownloadRuntime["resumeRecovery"];
  forgetRecovery?: VpnDownloadRuntime["forgetRecovery"];
  networkRecovery?: VpnDownloadRuntime["networkRecovery"];
  tryServerChapter?: (job: ChapterDownloadJob, signal: AbortSignal, onPhase?: (phase: ChapterDownloadPhase) => void) => Promise<boolean>;
  nativeGeneration = 0;
  holdCleanup = false;
  writesActive = 0;
  maxConcurrentWrites = 0;
  writeBarrier: ReturnType<typeof deferred> | null = null;
  connect: ((worker: VpnDownloadWorkerRef, value: SavedVpnProfile, signal: AbortSignal) => Promise<"connected" | "authentication-required">) | null = null;
  candidates: VpnDownloadProfileCandidate[] = [];
  readonly discoveries: boolean[] = [];
  readonly tested: string[] = [];
  readonly results: [string, boolean][] = [];
  test: ((candidate: VpnDownloadProfileCandidate, signal: AbortSignal) => Promise<boolean>) | null = null;
  readonly chapterFailures: { chapterId: number; error: unknown }[] = [];
  readonly storedChapterFailures = new Map<number, VpnDownloadChapterFailure>();
  chapterFailure: (attempts: number, error: unknown) => VpnDownloadChapterFailure = () => ({ failureClass: "content", nextRetryAt: null });

  async recordChapterFailure(job: ChapterDownloadJob, error: unknown): Promise<VpnDownloadChapterFailure> {
    this.chapterFailures.push({ chapterId: job.id, error });
    const failure = this.chapterFailure(this.chapterFailures.filter(item => item.chapterId === job.id).length, error);
    this.storedChapterFailures.set(job.id, copy(failure));
    return failure;
  }

  readonly reportedFailures: unknown[] = [];
  reportFailure(error: unknown): void { this.reportedFailures.push(error); }

  async clearChapterFailure(chapterId: number): Promise<void> { this.storedChapterFailures.delete(chapterId); }
  clearChapterFailures?: VpnDownloadRuntime["clearChapterFailures"];
  excludeFromDownloadGoals?: VpnDownloadRuntime["excludeFromDownloadGoals"];

  async loadChapterFailure(job: ChapterDownloadJob): Promise<VpnDownloadChapterFailure | undefined> {
    return copy(this.storedChapterFailures.get(job.id));
  }

  async findProfileCandidates(options: { poolEmpty: boolean; excludedIps?: ReadonlySet<string> }): Promise<readonly VpnDownloadProfileCandidate[]> {
    this.discoveries.push(options.poolEmpty);
    const found = this.candidates;
    this.candidates = [];
    return copy(found);
  }
  async testProfileCandidate(candidate: VpnDownloadProfileCandidate, signal: AbortSignal): Promise<boolean> {
    this.tested.push(candidate.candidateId);
    return this.test ? this.test(candidate, signal) : false;
  }
  recordProfileResult(value: VpnDownloadProfile, connected: boolean): void { this.results.push([value.id, connected]); }

  seed(value: VpnDownloadPlan): void {
    this.stored.set(value.id, copy(value));
    this.jobs.set(value.id, jobsFor(value));
  }

  async loadPlans(): Promise<VpnDownloadPlan[]> { return copy([...this.stored.values()]); }
  async generationFloor(): Promise<number> { return this.nativeGeneration; }
  async createPlan(value: VpnDownloadPlan, jobs: readonly ChapterDownloadJob[]): Promise<void> {
    if (this.stored.has(value.id)) throw new Error("Duplicate plan");
    this.stored.set(value.id, copy(value));
    this.jobs.set(value.id, copy([...jobs]));
  }
  async loadJobs(planId: string, rangeId: string): Promise<ChapterDownloadJob[]> {
    const value = this.stored.get(planId)!.ranges.find(item => item.id === rangeId)!;
    return copy(this.jobs.get(planId)!.filter(job => value.selectedChapterIds.includes(job.id)));
  }
  private async write<T>(operation: () => T): Promise<T> {
    this.writesActive++;
    this.maxConcurrentWrites = Math.max(this.maxConcurrentWrites, this.writesActive);
    try {
      if (this.writeBarrier) await this.writeBarrier.promise;
      return operation();
    } finally { this.writesActive--; }
  }
  async updatePlan(value: VpnDownloadPlan, expectedRevision: number, options?: { restartPassRangeId: string }): Promise<VpnDownloadPlan> {
    return this.write(() => {
      const previous = this.stored.get(value.id)!;
      if (previous.revision !== expectedRevision || value.revision !== expectedRevision) throw new Error("Stale CAS");
      for (const item of value.ranges) {
        const old = previous.ranges.find(old => old.id === item.id)!;
        if (item.checkpoint !== old.checkpoint) throw new Error("Non-atomic checkpoint");
        if (options?.restartPassRangeId === item.id && (old.phase !== "paused" || item.phase !== "paused" || item.generation <= old.generation)) {
          throw new Error("Explicit restart requires a paused range and higher generation");
        }
        if (old.attemptedProfileIds.some((id, index) => item.attemptedProfileIds[index] !== id)) {
          if (options?.restartPassRangeId !== item.id || item.attemptedProfileIds.length ||
            JSON.stringify(old.challenge) !== JSON.stringify(item.challenge)) throw new Error("Implicit episode reset");
        }
        if (old.challenge !== null && item.challenge === null) throw new Error("Challenge cleared before settlement");
      }
      const next = copy({ ...value, revision: expectedRevision + 1 });
      this.stored.set(value.id, next);
      return copy(next);
    });
  }
  async settleChapter(planId: string, rangeId: string, chapterId: number, generation: number): Promise<VpnDownloadPlan> {
    return this.write(() => {
      const value = copy(this.stored.get(planId)!);
      const item = value.ranges.find(candidate => candidate.id === rangeId)!;
      if (item.generation !== generation || item.selectedChapterIds[item.checkpoint] !== chapterId || item.phase === "cancelled") {
        throw new Error("Invalid settlement");
      }
      item.checkpoint++;
      item.challenge = null;
      item.attemptedProfileIds = [];
      delete item.consumedReallowRevisions;
      item.attemptProfileId = null;
      if (item.checkpoint === item.selectedChapterIds.length) item.phase = "completed";
      value.revision++;
      this.stored.set(planId, value);
      this.jobs.set(planId, this.jobs.get(planId)!.filter(job => job.id !== chapterId));
      this.events.push(`settle:${rangeId}:${chapterId}`);
      return copy(value);
    });
  }
  async cancelRange(planId: string, rangeId: string): Promise<VpnDownloadPlan> {
    return this.write(() => {
      const value = copy(this.stored.get(planId)!);
      const item = value.ranges.find(candidate => candidate.id === rangeId)!;
      if (item.phase !== "completed") item.phase = "cancelled";
      this.jobs.set(planId, this.jobs.get(planId)!.filter(job => !item.selectedChapterIds.includes(job.id)));
      value.revision++;
      this.stored.set(planId, value);
      this.events.push(`cancel-range:${rangeId}`);
      return copy(value);
    });
  }
  async cancelPlan(planId: string): Promise<void> {
    await this.write(() => {
      this.stored.delete(planId);
      this.jobs.delete(planId);
      this.events.push(`cancel-plan:${planId}`);
    });
  }
  async listProfiles(): Promise<readonly SavedVpnProfile[]> { return copy(this.profiles); }
  async loadProfileIssues(batchId: string) { return copy(this.issues.filter(issue => issue.batchId === batchId)); }
  async recordProfileIssue(input: VpnDownloadProfileIssueInput): Promise<VpnDownloadProfileIssue> {
    const index = this.issues.findIndex(issue => issue.batchId === input.batchId && issue.ip === input.ip);
    const issue = { ...copy(input), recordedAt: 123, excluded: true, revision: (this.issues[index]?.revision ?? 0) + 1 };
    if (index < 0) this.issues.push(issue);
    else this.issues[index] = issue;
    return copy(issue);
  }
  async reallowProfile(batchId: string, ip: string, revision: number): Promise<VpnDownloadProfileIssue> {
    const issue = this.issues.find(issue => issue.batchId === batchId && issue.ip === ip);
    if (!issue?.excluded || issue.revision !== revision) throw new Error("Stale issue revision");
    issue.excluded = false; issue.revision++;
    return copy(issue);
  }
  reservedProfileIds(): readonly string[] { return this.defaultProfiles; }
  canSwitchProfile(): boolean { return this.switchAllowed; }
  isOnline(): boolean { return this.online; }
  async connectWorker(worker: VpnDownloadWorkerRef, value: SavedVpnProfile, signal: AbortSignal): Promise<"connected" | "authentication-required"> {
    const stored = [...this.stored.values()].flatMap(item => item.ranges).find(item => item.id === worker.rangeId)!;
    if (stored.generation !== worker.generation || stored.attemptProfileId !== value.id || stored.profileHash !== value.hash) {
      throw new Error("Native connect preceded persisted identity/generation");
    }
    if ([...this.native.values()].some(item => item.profile.id === value.id)) throw new Error("Profile already leased");
    this.events.push(`connect:${worker.rangeId}:${value.id}:${worker.generation}`);
    const result = this.connect ? await this.connect(copy(worker), copy(value), signal) : "connected";
    if (result === "connected" && (this.native.get(worker.slot)?.worker.generation ?? 0) <= worker.generation) {
      this.native.set(worker.slot, { worker: copy(worker), profile: copy(value) });
    }
    return result;
  }
  async disconnectWorker(worker: VpnDownloadWorkerRef): Promise<void> {
    const current = this.native.get(worker.slot);
    if (current?.worker.generation === worker.generation && current.worker.rangeId === worker.rangeId) this.native.delete(worker.slot);
    this.events.push(`disconnect:${worker.rangeId}:${worker.generation}`);
  }
  async showWorker(worker: VpnDownloadWorkerRef, url: string): Promise<void> {
    if (this.native.get(worker.slot)?.worker.generation !== worker.generation) throw new Error("Wrong manual session");
    this.events.push(`show:${worker.rangeId}:${url}`);
  }
  enqueueChapter(job: ChapterDownloadJob, worker: VpnDownloadWorkerRef, planId: string): TaskHandle<unknown> {
    if (this.native.get(worker.slot)?.worker.generation !== worker.generation) throw new Error("No native route");
    if ([...this.tasks.values()].some(item => item.worker.rangeId === worker.rangeId && !item.cancelled &&
      !this.events.includes(`cleanup:${item.job.id}:${item.worker.generation}`))) throw new Error("Two chapters in one range");
    if (!this.stored.has(planId)) throw new Error("Missing plan");
    const id = `task-${this.tasks.size + 1}`;
    const item: FakeTask = { job: copy(job), worker: copy(worker), result: deferred<unknown>(), cleanup: deferred(), cancelled: false };
    this.tasks.set(id, item);
    this.events.push(`enqueue:${worker.rangeId}:${job.id}`);
    return { id, promise: item.result.promise };
  }
  cancelTask(taskId: string): void {
    const item = this.tasks.get(taskId)!;
    item.cancelled = true;
    this.events.push(`cancel:${taskId}`);
    item.result.reject(new DOMException("Task cancelled", "AbortError"));
    if (!this.holdCleanup) item.cleanup.resolve(undefined);
  }
  async waitForTask(taskId: string, worker: VpnDownloadWorkerRef): Promise<void> {
    const item = this.tasks.get(taskId)!;
    if (item.worker.generation !== worker.generation) throw new Error("Wrong executor cleanup");
    this.events.push(`waiting:${taskId}`);
    await item.cleanup.promise;
    this.events.push(`cleanup:${item.job.id}:${worker.generation}`);
  }
  requestVerification(taskId: string, worker: VpnDownloadWorkerRef): boolean {
    if (this.tasks.get(taskId)?.worker.generation !== worker.generation) throw new Error("Wrong canary");
    this.verifications.push(taskId);
    return true;
  }
  notice(value: Runtime["notices"][number]): void { this.notices.push(value); }

  task(rangeId: string, occurrence = 0): [string, FakeTask] {
    return [...this.tasks].filter(([, item]) => item.worker.rangeId === rangeId)[occurrence]!;
  }
  succeed(rangeId: string, occurrence = 0): void {
    const [, item] = this.task(rangeId, occurrence);
    item.result.resolve(undefined);
    item.cleanup.resolve(undefined);
  }
  block(rangeId: string, occurrence = 0, kind: "captcha" | "cloudflare" = "captcha", revision = 1): SourceAccessBlock {
    const [taskId, item] = this.task(rangeId, occurrence);
    const challenge = { kind, url: "https://source.test/challenge" };
    return {
      sourceId: item.job.pluginId, rangeId, workerGeneration: item.worker.generation, challenge,
      scopeKey: sourceAccessScopeKey(challenge.url, item.job.pluginId, rangeId), revision,
      originTaskId: taskId, detectedAt: 1, verificationRequested: false,
    };
  }
}

function current(coordinator: VpnDownloadCoordinator, rangeId: string): VpnDownloadRangeState {
  return coordinator.getPlans().flatMap(value => value.ranges).find(value => value.id === rangeId)!;
}

describe("VPN download coordinator", () => {
  it("waits for the foreground browser to close before allocating the shared worker", async () => {
    const runtime = new Runtime(); runtime.switchAllowed = false;
    const coordinator = new VpnDownloadCoordinator(runtime); const value = plan();
    await coordinator.start(value, jobsFor(value));
    expect(current(coordinator, "a").generation).toBe(0);
    expect(runtime.tasks.size).toBe(0); expect(runtime.native.size).toBe(0);
    expect(runtime.events.filter(event => event.startsWith("connect:"))).toEqual([]);
    expect(runtime.discoveries).toEqual([]);
    runtime.switchAllowed = true; coordinator.browserActivityChanged();
    await until(() => expect(runtime.task("a")?.[1].job.id).toBe(9));
    expect(runtime.native.size).toBe(1);
    await coordinator.cancelPlan("plan");
  });

  it("rechecks the foreground browser after persisting a connecting identity and before native connect", async () => {
    const runtime = new Runtime(); const entered = deferred(); const publication = deferred();
    const update = runtime.updatePlan.bind(runtime); let firstWrite = true;
    runtime.updatePlan = async (value, revision, options) => {
      if (firstWrite && value.ranges[0]?.phase === "connecting") {
        firstWrite = false; entered.resolve(undefined); await publication.promise;
      }
      return update(value, revision, options);
    };
    const coordinator = new VpnDownloadCoordinator(runtime); const value = plan();
    await coordinator.start(value, jobsFor(value)); await entered.promise;
    runtime.switchAllowed = false; publication.resolve(undefined);
    await until(() => expect(runtime.events.some(event => event.startsWith("disconnect:a:"))).toBe(true));
    const abandonedGeneration = current(coordinator, "a").generation;
    expect(current(coordinator, "a")).toMatchObject({ phase: "paused", pauseReason: null, attemptProfileId: null });
    expect(runtime.stored.get("plan")!.ranges[0]).toMatchObject({
      generation: abandonedGeneration, phase: "paused", pauseReason: null, attemptProfileId: null,
    });
    expect(hasActiveVpnDownloads(coordinator.getPlans())).toBe(false);
    expect(runtime.events.filter(event => event.startsWith("connect:"))).toEqual([]);
    expect(runtime.tasks.size).toBe(0); expect(runtime.native.size).toBe(0);
    runtime.switchAllowed = true; coordinator.browserActivityChanged();
    await until(() => expect(runtime.task("a")?.[1].job.id).toBe(9));
    expect(runtime.task("a")[1].worker.generation).toBeGreaterThan(abandonedGeneration);
    expect(runtime.issues).toEqual([]);
    await coordinator.cancelPlan("plan");
  });

  it("defers discovery probes when the foreground browser opens during candidate lookup and retries after it closes", async () => {
    const runtime = new Runtime(); runtime.profiles = [];
    const entered = deferred(); const found = deferred();
    let lookups = 0;
    runtime.findProfileCandidates = async options => {
      runtime.discoveries.push(options.poolEmpty);
      if (++lookups === 1) { entered.resolve(undefined); await found.promise; }
      return [{ candidateId: "candidate", ip: "192.0.2.30", score: 1 }];
    };
    runtime.test = async () => { runtime.profiles = [profile("z")]; return true; };
    const coordinator = new VpnDownloadCoordinator(runtime); const value = plan();
    await coordinator.start(value, jobsFor(value)); await entered.promise;
    runtime.switchAllowed = false; found.resolve(undefined);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(runtime.tested).toEqual([]); expect(lookups).toBe(1);
    expect(runtime.tasks.size).toBe(0);
    expect(current(coordinator, "a").pauseReason).not.toBe("profiles-exhausted");
    runtime.switchAllowed = true; coordinator.browserActivityChanged();
    await until(() => expect(runtime.task("a")?.[1].job.id).toBe(9));
    expect(lookups).toBe(2); expect(runtime.tested).toEqual(["candidate"]);
    expect(current(coordinator, "a").profileId).toBe("z");
    expect(runtime.notices).toEqual([]);
    await coordinator.cancelPlan("plan");
  });

  it.each(["chapter", "connection"] as const)("persists recovery profile exclusions after %s cleanup and before changing the shared route", async stage => {
    const runtime = new Runtime(); const publication = deferred(); const publishing = deferred();
    const update = runtime.updatePlan.bind(runtime); let writingExclusions = false;
    runtime.updatePlan = async (value, revision, options) => {
      const firstExclusionWrite = !writingExclusions && value.ranges[0]?.attemptedProfileIds.includes("b");
      if (firstExclusionWrite) {
        writingExclusions = true; publishing.resolve(undefined); await publication.promise;
      }
      const saved = await update(value, revision, options);
      if (firstExclusionWrite) runtime.events.push("recovery-exclusions:durable");
      return saved;
    };
    let connections = 0;
    runtime.connect = async () => {
      if (++connections === 1 && stage === "connection") throw new DownloadRecoveryNextProfileError("recovery", ["a", "b"]);
      return "connected";
    };
    const coordinator = new VpnDownloadCoordinator(runtime); const value = plan();
    await coordinator.start(value, jobsFor(value));
    let firstWorker: VpnDownloadWorkerRef;
    if (stage === "chapter") {
      await until(() => expect(runtime.tasks.size).toBe(1));
      const [taskId, first] = runtime.task("a"); firstWorker = first.worker;
      first.result.reject(new DownloadRecoveryNextProfileError("recovery", ["a", "b"]));
      await until(() => expect(runtime.events).toContain(`waiting:${taskId}`));
      expect(writingExclusions).toBe(false);
      expect(runtime.native.get(0)?.worker).toEqual(first.worker);
      expect(runtime.events.some(event => event.startsWith("disconnect:"))).toBe(false);
      first.cleanup.resolve(undefined);
    } else {
      await publishing.promise;
      firstWorker = { rangeId: "a", slot: 0, generation: current(coordinator, "a").generation };
    }
    await publishing.promise;
    expect(connections).toBe(1);
    expect(runtime.events.some(event => event.startsWith("disconnect:"))).toBe(false);
    expect(runtime.stored.get("plan")!.ranges[0]!.attemptedProfileIds).toEqual([]);
    expect(current(coordinator, "a").checkpoint).toBe(0);
    publication.resolve(undefined);
    const occurrence = stage === "chapter" ? 1 : 0;
    await until(() => expect(runtime.task("a", occurrence)?.[1].job.id).toBe(9));
    const replacement = runtime.task("a", occurrence)[1].worker;
    expect(current(coordinator, "a")).toMatchObject({ profileId: "c", attemptedProfileIds: ["a", "b", "c"], checkpoint: 0 });
    const durable = runtime.events.indexOf("recovery-exclusions:durable");
    const disconnected = runtime.events.indexOf(`disconnect:a:${firstWorker.generation}`);
    const connected = runtime.events.indexOf(`connect:a:c:${replacement.generation}`);
    expect(durable).toBeGreaterThanOrEqual(0); expect(disconnected).toBeGreaterThan(durable); expect(connected).toBeGreaterThan(disconnected);
    if (stage === "chapter") expect(durable).toBeGreaterThan(runtime.events.indexOf(`cleanup:9:${firstWorker.generation}`));
    expect(runtime.events.filter(event => event.startsWith("settle:"))).toEqual([]);
    expect(runtime.jobs.get("plan")?.map(job => job.id)).toEqual([9, 2, 7]);
    expect(runtime.issues).toEqual([]);
    await coordinator.cancelPlan("plan");
  });

  it("keeps a policy-held HTTP 404 at its checkpoint instead of skipping the chapter", async () => {
    const runtime = new Runtime(); const coordinator = new VpnDownloadCoordinator(runtime); const value = plan();
    await coordinator.start(value, jobsFor(value)); await until(() => expect(runtime.tasks.size).toBe(1));
    const cause = new Error("HTTP 404 Not Found"); const held = new DownloadRecoveryHoldError(cause.message, cause);
    const [, first] = runtime.task("a"); first.result.reject(held); first.cleanup.resolve(undefined);
    await until(() => expect(current(coordinator, "a").pauseReason).toBe("chapter-failed"));
    expect(current(coordinator, "a")).toMatchObject({ checkpoint: 0, phase: "paused" });
    expect(runtime.tasks.size).toBe(1);
    expect(runtime.jobs.get("plan")?.map(job => job.id)).toEqual([9, 2, 7]);
    expect(runtime.events.filter(event => event.startsWith("settle:"))).toEqual([]);
    expect(runtime.chapterFailures).toEqual([{ chapterId: 9, error: held }]);
    expect(runtime.issues).toEqual([]);
    await coordinator.cancelPlan("plan");
  });

  it("retries a failed connection on its pinned profile with a new generation after closing the old lease", async () => {
    const runtime = new Runtime(); const closing = deferred(); const release = deferred();
    const disconnect = runtime.disconnectWorker.bind(runtime); let firstClose = true;
    runtime.disconnectWorker = async worker => {
      if (firstClose) { firstClose = false; closing.resolve(undefined); await release.promise; }
      await disconnect(worker);
    };
    const receivedJobs: (ChapterDownloadJob | undefined)[] = [];
    const connect = runtime.connectWorker.bind(runtime);
    runtime.connectWorker = async (worker, profile, signal, job?: ChapterDownloadJob) => {
      receivedJobs.push(copy(job)); return connect(worker, profile, signal);
    };
    let attempts = 0;
    runtime.connect = async (_worker, value) => {
      if (++attempts === 1) {
        runtime.profiles = [profile("b"), profile("a")];
        runtime.recoveryProfile = () => ({ id: value.id, hash: value.hash });
        throw new DownloadRecoveryReconnectError();
      }
      return "connected";
    };
    const coordinator = new VpnDownloadCoordinator(runtime); const value = plan();
    await coordinator.start(value, jobsFor(value)); await closing.promise;
    const firstGeneration = current(coordinator, "a").generation;
    expect(attempts).toBe(1); expect(runtime.tasks.size).toBe(0);
    expect(current(coordinator, "a")).toMatchObject({ checkpoint: 0, attemptedProfileIds: [] });
    release.resolve(undefined);
    await until(() => expect(runtime.task("a")?.[1].job.id).toBe(9));
    const replacement = runtime.task("a")[1].worker;
    expect(replacement.generation).toBeGreaterThan(firstGeneration);
    expect(current(coordinator, "a")).toMatchObject({ profileId: "a", profileHash: "hash-a", checkpoint: 0 });
    expect(receivedJobs).toEqual([jobsFor(value)[0], jobsFor(value)[0]]);
    expect(runtime.events.filter(event => event.startsWith("connect:"))).toEqual([
      `connect:a:a:${firstGeneration}`, `connect:a:a:${replacement.generation}`,
    ]);
    expect(runtime.events.indexOf(`disconnect:a:${firstGeneration}`)).toBeLessThan(runtime.events.indexOf(`connect:a:a:${replacement.generation}`));
    expect(runtime.issues).toEqual([]); expect(runtime.notices).toEqual([]);
    await coordinator.cancelPlan("plan");
  });

  it.each(["retry", "nextProfile"] as const)("preserves an explicit pause when connectivity returns during %s recovery cleanup", async action => {
    const runtime = new Runtime(); const reserve = vi.fn(() => ({ action, usedProfileIds: action === "nextProfile" ? ["a"] : [] }));
    runtime.networkRecovery = reserve;
    const coordinator = new VpnDownloadCoordinator(runtime); const value = plan();
    await coordinator.start(value, jobsFor(value)); await until(() => expect(runtime.tasks.size).toBe(1));
    const [, first] = runtime.task("a"); runtime.holdCleanup = true; runtime.online = false;
    const offline = coordinator.networkChanged(false);
    await until(() => expect(first.cancelled).toBe(true));
    const pausing = coordinator.pauseRange("plan", "a");
    runtime.online = true; const online = coordinator.networkChanged(true);
    first.cleanup.resolve(undefined); await Promise.all([offline, pausing, online]); runtime.holdCleanup = false;
    coordinator.browserActivityChanged(); await coordinator.profilesChanged();
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(reserve.mock.calls[0]).toEqual([jobsFor(value)[0], profile("a")]);
    expect(current(coordinator, "a")).toMatchObject({ phase: "paused", userPaused: true, checkpoint: 0 });
    expect(runtime.stored.get("plan")!.ranges[0]!.attemptedProfileIds).toEqual(action === "nextProfile" ? ["a"] : []);
    expect(runtime.tasks.size).toBe(1); expect(runtime.native.size).toBe(0);
    expect(runtime.jobs.get("plan")).toHaveLength(3);
    await coordinator.resumeRange("plan", "a");
    await until(() => expect(runtime.task("a", 1)?.[1].job.id).toBe(9));
    expect(current(coordinator, "a").profileId).toBe(action === "nextProfile" ? "b" : "a");
    await coordinator.cancelPlan("plan");
  });

  it.each([
    "HTTP 401 Unauthorized", "HTTP 429 Too Many Requests", "HTTP 503 Service Unavailable",
    "webview_extract: timeout after 35000ms", "Plugin parser failed",
  ])("holds the first failed chapter without a replacement or automatic retry: %s", async message => {
    const runtime = new Runtime(); const coordinator = new VpnDownloadCoordinator(runtime); const value = plan();
    runtime.chapterFailure = () => ({ failureClass: "transient", nextRetryAt: Date.now() + 5 });
    await coordinator.start(value, jobsFor(value)); await until(() => expect(runtime.tasks.size).toBe(1));
    const [, first] = runtime.task("a"); first.result.reject(new Error(message)); first.cleanup.resolve(undefined);
    await until(() => expect(current(coordinator, "a").phase).toBe("paused"));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(runtime.tasks.size).toBe(1);
    expect(runtime.events.filter(event => event.startsWith("connect:"))).toHaveLength(1);
    expect(current(coordinator, "a").checkpoint).toBe(0);
    await coordinator.cancelPlan(value.id);
  });

  it.each(["Write failed", "HTTP 404 while writing a local checkpoint"])("holds all VPN ranges after a storage error while keeping their unfinished jobs: %s", async message => {
    const runtime = new Runtime(); const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan([range("a", "a", [1, 2]), range("b", "b", [3, 4])]);
    await coordinator.start(value, jobsFor(value)); await until(() => expect(runtime.tasks.size).toBe(2));
    const error = Object.assign(new Error(message), { code: "chapter-storage-failed" });
    const [, first] = runtime.task("a"); first.result.reject(error); first.cleanup.resolve(undefined);
    await until(() => expect(coordinator.getPlans()[0]!.ranges.every(item => item.pauseReason === "runtime-error")).toBe(true));
    expect(runtime.jobs.get(value.id)).toHaveLength(4);
    expect(runtime.reportedFailures).toContain(error);
    expect(coordinator.getPlans()[0]!.ranges.map(item => item.checkpoint)).toEqual([0, 0]);
    await coordinator.cancelPlan(value.id);
  });

  it("does not let a delayed explicit pass restart clear a newer user pause", async () => {
    const runtime = new Runtime(); const value = plan(); value.ranges[0]!.pauseReason = "chapter-failed"; runtime.seed(value);
    const coordinator = new VpnDownloadCoordinator(runtime); await coordinator.restore();
    const entered = deferred(); const clear = deferred();
    runtime.clearChapterFailure = async () => { entered.resolve(undefined); await clear.promise; };
    const resuming = coordinator.resumeRange(value.id, "a", { restartPass: true }); await entered.promise;
    await coordinator.pauseRange(value.id, "a"); clear.resolve(undefined); await resuming;
    expect(current(coordinator, "a")).toMatchObject({ phase: "paused", userPaused: true, pauseReason: "chapter-failed" });
    expect(runtime.tasks.size).toBe(0);
    await coordinator.cancelPlan(value.id);
  });

  it.each(["finder", "probe"] as const)("holds a discovery exception from %s with its original cause", async stage => {
    const runtime = new Runtime(); runtime.profiles = [];
    const error = new Error("Discovery failed");
    if (stage === "finder") runtime.findProfileCandidates = async () => { throw error; };
    else {
      runtime.candidates = [{ candidateId: "one", ip: "192.0.2.30", score: 1 }];
      runtime.test = async () => { throw error; };
    }
    const coordinator = new VpnDownloadCoordinator(runtime); const value = plan();
    await coordinator.start(value, jobsFor(value));
    await until(() => expect(current(coordinator, "a").pauseReason).toBe("download-failed"));
    expect(runtime.notices).toContainEqual({ planId: value.id, rangeId: "a", reason: "download-failed", error });
    await coordinator.profilesChanged(); expect(runtime.tasks.size).toBe(0);
    expect(current(coordinator, "a").pauseReason).toBe("download-failed");
    await coordinator.cancelPlan(value.id);
  });

  it("settles a chapter HTTP 404 without marking it downloaded and continues on the same worker", async () => {
    const runtime = new Runtime(); const coordinator = new VpnDownloadCoordinator(runtime); const value = plan();
    await coordinator.start(value, jobsFor(value)); await until(() => expect(runtime.tasks.size).toBe(1));
    const [, first] = runtime.task("a"); first.result.reject(new Error("HTTP 404 Not Found")); first.cleanup.resolve(undefined);
    await until(() => expect(runtime.tasks.size).toBe(2));
    expect(current(coordinator, "a").checkpoint).toBe(1);
    expect(runtime.task("a", 1)[1].job.id).toBe(value.ranges[0]!.selectedChapterIds[1]);
    expect(runtime.chapterFailures.map(item => item.chapterId)).toEqual([9]);
    expect(runtime.events.filter(event => event.startsWith("connect:"))).toHaveLength(1);
    await coordinator.cancelPlan(value.id);
  });

  it("settles an incomplete-media chapter timeout without marking it downloaded and continues on the same worker", async () => {
    const runtime = new Runtime(); const coordinator = new VpnDownloadCoordinator(runtime); const value = plan();
    await coordinator.start(value, jobsFor(value)); await until(() => expect(runtime.tasks.size).toBe(1));
    const [, first] = runtime.task("a");
    first.result.reject(new ChapterMediaIncompleteError([
      { fileName: "0009-page.jpg", message: "scraper: browser fetch to https://img.goodtoon9001.top timed out after 30000ms", url: "https://img.goodtoon9001.top/0009.jpg" },
    ]));
    first.cleanup.resolve(undefined);
    await until(() => expect(runtime.tasks.size).toBe(2));
    expect(current(coordinator, "a").checkpoint).toBe(1);
    expect(runtime.task("a", 1)[1].job.id).toBe(value.ranges[0]!.selectedChapterIds[1]);
    expect(runtime.chapterFailures.map(item => item.chapterId)).toEqual([9]);
    expect(runtime.events.filter(event => event.startsWith("connect:"))).toHaveLength(1);
    await coordinator.cancelPlan(value.id);
  });

  it("halts the VPN range instead of skipping when incomplete media mixes 404 with 429", async () => {
    const runtime = new Runtime(); const coordinator = new VpnDownloadCoordinator(runtime); const value = plan();
    await coordinator.start(value, jobsFor(value)); await until(() => expect(runtime.tasks.size).toBe(1));
    const [, first] = runtime.task("a");
    first.result.reject(new ChapterMediaIncompleteError([
      { fileName: "0001.jpg", status: 404, message: "HTTP 404", url: "https://img.example/0001.jpg" },
      { fileName: "0002.jpg", status: 429, message: "HTTP 429", url: "https://img.example/0002.jpg" },
    ]));
    first.cleanup.resolve(undefined);
    await until(() => expect(current(coordinator, "a").pauseReason).toBe("chapter-failed"));
    expect(current(coordinator, "a").checkpoint).toBe(0);
    expect(runtime.tasks.size).toBe(1);
    await coordinator.cancelPlan(value.id);
  });

  it.each(["chapter-failed", "download-failed", "runtime-error", "authentication-required", "verification-unavailable"])(
    "preserves the %s hold through restore, run Pause and work Resume", async pauseReason => {
      const runtime = new Runtime(); const value = plan();
      Object.assign(value.ranges[0]!, { phase: "paused", pauseReason }); runtime.seed(value);
      const coordinator = new VpnDownloadCoordinator(runtime); await coordinator.restore();
      await coordinator.stopAutomatic(); await coordinator.resumeWork("source", 10, () => true);
      expect(current(coordinator, "a")).toMatchObject({ phase: "paused", pauseReason, checkpoint: 0 });
      expect(runtime.tasks.size).toBe(0);
      await coordinator.cancelPlan(value.id);
    },
  );

  it("aborts discovery and keeps Stop pending until its native probe has settled", async () => {
    const runtime = new Runtime();
    runtime.profiles = [];
    runtime.candidates = [{ candidateId: "probe", ip: "192.0.2.20", score: 1 }];
    const cleanup = deferred<boolean>();
    let signal: AbortSignal | undefined;
    runtime.test = async (_candidate, cancellation) => { signal = cancellation; return cleanup.promise; };
    const coordinator = new VpnDownloadCoordinator(runtime);
    await coordinator.start(plan(), jobsFor(plan()));
    await until(() => expect(runtime.tested).toEqual(["probe"]));
    let stopped = false;
    const stop = coordinator.stopAutomatic().then(() => { stopped = true; });
    await until(() => expect(signal?.aborted).toBe(true));
    expect(stopped).toBe(false);
    cleanup.resolve(false);
    await stop;
    expect(stopped).toBe(true);
    expect(runtime.native.size).toBe(0);
  });
  it.each(["pause-range", "pause-work", "cancel-range", "cancel-plan"] as const)("stops discovery after %s removes its last demand and waits for cleanup", async action => {
    const runtime = new Runtime();
    runtime.profiles = [];
    runtime.candidates = [{ candidateId: "probe", ip: "192.0.2.20", score: 1 }];
    const cleanup = deferred<boolean>();
    let signal: AbortSignal | undefined;
    runtime.test = async (_candidate, cancellation) => { signal = cancellation; return cleanup.promise; };
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan();
    await coordinator.start(value, jobsFor(value));
    await until(() => expect(runtime.tested).toEqual(["probe"]));
    let stopped = false;
    const stop = (action === "pause-range" ? coordinator.pauseRange(value.id, "a") :
      action === "pause-work" ? coordinator.pauseWork(value.pluginId, value.novelId) :
      action === "cancel-range" ? coordinator.cancelRange(value.id, "a") : coordinator.cancelPlan(value.id))
      .then(() => { stopped = true; });
    try {
      await until(() => expect(signal?.aborted).toBe(true));
      expect(stopped).toBe(false);
    } finally {
      cleanup.resolve(false);
      await stop;
    }
    expect(stopped).toBe(true);
  });

  it("keeps shared discovery running while another unpaused range still needs profiles", async () => {
    const runtime = new Runtime();
    runtime.profiles = [];
    runtime.candidates = [{ candidateId: "probe", ip: "192.0.2.20", score: 1 }];
    const cleanup = deferred<boolean>();
    let signal: AbortSignal | undefined;
    runtime.test = async (_candidate, cancellation) => { signal = cancellation; return cleanup.promise; };
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan([range("a", "a", [1]), range("b", "b", [2])]);
    await coordinator.start(value, jobsFor(value));
    await until(() => expect(runtime.tested).toEqual(["probe"]));

    await coordinator.pauseRange(value.id, "a");
    expect(signal?.aborted).toBe(false);

    const stop = coordinator.stopAutomatic();
    cleanup.resolve(false);
    await stop;
  });

  it("preserves probe cleanup failures and waits for sibling probes before rejecting Stop", async () => {
    const runtime = new Runtime();
    runtime.profiles = [];
    runtime.candidates = ["first", "second"].map((candidateId, index) => ({ candidateId, ip: `192.0.2.${20 + index}`, score: 1 }));
    const first = deferred<boolean>();
    const second = deferred<boolean>();
    runtime.test = async candidate => candidate.candidateId === "first" ? first.promise : second.promise;
    const coordinator = new VpnDownloadCoordinator(runtime);
    await coordinator.start(plan(), jobsFor(plan()));
    await until(() => expect(runtime.tested).toEqual(["first", "second"]));
    let settled = false;
    const stop = coordinator.stopAutomatic();
    void stop.then(() => { settled = true; }, () => { settled = true; });
    const rejection = expect(stop).rejects.toThrow("probe cleanup could not be confirmed");
    first.reject(new Error("probe cleanup could not be confirmed"));
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(settled).toBe(false);
    second.resolve(false);
    await rejection;
  });

  it("treats a settled AbortError as successful cleanup when pausing the last range", async () => {
    const runtime = new Runtime();
    runtime.profiles = [];
    runtime.candidates = [{ candidateId: "probe", ip: "192.0.2.20", score: 1 }];
    let cleaned = false;
    runtime.test = (_candidate, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => {
        cleaned = true;
        reject(new DOMException("cancelled", "AbortError"));
      }, { once: true });
    });
    const coordinator = new VpnDownloadCoordinator(runtime);
    await coordinator.start(plan(), jobsFor(plan()));
    await until(() => expect(runtime.tested).toEqual(["probe"]));
    await expect(coordinator.pauseRange("plan", "a")).resolves.toBeUndefined();
    expect(cleaned).toBe(true);
  });

  it("persists an accepted timeout behind a sibling write even when Pause changes its epoch", async () => {
    const runtime = new Runtime();
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan([range("a", "a", [1]), range("b", "b", [2])]);
    let pauseSibling: Promise<void> | undefined;
    let pauseTimedOut: Promise<void> | undefined;
    try {
      await coordinator.start(value, jobsFor(value));
      await until(() => expect(runtime.tasks.size).toBe(2));
      runtime.writeBarrier = deferred();
      pauseSibling = coordinator.pauseRange("plan", "b");
      await until(() => expect(runtime.writesActive).toBe(1));
      const [taskId, task] = runtime.task("a");
      task.result.reject(new Error("webview_extract: timeout after 35000ms")); task.cleanup.resolve(undefined);
      await until(() => expect(runtime.events).toContain(`cleanup:1:${task.worker.generation}`));
      expect(runtime.events).toContain(`waiting:${taskId}`);
      pauseTimedOut = coordinator.pauseRange("plan", "a");
      runtime.writeBarrier.resolve(undefined); runtime.writeBarrier = null;
      await Promise.all([pauseSibling, pauseTimedOut]);
      expect(runtime.stored.get("plan")!.ranges[0]).toMatchObject({
        phase: "paused", userPaused: true, pauseReason: "chapter-failed", checkpoint: 0, attemptedProfileIds: ["a"],
      });
      expect(runtime.tasks.size).toBe(2);
      await coordinator.resumeRange("plan", "a");
      await until(() => expect(runtime.tasks.size).toBe(3));
      expect(current(coordinator, "a").profileId).toBe("b");
    } finally {
      runtime.writeBarrier?.resolve(undefined); runtime.writeBarrier = null;
      await Promise.all([pauseSibling, pauseTimedOut]);
      await coordinator.stopAutomatic();
    }
  });

  it("does not retry a consumed reallowed profile on ordinary Resume after process restore", async () => {
    const runtime = new Runtime(); runtime.profiles = [profile("a")];
    const coordinator = new VpnDownloadCoordinator(runtime);
    const restored = new VpnDownloadCoordinator(runtime);
    const value = plan();
    try {
      await coordinator.start(value, jobsFor(value));
      await until(() => expect(runtime.tasks.size).toBe(1));
      const original = runtime.task("a")[1];
      original.result.reject(new PluginVpnUnavailableError()); original.cleanup.resolve(undefined);
      await until(() => expect(current(coordinator, "a").pauseReason).toBe("chapter-failed"));
      const issue = runtime.issues[0]!;
      await coordinator.reallowProfile(issue.batchId, issue.ip, issue.revision);
      expect(runtime.tasks.size).toBe(1);
      await coordinator.resumeRange("plan", "a");
      await until(() => expect(runtime.tasks.size).toBe(2));
      const retry = runtime.task("a", 1)[1];
      retry.result.reject(new Error("webview_extract: timeout after 35000ms")); retry.cleanup.resolve(undefined);
      await until(() => expect(current(coordinator, "a").pauseReason).toBe("chapter-failed"));
      await coordinator.stopAutomatic();
      await restored.restore();
      await restored.resumeRange("plan", "a");
      await until(() => expect(current(restored, "a").pauseReason === "profiles-exhausted" || runtime.tasks.size > 2).toBe(true));
      expect(runtime.tasks.size).toBe(2);
      expect(current(restored, "a")).toMatchObject({ checkpoint: 0, attemptedProfileIds: ["a"] });
      expect(runtime.issues).toMatchObject([{ cause: "page-unresponsive", excluded: true, revision: 3 }]);
    } finally { await coordinator.stopAutomatic(); await restored.stopAutomatic(); }
  });

  it("holds simultaneous timeouts without leasing a paused range profile", async () => {
    const runtime = new Runtime(); runtime.profiles = [profile("a"), profile("b"), profile("c")];
    const coordinator = new VpnDownloadCoordinator(runtime);
    const held = range("c", "c", [3]); held.userPaused = true;
    const value = plan([range("a", "a", [1]), range("b", "b", [2]), held]);
    try {
      await coordinator.start(value, jobsFor(value));
      await until(() => expect(runtime.tasks.size).toBe(2));
      for (const id of ["a", "b"]) {
        const task = runtime.task(id)[1];
        task.result.reject(new Error("webview_extract: timeout after 35000ms"));
        task.cleanup.resolve(undefined);
      }
      await until(() => expect([current(coordinator, "a").pauseReason, current(coordinator, "b").pauseReason]).toEqual(["chapter-failed", "chapter-failed"]));
      expect(runtime.tasks.size).toBe(2);
      expect(current(coordinator, "c")).toMatchObject({ profileId: "c", userPaused: true, phase: "paused", generation: 0 });
      expect(runtime.issues.map(issue => [issue.profileId, issue.cause, issue.excluded]).sort()).toEqual([
        ["a", "page-unresponsive", true], ["b", "page-unresponsive", true],
      ]);
    } finally { await coordinator.stopAutomatic(); }
  });

  it("stops a pause-policy canary after a scraper timeout instead of reconnecting the same profile", async () => {
    const runtime = new Runtime();
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan(); value.policies.captcha = "pause";
    try {
      await coordinator.start(value, jobsFor(value));
      await until(() => expect(runtime.tasks.size).toBe(1));
      await coordinator.handleTaskChallenge(runtime.task("a")[0], runtime.block("a"));
      await coordinator.pauseRange("plan", "a");
      const issue = runtime.issues[0]!;
      await coordinator.reallowProfile(issue.batchId, issue.ip, issue.revision);
      await coordinator.resumeRange("plan", "a");
      await until(() => expect(runtime.tasks.size).toBe(2));
      const retry = runtime.task("a", 1)[1];
      retry.result.reject(new Error("webview_extract: timeout after 35000ms"));
      retry.cleanup.resolve(undefined);
      await until(() => expect(current(coordinator, "a").pauseReason === "chapter-failed" || runtime.tasks.size > 2).toBe(true));
      expect(runtime.tasks.size).toBe(2);
      expect(runtime.native.size).toBe(0);
      expect(current(coordinator, "a")).toMatchObject({
        phase: "paused", pauseReason: "chapter-failed", checkpoint: 0, attemptedProfileIds: ["a"],
        challenge: { kind: "captcha" },
      });
    } finally { await coordinator.stopAutomatic(); }
  });

  it.each([
    ["webview_extract: timeout after 35000ms", "page-unresponsive"],
    ["webview_fetch: timeout after 30000ms", "page-unresponsive"],
    ["Android scraper extract timed out", "page-unresponsive"],
    ["scraper: browser fetch to https://source.test/chapter/9 timed out after 30000ms", "page-unresponsive"],
    ["scraper: browser navigation to https://source.test/chapter/9 timed out after 30000ms", "page-unresponsive"],
    ["scraper: timed out preparing fetch context https://source.test/", "page-unresponsive"],
    ["scraper: timed out preparing extract context https://source.test/chapter/9", "page-unresponsive"],
    ["scraper: navigation failed (-11): net::ERR_TUNNEL_CONNECTION_FAILED at https://source.test", "page-unresponsive"],
  ])("holds %s and changes the route only after explicit range resume", async (message, cause) => {
    const runtime = new Runtime(); runtime.profiles = [profile("a"), profile("b")];
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan();
    try {
      await coordinator.start(value, jobsFor(value));
      await until(() => expect(runtime.tasks.size).toBe(1));
      const original = runtime.task("a")[1];
      original.result.reject(new Error(message));
      await until(() => expect(runtime.events).toContain("waiting:task-1"));
      expect(runtime.tasks.size).toBe(1);
      original.cleanup.resolve(undefined);
      await until(() => expect(current(coordinator, "a").pauseReason).toBe("chapter-failed"));
      expect(runtime.tasks.size).toBe(1);
      await coordinator.resumeRange("plan", "a");
      await until(() => expect(runtime.tasks.size).toBe(2));
      const replacement = runtime.task("a", 1)[1];
      expect(replacement.job.id).toBe(9);
      expect(replacement.worker.generation).toBeGreaterThan(original.worker.generation);
      expect(current(coordinator, "a")).toMatchObject({
        profileId: "b", checkpoint: 0, selectedChapterIds: [9, 2, 7],
      });
      expect(runtime.issues).toMatchObject([{ profileId: "a", cause, excluded: true }]);
      expect(runtime.events.indexOf(`cleanup:9:${original.worker.generation}`))
        .toBeLessThan(runtime.events.findIndex(event => event.startsWith("connect:a:b:")));
      runtime.succeed("a", 1);
      await until(() => expect(runtime.tasks.size).toBe(3));
      expect(runtime.task("a", 2)[1].job.id).toBe(2);
      expect(current(coordinator, "a")).toMatchObject({ checkpoint: 1, attemptedProfileIds: [] });
    } finally { await coordinator.stopAutomatic(); }
  });

  it("stops the range on HTTP 403 without trying the next VPN profile", async () => {
    const runtime = new Runtime(); runtime.profiles = [profile("a"), profile("b")];
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan();
    try {
      await coordinator.start(value, jobsFor(value));
      await until(() => expect(runtime.tasks.size).toBe(1));
      const original = runtime.task("a")[1];
      original.result.reject(new Error("HTTP 403 Forbidden on https://source.test/chapter/9"));
      original.cleanup.resolve(undefined);
      await until(() => expect(current(coordinator, "a").pauseReason).toBe("site-forbidden"));
      expect(current(coordinator, "a")).toMatchObject({ phase: "paused", checkpoint: 0 });
      expect(runtime.tasks.size).toBe(1);
      expect(runtime.native.size).toBe(0);
      expect(runtime.issues).toMatchObject([{ profileId: "a", cause: "site-forbidden", excluded: true }]);
    } finally { await coordinator.stopAutomatic(); }
  });

  it("requires a manual resume after each scraper timeout and keeps the IPs for other batches", async () => {
    const runtime = new Runtime(); runtime.profiles = [profile("a"), profile("b")];
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan();
    try {
      await coordinator.start(value, jobsFor(value));
      for (let attempt = 0; attempt < 2; attempt++) {
        await until(() => expect(runtime.tasks.size).toBe(attempt + 1));
        const task = runtime.task("a", attempt)[1];
        task.result.reject(new Error("webview_extract: timeout after 35000ms"));
        task.cleanup.resolve(undefined);
        await until(() => expect(current(coordinator, "a").pauseReason).toBe("chapter-failed"));
        expect(runtime.tasks.size).toBe(attempt + 1);
        await coordinator.resumeRange("plan", "a");
      }
      await until(() => expect(current(coordinator, "a").pauseReason).toBe("profiles-exhausted"));
      await coordinator.profilesChanged();
      expect(runtime.tasks.size).toBe(2);
      expect(runtime.issues.map(issue => [issue.batchId, issue.profileId, issue.cause, issue.excluded])).toEqual([
        ["batch-plan", "a", "page-unresponsive", true], ["batch-plan", "b", "page-unresponsive", true],
      ]);
      expect(current(coordinator, "a")).toMatchObject({ checkpoint: 0, attemptedProfileIds: ["a", "b"] });
      const next = plan([range("next", "a", [20])], "next-work");
      await coordinator.start(next, jobsFor(next));
      await until(() => expect(runtime.tasks.size).toBe(3));
      expect(runtime.task("next")[1].job.id).toBe(20);
    } finally { await coordinator.stopAutomatic(); }
  });

  it("does not loop over a previously reallowed IP after a scraper timeout", async () => {
    const runtime = new Runtime(); runtime.profiles = [profile("a")];
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan();
    try {
      await coordinator.start(value, jobsFor(value));
      await until(() => expect(runtime.tasks.size).toBe(1));
      const original = runtime.task("a")[1];
      original.result.reject(new PluginVpnUnavailableError()); original.cleanup.resolve(undefined);
      await until(() => expect(current(coordinator, "a").pauseReason).toBe("chapter-failed"));
      const issue = runtime.issues[0]!;
      await coordinator.reallowProfile(issue.batchId, issue.ip, issue.revision);
      expect(runtime.tasks.size).toBe(1);
      await coordinator.resumeRange("plan", "a");
      await until(() => expect(runtime.tasks.size).toBe(2));
      const retry = runtime.task("a", 1)[1];
      retry.result.reject(new Error("webview_extract: timeout after 35000ms")); retry.cleanup.resolve(undefined);
      await until(() => expect(current(coordinator, "a").pauseReason).toBe("chapter-failed"));
      await coordinator.profilesChanged();
      expect(runtime.tasks.size).toBe(2);
      expect(runtime.issues).toMatchObject([{ cause: "page-unresponsive", excluded: true, revision: 3 }]);
    } finally { await coordinator.stopAutomatic(); }
  });

  it("keeps an explicit pause when a timed-out scraper is still settling", async () => {
    const runtime = new Runtime(); runtime.holdCleanup = true;
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan();
    try {
      await coordinator.start(value, jobsFor(value));
      await until(() => expect(runtime.tasks.size).toBe(1));
      const task = runtime.task("a")[1];
      task.result.reject(new Error("webview_extract: timeout after 35000ms"));
      const paused = coordinator.pauseRange("plan", "a");
      task.cleanup.resolve(undefined); await paused;
      await coordinator.profilesChanged();
      expect(runtime.tasks.size).toBe(1);
      expect(current(coordinator, "a")).toMatchObject({ checkpoint: 0, userPaused: true, pauseReason: "user-paused" });
    } finally { await coordinator.stopAutomatic(); }
  });

  it("keeps a healthy connection through its frozen range and automatically assigns its released profile to a waiting work", async () => {
    const runtime = new Runtime(); runtime.profiles = [profile("a")];
    const coordinator = new VpnDownloadCoordinator(runtime); coordinator.setWorkerLimit(1);
    const first = plan([range("first-range", "a", [1, 2, 3])], "first-work");
    const second = plan([range("second-range", "a", [10])], "second-work");
    try {
      await coordinator.start(first, jobsFor(first));
      await until(() => expect(runtime.tasks.size).toBe(1));
      await coordinator.start(second, jobsFor(second));
      runtime.succeed("first-range");
      await until(() => expect(runtime.tasks.size).toBe(2));
      expect([...runtime.tasks.values()].map(task => task.job.id)).toEqual([1, 2]);
      expect(coordinator.getPlans().find(plan => plan.id === first.id)?.ranges[0]?.checkpoint).toBe(1);
      runtime.succeed("first-range", 1);
      await until(() => expect(runtime.tasks.size).toBe(3));
      runtime.succeed("first-range", 2);
      await until(() => expect(runtime.tasks.size).toBe(4));
      expect([...runtime.tasks.values()].map(task => task.job.id)).toEqual([1, 2, 3, 10]);
      expect(runtime.events.filter(event => event.startsWith("connect:first-range:"))).toHaveLength(1);
    } finally { await coordinator.stopAutomatic(); }
  });

  it.each([3, 10])("dispatches %s globally bounded isolated workers for one automatically partitioned work", async limit => {
    const runtime = new Runtime();
    runtime.profiles = Array.from({ length: 10 }, (_, index) => profile(String.fromCharCode(97 + index)));
    const coordinator = new VpnDownloadCoordinator(runtime);
    coordinator.setWorkerLimit(limit);
    const value = plan(runtime.profiles.map((item, index) => range(item.id, item.id, [index + 1])));
    try {
      await coordinator.start(value, jobsFor(value));
      await until(() => expect(runtime.tasks.size).toBe(limit));
      expect([...runtime.native.keys()]).toEqual(Array.from({ length: limit }, (_, index) => index));
      expect(new Set([...runtime.tasks.values()].map(task => task.worker.slot)).size).toBe(limit);
    } finally { await coordinator.stopAutomatic(); }
  });

  it.each([0, 11, 1.5, NaN])("rejects invalid global worker count %s instead of altering dispatch capacity", limit => {
    const coordinator = new VpnDownloadCoordinator(new Runtime());
    expect(() => coordinator.setWorkerLimit(limit)).toThrow(/worker|limit|count/i);
  });

  it.each([3, 10])("counts a closing worker at global limit %s until cleanup actually releases its slot", async limit => {
    const runtime = new Runtime();
    runtime.profiles = Array.from({ length: limit + 1 }, (_, index) => profile(String.fromCharCode(97 + index)));
    const coordinator = new VpnDownloadCoordinator(runtime);
    coordinator.setWorkerLimit(limit);
    const value = plan(runtime.profiles.map((item, index) => range(item.id, item.id, [index + 1])));
    const closing = deferred();
    const release = deferred();
    const disconnect = runtime.disconnectWorker.bind(runtime);
    runtime.disconnectWorker = async owner => {
      if (owner.rangeId === "a") { closing.resolve(undefined); await release.promise; }
      await disconnect(owner);
    };
    try {
      await coordinator.start(value, jobsFor(value));
      await until(() => expect(runtime.tasks.size).toBe(limit));
      runtime.succeed("a"); await closing.promise;
      expect(runtime.tasks.size).toBe(limit);
      coordinator.setWorkerLimit(limit - 1);
      release.resolve(undefined);
      await until(() => expect(runtime.native.size).toBe(limit - 1));
      expect(runtime.tasks.size).toBe(limit);
      coordinator.setWorkerLimit(limit);
      await until(() => expect(runtime.tasks.size).toBe(limit + 1));
      expect(runtime.task(runtime.profiles.at(-1)!.id)[1].worker.slot).toBe(0);
    } finally { release.resolve(undefined); await coordinator.stopAutomatic(); }
  });

  it("stops waiting for a busy profile when its owning sibling excludes the last healthy candidate after explicit range resume", async () => {
    const runtime = new Runtime(); runtime.profiles = [profile("a"), profile("b")];
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan([range("a", "a", [1]), range("b", "b", [2])]);
    try {
      await coordinator.start(value, jobsFor(value));
      await until(() => expect(runtime.tasks.size).toBe(2));
      await coordinator.handleTaskChallenge(runtime.task("a")[0], runtime.block("a"));
      await resumeOnAnotherProfile(coordinator, "a");
      await until(() => expect(current(coordinator, "a")).toMatchObject({ phase: "paused", pauseReason: null }));
      await coordinator.handleTaskChallenge(runtime.task("b")[0], runtime.block("b"));
      await resumeOnAnotherProfile(coordinator, "b");
      await until(() => expect(coordinator.getPlans()[0]!.ranges.map(item => item.pauseReason))
        .toEqual(["profiles-exhausted", "profiles-exhausted"]));
      expect(runtime.tasks.size).toBe(2);
      expect(runtime.native.size).toBe(0);
      expect(coordinator.getPlans()[0]!.ranges.map(item => item.checkpoint)).toEqual([0, 0]);
    } finally { await coordinator.cancelPlan(value.id); }
  });

  it("retries a failed teardown without releasing its slot or permanently retaining a rejected transition", async () => {
    const runtime = new Runtime(); const coordinator = new VpnDownloadCoordinator(runtime); const value = plan();
    await coordinator.start(value, jobsFor(value)); await until(() => expect(runtime.tasks.size).toBe(1));
    const close = runtime.disconnectWorker.bind(runtime); const failure = new Error("Worker close unavailable");
    runtime.disconnectWorker = async () => { throw failure; };
    await expect(coordinator.pauseRange(value.id, "a")).rejects.toBe(failure);
    expect(runtime.native.size).toBe(1);
    runtime.disconnectWorker = close;
    await coordinator.cancelPlan(value.id);
    expect(runtime.native.size).toBe(0); expect(coordinator.getPlans()).toEqual([]);
  });
  it.each(["Approval database failed", "Android IPC staging failed"])("does not exclude healthy profiles for a local connection-stage failure: %s", async message => {
    const runtime = new Runtime(); const coordinator = new VpnDownloadCoordinator(runtime); const value = plan();
    runtime.connect = async () => { throw new Error(message); };
    await coordinator.start(value, jobsFor(value));
    await until(() => expect(runtime.notices.some(notice => notice.error instanceof Error)).toBe(true));
    expect(runtime.events.filter(event => event.startsWith("connect:"))).toHaveLength(1);
    expect(runtime.issues).toEqual([]);
    expect(current(coordinator, "a")).toMatchObject({ pauseReason: "runtime-error", attemptedProfileIds: [] });
    await coordinator.cancelPlan(value.id);
  });
  it.each([false, true])("starts above the surviving native generation floor with restored plans=%s", async populated => {
    const runtime = new Runtime(); runtime.nativeGeneration = 70;
    const value = plan(); if (populated) runtime.seed(value);
    const coordinator = new VpnDownloadCoordinator(runtime); await coordinator.restore();
    if (populated) await coordinator.resumeRange(value.id, "a");
    else await coordinator.start(value, jobsFor(value));
    await until(() => expect(runtime.tasks.size).toBe(1));
    expect(runtime.task("a")[1].worker.generation).toBeGreaterThan(70);
    expect(runtime.issues).toEqual([]);
    await coordinator.cancelPlan(value.id);
  });
  it("allows cancellation retry after an issue write fails during pre-deletion settlement", async () => {
    const runtime = new Runtime(); const coordinator = new VpnDownloadCoordinator(runtime); const value = plan();
    await coordinator.start(value, jobsFor(value)); await until(() => expect(runtime.tasks.size).toBe(1));
    const record = runtime.recordProfileIssue.bind(runtime); const write = deferred(); const entered = deferred();
    runtime.recordProfileIssue = async issue => { entered.resolve(undefined); await write.promise; return record(issue); };
    const failure = new Error("Profile issue write failed");
    const challenge = coordinator.handleTaskChallenge(runtime.task("a")[0], runtime.block("a"));
    const rejectedChallenge = expect(challenge).rejects.toBe(failure); await entered.promise;
    const cancelling = coordinator.cancelPlan(value.id); const rejectedCancellation = expect(cancelling).rejects.toBe(failure);
    write.reject(failure); await Promise.all([rejectedChallenge, rejectedCancellation]);
    expect(runtime.native.size).toBe(1);
    runtime.recordProfileIssue = record;
    await coordinator.cancelPlan(value.id);
    expect(coordinator.getPlans()).toEqual([]);
    expect(runtime.native.size).toBe(0);
    expect(runtime.issues).toHaveLength(1);
  });

  it.each(["pause", "off"] as const)("does not let a pending reallow undo a newer %s whose durable write is delayed after explicit range resume", async action => {
    const runtime = new Runtime(); runtime.profiles = [profile("a")];
    const coordinator = new VpnDownloadCoordinator(runtime); const value = plan();
    await coordinator.start(value, jobsFor(value)); await until(() => expect(runtime.tasks.size).toBe(1));
    await coordinator.handleTaskChallenge(runtime.task("a")[0], runtime.block("a"));
    await resumeOnAnotherProfile(coordinator, "a");
    await until(() => expect(current(coordinator, "a").pauseReason).toBe("profiles-exhausted"));
    const reallow = runtime.reallowProfile.bind(runtime); const receipt = deferred(); const entered = deferred();
    runtime.reallowProfile = async (...args) => { entered.resolve(undefined); await receipt.promise; return reallow(...args); };
    const issue = runtime.issues[0]!; const allowing = coordinator.reallowProfile(issue.batchId, issue.ip, issue.revision); await entered.promise;
    runtime.writeBarrier = deferred();
    const pausing = action === "off" ? coordinator.stopAutomatic() : coordinator.pauseRange(value.id, "a");
    receipt.resolve(undefined); await new Promise(resolve => setTimeout(resolve, 10)); runtime.writeBarrier.resolve(undefined);
    await Promise.all([pausing, allowing]);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(current(coordinator, "a")).toMatchObject({ userPaused: action === "pause", pauseReason: action === "off" ? "automatic-off" : "user-paused" });
    expect(runtime.tasks.size).toBe(1);
    expect(runtime.issues[0]?.excluded).toBe(false);
    await coordinator.cancelPlan(value.id);
  });

  it("wakes a profile waiter when a new healthy profile is available without taking the foreground reservation", async () => {
    const runtime = new Runtime(); runtime.profiles = [profile("a"), profile("b")]; runtime.defaultProfiles = ["b"];
    const coordinator = new VpnDownloadCoordinator(runtime); const value = plan();
    try {
      await coordinator.start(value, jobsFor(value)); await until(() => expect(runtime.tasks.size).toBe(1));
      await coordinator.handleTaskChallenge(runtime.task("a")[0], runtime.block("a"));
      await resumeOnAnotherProfile(coordinator, "a");
      await until(() => expect(current(coordinator, "a")).toMatchObject({ phase: "paused", pauseReason: null }));
      expect(runtime.native.size).toBe(0);
      runtime.profiles.push(profile("c")); await coordinator.profilesChanged();
      await until(() => expect(runtime.task("a", 1)).toBeDefined());
      expect(current(coordinator, "a")).toMatchObject({ profileId: "c", checkpoint: 0 });
      expect(runtime.defaultProfiles).toEqual(["b"]);
      expect(runtime.native.size).toBe(1);
    } finally { await coordinator.cancelPlan(value.id); }
  });

  it("does not restart an excluded pool on refresh but can resume after a new O profile is saved after explicit range resume", async () => {
    const runtime = new Runtime(); runtime.profiles = [profile("a")];
    const coordinator = new VpnDownloadCoordinator(runtime); const value = plan();
    await coordinator.start(value, jobsFor(value)); await until(() => expect(runtime.tasks.size).toBe(1));
    await coordinator.handleTaskChallenge(runtime.task("a")[0], runtime.block("a"));
    await resumeOnAnotherProfile(coordinator, "a");
    await until(() => expect(current(coordinator, "a").pauseReason).toBe("profiles-exhausted"));
    await coordinator.profilesChanged(); expect(runtime.tasks.size).toBe(1);
    runtime.profiles.push(profile("b")); await coordinator.profilesChanged();
    await until(() => expect(runtime.task("a", 1)).toBeDefined());
    expect(current(coordinator, "a")).toMatchObject({ profileId: "b", checkpoint: 0 });
    expect(runtime.issues[0]?.excluded).toBe(true);
    await coordinator.cancelPlan(value.id);
  });

  it("waits when every healthy replacement is occupied and retries the same chapter only after actual release after explicit range resume", async () => {
    const runtime = new Runtime(); runtime.profiles = [profile("a"), profile("b")];
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan([range("a", "a", [1]), range("b", "b", [2])]);
    await coordinator.start(value, jobsFor(value)); await until(() => expect(runtime.tasks.size).toBe(2));
    await coordinator.handleTaskChallenge(runtime.task("a")[0], runtime.block("a"));
    await resumeOnAnotherProfile(coordinator, "a");
    await until(() => expect(current(coordinator, "a")).toMatchObject({ phase: "paused", pauseReason: null }));
    expect(runtime.tasks.size).toBe(2);
    const disconnect = runtime.disconnectWorker.bind(runtime); const release = deferred();
    runtime.disconnectWorker = async worker => { if (worker.rangeId === "b") await release.promise; await disconnect(worker); };
    runtime.succeed("b"); await until(() => expect(current(coordinator, "b").phase).toBe("completed"));
    expect(runtime.tasks.size).toBe(2); release.resolve(undefined);
    await until(() => expect(runtime.task("a", 1)?.[1].job.id).toBe(1));
    expect(current(coordinator, "a")).toMatchObject({ profileId: "b", checkpoint: 0 });
    expect(runtime.notices.some(notice => notice.reason === "profiles-exhausted")).toBe(false);
    await coordinator.cancelPlan(value.id);
  });

  it("shares exclusions between plans in the same batch and reloads them before restored allocation after explicit range resume", async () => {
    const runtime = new Runtime(); const coordinator = new VpnDownloadCoordinator(runtime);
    const first = plan([range("a", "a", [1])], "first");
    const second = { ...plan([range("b", "b", [2])], "second"), batchId: first.batchId };
    await coordinator.start(first, jobsFor(first)); await until(() => expect(runtime.tasks.size).toBe(1));
    await coordinator.handleTaskChallenge(runtime.task("a")[0], runtime.block("a"));
    await resumeOnAnotherProfile(coordinator, "a");
    await until(() => expect(current(coordinator, "a").profileId).toBe("b"));
    await coordinator.pauseRange(first.id, "a");
    await coordinator.start(second, jobsFor(second)); await until(() => expect(runtime.task("b")).toBeDefined());
    await coordinator.handleTaskChallenge(runtime.task("b")[0], runtime.block("b"));
    await resumeOnAnotherProfile(coordinator, "b");
    await until(() => expect(runtime.task("b", 1)).toBeDefined());
    expect(current(coordinator, "b").profileId).toBe("c");
    await coordinator.stopAutomatic();
    const restored = new VpnDownloadCoordinator(runtime); await restored.restore();
    runtime.profiles = [profile("a"), profile("b"), profile("d")];
    await restored.resumeRange(first.id, "a", { restartPass: true });
    await until(() => expect(current(restored, "a").profileId).toBe("d"));
    expect(runtime.issues.map(issue => issue.profileId)).toEqual(["a", "b"]);
    await restored.cancelPlan(first.id); await restored.cancelPlan(second.id);
  });

  it("keeps a failed lease reserved until its issue is durable during simultaneous recovery after explicit range resume", async () => {
    const runtime = new Runtime(); const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan([range("a", "a", [1]), range("b", "b", [2])]);
    const record = runtime.recordProfileIssue.bind(runtime); const write = deferred(); const entered = deferred();
    runtime.recordProfileIssue = async issue => { if (issue.profileId === "a") { entered.resolve(undefined); await write.promise; } return record(issue); };
    try {
      await coordinator.start(value, jobsFor(value)); await until(() => expect(runtime.tasks.size).toBe(2));
      const failing = coordinator.handleTaskChallenge(runtime.task("a")[0], runtime.block("a"));
      await entered.promise;
      expect(runtime.native.get(runtime.task("a")[1].worker.slot)?.profile.id).toBe("a");
      const failB = coordinator.handleTaskChallenge(runtime.task("b")[0], runtime.block("b"));
      write.resolve(undefined); await Promise.all([failing, failB]);
      await resumeOnAnotherProfile(coordinator, "a"); await resumeOnAnotherProfile(coordinator, "b");
      await until(() => expect(runtime.tasks.size).toBe(4));
      expect([current(coordinator, "a").profileId, current(coordinator, "b").profileId].sort()).toEqual(["c", "d"]);
    } finally { write.resolve(undefined); await coordinator.cancelPlan(value.id); }
  });

  it("rechecks batch exclusions after an awaited profile lookup instead of allocating a stale candidate after explicit range resume", async () => {
    const runtime = new Runtime(); const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan([range("a", "a", [1]), range("b", "b", [2])]);
    const lookup = deferred<readonly SavedVpnProfile[]>(); const entered = deferred();
    try {
      await coordinator.start(value, jobsFor(value)); await until(() => expect(runtime.tasks.size).toBe(2));
      const list = runtime.listProfiles.bind(runtime); let calls = 0;
      runtime.listProfiles = async () => { if (++calls === 1) { entered.resolve(undefined); return lookup.promise; } return list(); };
      await coordinator.handleTaskChallenge(runtime.task("a")[0], runtime.block("a"));
      await resumeOnAnotherProfile(coordinator, "a"); await entered.promise;
      await coordinator.handleTaskChallenge(runtime.task("b")[0], runtime.block("b"));
      await resumeOnAnotherProfile(coordinator, "b");
      await until(() => expect(runtime.task("b", 1)).toBeDefined());
      lookup.resolve([profile("b"), profile("a"), profile("c"), profile("d")]);
      await until(() => expect(runtime.task("a", 1)).toBeDefined());
      expect(current(coordinator, "a").profileId).toBe("d");
    } finally { lookup.resolve([]); await coordinator.cancelPlan(value.id); }
  });

  it("holds failed persistence closed and can retry that write before explicit cancellation releases the lease", async () => {
    const runtime = new Runtime(); const coordinator = new VpnDownloadCoordinator(runtime); const value = plan();
    await coordinator.start(value, jobsFor(value)); await until(() => expect(runtime.tasks.size).toBe(1));
    const record = runtime.recordProfileIssue.bind(runtime); const failure = new Error("Issue database unavailable");
    runtime.recordProfileIssue = async () => { throw failure; };
    await expect(coordinator.handleTaskChallenge(runtime.task("a")[0], runtime.block("a"))).rejects.toBe(failure);
    expect(runtime.native.size).toBe(1);
    expect(runtime.events.filter(event => event.startsWith("connect:"))).toHaveLength(1);
    runtime.recordProfileIssue = record;
    await coordinator.cancelPlan(value.id);
    expect(runtime.native.size).toBe(0);
    expect(runtime.issues).toEqual([expect.objectContaining({ profileId: "a", cause: "captcha", excluded: true })]);
  });

  it("does not release a lost tunnel's reservation when user pause overlaps a failed issue write", async () => {
    const runtime = new Runtime(); const coordinator = new VpnDownloadCoordinator(runtime); const value = plan();
    await coordinator.start(value, jobsFor(value)); await until(() => expect(runtime.tasks.size).toBe(1));
    const record = runtime.recordProfileIssue.bind(runtime); const save = deferred(); const entered = deferred();
    runtime.recordProfileIssue = async issue => { entered.resolve(undefined); await save.promise; return record(issue); };
    const [, task] = runtime.task("a"); task.result.reject(Object.assign(new Error("Tunnel lost"), { code: "plugin-vpn-unavailable" })); task.cleanup.resolve(undefined);
    await entered.promise;
    const pausing = coordinator.pauseRange(value.id, "a");
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(runtime.events.filter(event => event.startsWith("disconnect:"))).toEqual([]);
    const failed = new Error("Issue write failed");
    const paused = expect(pausing).rejects.toBe(failed); save.reject(failed); await paused;
    expect(runtime.native.size).toBe(1);
    runtime.recordProfileIssue = record;
    await coordinator.cancelPlan(value.id);
    expect(runtime.native.size).toBe(0); expect(runtime.issues).toHaveLength(1);
  });

  it("does not let a delayed reallow clear a newer failure or a deliberate user pause", async () => {
    const runtime = new Runtime(); const coordinator = new VpnDownloadCoordinator(runtime); const value = plan();
    value.policies.captcha = "pause";
    await coordinator.start(value, jobsFor(value)); await until(() => expect(runtime.tasks.size).toBe(1));
    await coordinator.handleTaskChallenge(runtime.task("a")[0], runtime.block("a"));
    const old = runtime.issues[0]!; const reallow = runtime.reallowProfile.bind(runtime);
    const receipt = deferred(); const applied = deferred();
    runtime.reallowProfile = async (...args) => { const result = await reallow(...args); applied.resolve(undefined); await receipt.promise; return result; };
    const allowing = coordinator.reallowProfile(old.batchId, old.ip, old.revision); await applied.promise;
    await coordinator.resumeRange(value.id, "a"); await until(() => expect(runtime.task("a", 1)).toBeDefined());
    await coordinator.handleTaskChallenge(runtime.task("a", 1)[0], runtime.block("a", 1));
    await coordinator.pauseRange(value.id, "a"); receipt.resolve(undefined); await allowing;
    await coordinator.resumeRange(value.id, "a", { restartPass: true });
    await until(() => expect(current(coordinator, "a").pauseReason).toBe("profiles-exhausted"));
    expect(runtime.tasks.size).toBe(2);
    expect(runtime.issues[0]).toMatchObject({ excluded: true, revision: 3 });
    await coordinator.cancelPlan(value.id);
  });

  it("does not let a renewed file for an excluded IP evade the batch decision after explicit range resume", async () => {
    const runtime = new Runtime(); const coordinator = new VpnDownloadCoordinator(runtime); const value = plan();
    await coordinator.start(value, jobsFor(value)); await until(() => expect(runtime.tasks.size).toBe(1));
    await coordinator.handleTaskChallenge(runtime.task("a")[0], runtime.block("a"));
    await resumeOnAnotherProfile(coordinator, "a");
    await until(() => expect(runtime.tasks.size).toBe(2));
    runtime.profiles = [{ ...profile("e"), ip: profile("a").ip }, profile("b"), profile("c")];
    await coordinator.handleTaskChallenge(runtime.task("a", 1)[0], runtime.block("a", 1));
    await resumeOnAnotherProfile(coordinator, "a");
    await until(() => expect(runtime.tasks.size).toBe(3));
    expect(current(coordinator, "a").profileId).toBe("c");
    await coordinator.cancelPlan(value.id);
  });

  it("retries a transient chapter only after explicit range resume starts a fresh attempt", async () => {
    const runtime = new Runtime(); const coordinator = new VpnDownloadCoordinator(runtime); const value = plan();
    runtime.chapterFailure = attempts => attempts === 1
      ? { failureClass: "transient", nextRetryAt: Date.now() + 20 } : { failureClass: "transient", nextRetryAt: null };
    try {
      await coordinator.start(value, jobsFor(value)); await until(() => expect(runtime.tasks.size).toBe(1));
      const [, first] = runtime.task("a"); first.result.reject(new Error("Request failed (HTTP 503)")); first.cleanup.resolve(undefined);
      await until(() => expect(current(coordinator, "a").pauseReason).toBe("chapter-failed"));
      expect(runtime.tasks.size).toBe(1);
      await coordinator.resumeRange("plan", "a");
      await until(() => expect(runtime.tasks.size).toBe(2));
      expect(runtime.task("a", 1)[1].job.id).toBe(9);
      expect(runtime.chapterFailures.map(item => item.chapterId)).toEqual([9]);
      expect(runtime.events.filter(event => event.startsWith("connect:"))).toHaveLength(2);
      expect(runtime.issues).toEqual([]);
      expect(current(coordinator, "a")).toMatchObject({ checkpoint: 0, pauseReason: null });
      runtime.succeed("a", 1);
      await until(() => expect(current(coordinator, "a").checkpoint).toBe(1));
      expect(runtime.events).toContain("settle:a:9");
    } finally { await coordinator.cancelPlan(value.id); }
  });

  it("holds each fresh failure until another explicit resume without blaming the server", async () => {
    const runtime = new Runtime(); const coordinator = new VpnDownloadCoordinator(runtime); const value = plan();
    runtime.chapterFailure = attempts => ({ failureClass: "transient", nextRetryAt: attempts <= 2 ? Date.now() + 5 : null });
    await coordinator.start(value, jobsFor(value));
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await until(() => expect(runtime.tasks.size).toBe(attempt + 1));
      const [, item] = runtime.task("a", attempt); item.result.reject(new Error("Failed to fetch")); item.cleanup.resolve(undefined);
      await until(() => expect(current(coordinator, "a").pauseReason).toBe("chapter-failed"));
      if (attempt < 2) await coordinator.resumeRange("plan", "a");
    }
    await until(() => expect(current(coordinator, "a").pauseReason).toBe("chapter-failed"));
    expect(runtime.tasks.size).toBe(3);
    expect(runtime.chapterFailures).toHaveLength(3);
    expect(runtime.issues).toEqual([]);
    expect(current(coordinator, "a")).toMatchObject({ phase: "paused", checkpoint: 0, attemptedProfileIds: [] });
    await coordinator.cancelPlan(value.id);
  });

  it("preserves a chapter failure when the user also pauses the range", async () => {
    const runtime = new Runtime(); const coordinator = new VpnDownloadCoordinator(runtime); const value = plan();
    runtime.chapterFailure = () => ({ failureClass: "transient", nextRetryAt: Date.now() + 60_000 });
    try {
      await coordinator.start(value, jobsFor(value)); await until(() => expect(runtime.tasks.size).toBe(1));
      const [, first] = runtime.task("a"); first.result.reject(new Error("Failed to fetch")); first.cleanup.resolve(undefined);
      await until(() => expect(runtime.chapterFailures).toHaveLength(1));
      await coordinator.pauseRange("plan", "a");
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(runtime.tasks.size).toBe(1);
      expect(current(coordinator, "a")).toMatchObject({ phase: "paused", userPaused: true, pauseReason: "chapter-failed", checkpoint: 0 });
    } finally { await coordinator.cancelPlan(value.id); }
  });

  it("clears an earlier automatic deadline when a failed range is explicitly resumed", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const runtime = new Runtime(); const coordinator = new VpnDownloadCoordinator(runtime); const value = plan();
    runtime.chapterFailure = () => ({ failureClass: "transient", nextRetryAt: 61_000 });
    try {
      await coordinator.start(value, jobsFor(value));
      await vi.advanceTimersByTimeAsync(0);
      const [, first] = runtime.task("a"); first.result.reject(new Error("Failed to fetch")); first.cleanup.resolve(undefined);
      await vi.advanceTimersByTimeAsync(0);
      expect(runtime.chapterFailures).toHaveLength(1);
      await coordinator.pauseRange("plan", "a");
      await vi.advanceTimersByTimeAsync(10_000);
      await coordinator.resumeRange("plan", "a");
      await vi.advanceTimersByTimeAsync(0);
      expect(runtime.tasks.size).toBe(2);
      expect(runtime.task("a", 1)[1].job.id).toBe(9);
    } finally { await coordinator.cancelPlan(value.id); vi.useRealTimers(); }
  });

  it("holds an earlier saved retry deadline until the failed range is explicitly resumed", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const runtime = new Runtime(); const value = plan();
    value.ranges[0]!.phase = "running";
    runtime.seed(value);
    runtime.storedChapterFailures.set(9, { failureClass: "transient", nextRetryAt: 61_000 });
    const coordinator = new VpnDownloadCoordinator(runtime);
    try {
      await coordinator.restore();
      await coordinator.resumeRange("plan", "a");
      await vi.advanceTimersByTimeAsync(59_999);
      expect(runtime.tasks.size).toBe(0);
      expect(runtime.native.size).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(current(coordinator, "a").pauseReason).toBe("chapter-failed");
      await coordinator.resumeRange("plan", "a");
      await vi.advanceTimersByTimeAsync(0);
      expect(runtime.task("a")[1].job.id).toBe(9);
    } finally { await coordinator.cancelPlan(value.id); vi.useRealTimers(); }
  });

  it.each(["running", "paused"] as const)("keeps an exhausted chapter held after restoring phase %s until an explicit retry clears its failure", async phase => {
    const runtime = new Runtime(); const value = plan();
    Object.assign(value.ranges[0]!, { phase, pauseReason: phase === "paused" ? "chapter-failed" : null });
    runtime.seed(value);
    runtime.storedChapterFailures.set(9, { failureClass: "transient", nextRetryAt: null });
    const coordinator = new VpnDownloadCoordinator(runtime);
    try {
      await coordinator.restore();
      if (phase === "paused") expect(current(coordinator, "a").pauseReason).toBe("chapter-failed");
      if (phase === "running") {
        await coordinator.resumeRange("plan", "a");
        await until(() => expect(current(coordinator, "a").pauseReason).toBe("chapter-failed"));
      }
      expect(runtime.tasks.size).toBe(0);
      expect(runtime.native.size).toBe(0);
      expect(runtime.chapterFailures).toEqual([]);
      await coordinator.resumeRange("plan", "a");
      await until(() => expect(runtime.task("a")[1].job.id).toBe(9));
    } finally { await coordinator.cancelPlan(value.id); }
  });

  it("holds a lost tunnel until manual resume and does not blame a parser or cancellation", async () => {
    const runtime = new Runtime(); const coordinator = new VpnDownloadCoordinator(runtime); const value = plan();
    await coordinator.start(value, jobsFor(value)); await until(() => expect(runtime.tasks.size).toBe(1));
    const [, first] = runtime.task("a"); first.result.reject(Object.assign(new Error("VPN lost"), { code: "plugin-vpn-unavailable" })); first.cleanup.resolve(undefined);
    await until(() => expect(current(coordinator, "a").pauseReason).toBe("chapter-failed"));
    expect(runtime.tasks.size).toBe(1);
    await coordinator.resumeRange("plan", "a");
    await until(() => expect(runtime.tasks.size).toBe(2));
    expect(runtime.task("a", 1)[1].job.id).toBe(9);
    expect(runtime.issues).toEqual([expect.objectContaining({ profileId: "a", cause: "tunnel-lost", excluded: true })]);
    const [, retry] = runtime.task("a", 1); retry.result.reject(new Error("Plugin parse failed")); retry.cleanup.resolve(undefined);
    await until(() => expect(current(coordinator, "a").pauseReason).toBe("chapter-failed"));
    expect(runtime.issues).toHaveLength(1);
    await coordinator.cancelPlan(value.id);
  });

  it("excludes failed profiles across workers in one batch without banning them in another batch after explicit range resume", async () => {
    const runtime = new Runtime(); const coordinator = new VpnDownloadCoordinator(runtime);
    const shared = Object.assign(plan([range("a", "a", [1]), range("b", "b", [2])]), { batchId: "shared-batch" });
    const other = Object.assign(plan([range("e", "a", [3])], "other"), { batchId: "other-batch" });
    try {
      await coordinator.start(shared, jobsFor(shared));
      await until(() => expect(runtime.tasks.size).toBe(2));
      await coordinator.handleTaskChallenge(runtime.task("a")[0], runtime.block("a"));
      await resumeOnAnotherProfile(coordinator, "a");
      await until(() => expect(runtime.task("a", 1)?.[1].job.id).toBe(1));
      expect(current(coordinator, "a").profileId).toBe("c");
      await coordinator.handleTaskChallenge(runtime.task("b")[0], runtime.block("b", 0, "cloudflare"));
      await resumeOnAnotherProfile(coordinator, "b");
      await until(() => expect(runtime.task("b", 1)?.[1].job.id).toBe(2));
      expect(current(coordinator, "b").profileId).toBe("d");
      expect(runtime.issues).toEqual([
        expect.objectContaining({ batchId: "shared-batch", profileId: "a", ip: profile("a").ip, cause: "captcha", rangeId: "a", excluded: true }),
        expect.objectContaining({ batchId: "shared-batch", profileId: "b", ip: profile("b").ip, cause: "cloudflare", rangeId: "b", excluded: true }),
      ]);
      expect(current(coordinator, "a").checkpoint).toBe(0);
      expect(current(coordinator, "b").checkpoint).toBe(0);
      runtime.succeed("a", 1);
      await until(() => expect(current(coordinator, "a").phase).toBe("completed"));
      runtime.profiles = [profile("a")];
      await coordinator.start(other, jobsFor(other));
      await until(() => expect(runtime.task("e")?.[1].job.id).toBe(3));
      expect(current(coordinator, "e").profileId).toBe("a");
    } finally { await coordinator.cancelPlan(other.id); await coordinator.cancelPlan(shared.id); }
  });

  it("dispatches frozen selected order with one unsettled chapter per range and stable published snapshots", async () => {
    const runtime = new Runtime();
    const coordinator = new VpnDownloadCoordinator(runtime);
    let publications = 0;
    coordinator.subscribe(() => { publications++; });
    const value = plan();
    await coordinator.start(value, jobsFor(value).reverse());
    value.ranges[0]!.selectedChapterIds.reverse();
    await until(() => expect(runtime.events.filter(event => event.startsWith("enqueue:"))).toEqual(["enqueue:a:9"]));
    const snapshot = coordinator.getPlans();
    expect(coordinator.getPlans()).toBe(snapshot);
    expect(current(coordinator, "a").checkpoint).toBe(0);
    runtime.succeed("a");
    await until(() => expect(runtime.events.filter(event => event.startsWith("enqueue:"))).toEqual(["enqueue:a:9", "enqueue:a:2"]));
    expect(coordinator.getPlans()).not.toBe(snapshot);
    expect(snapshot[0]!.ranges[0]!.checkpoint).toBe(0);
    runtime.succeed("a", 1);
    await until(() => expect(runtime.task("a", 2)[1].job.id).toBe(7));
    runtime.succeed("a", 2);
    await until(() => expect(current(coordinator, "a").phase).toBe("completed"));
    await coordinator.resumeRange("plan", "a");
    expect(runtime.tasks.size).toBe(3);
    expect(publications).toBeGreaterThan(0);
  });

  it("shares two slots globally while allowing two ranges from the same source", async () => {
    const runtime = new Runtime(); const coordinator = new VpnDownloadCoordinator(runtime);
    const first = plan([range("a", "a", [1]), range("b", "b", [2])]);
    const second = plan([range("c", "c", [3])], "second");
    try {
      await coordinator.start(first, jobsFor(first));
      await until(() => expect(runtime.tasks.size).toBe(2));
      await coordinator.start(second, jobsFor(second));
      expect(runtime.native.size).toBe(2);
      expect(runtime.task("a")[1].worker.slot).not.toBe(runtime.task("b")[1].worker.slot);
      runtime.succeed("a");
      await until(() => expect(runtime.task("c")?.[1].job.id).toBe(3));
      expect(runtime.native.size).toBe(2);
      expect(runtime.task("c")[1].worker.generation).toBeGreaterThan(runtime.task("a")[1].worker.generation);
    } finally { await coordinator.stopAutomatic(); }
  });

  it("rechecks the global limit after persisting a worker identity before opening its tunnel", async () => {
    const runtime = new Runtime(); const coordinator = new VpnDownloadCoordinator(runtime);
    const first = plan([range("a", "a", [1])]); const second = plan([range("b", "b", [2])], "second");
    await coordinator.start(first, jobsFor(first));
    await until(() => expect(runtime.tasks.size).toBe(1));
    const publication = deferred<unknown>();
    runtime.writeBarrier = publication;
    await coordinator.start(second, jobsFor(second));
    await until(() => expect(runtime.writesActive).toBe(1));
    coordinator.setWorkerLimit(1);
    runtime.writeBarrier = null;
    publication.resolve(undefined);
    try {
      await until(() => {
        expect(coordinator.getPlans().find(plan => plan.id === "second")!.ranges[0]).toMatchObject({ phase: "paused", userPaused: false });
        expect(coordinator.getPlans().find(plan => plan.id === "second")!.ranges[0]!.generation).toBeGreaterThan(0);
        expect(runtime.writesActive).toBe(0);
      });
      expect(runtime.events.filter(event => event.startsWith("connect:"))).toEqual(["connect:a:a:1"]);
      expect(runtime.tasks.size).toBe(1);
      coordinator.setWorkerLimit(2);
      await until(() => expect(runtime.tasks.size).toBe(2));
      expect(runtime.task("b")[1].job.id).toBe(2);
    } finally {
      runtime.writeBarrier = null; publication.resolve(undefined);
      await coordinator.cancelPlan(first.id); await coordinator.cancelPlan(second.id);
    }
  });

  it("preserves an open manual verification session when the global limit is reduced", async () => {
    const runtime = new Runtime(); const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan([range("a", "a", [1]), range("b", "b", [2])]); value.policies.captcha = "pause";
    try {
      await coordinator.start(value, jobsFor(value));
      await until(() => expect(runtime.tasks.size).toBe(2));
      const [taskId, task] = runtime.task("b");
      await coordinator.handleTaskChallenge(taskId, runtime.block("b"));
      await coordinator.openVerification(value.id, "b");
      const previousEvents = [...runtime.events];
      coordinator.setWorkerLimit(1);
      await until(() => expect(runtime.events).toContain("show:b:https://source.test/challenge"));
      expect(runtime.events).toEqual(previousEvents);
      expect(runtime.native.get(task.worker.slot)?.worker).toEqual(task.worker);
      expect(current(coordinator, "b")).toMatchObject({ pauseReason: "manual-verification", challenge: { kind: "captcha" } });
      await expect(coordinator.resumeRange(value.id, "b")).rejects.toThrow(/manual/i);
    } finally { await coordinator.cancelPlan(value.id); }
  });

  it("restores interrupted attempts paused without connecting or forgetting the episode", async () => {
    const runtime = new Runtime();
    const value = plan([range("a", "c", [1, 2])]);
    Object.assign(value.ranges[0]!, {
      generation: 12, checkpoint: 1, phase: "connecting", attemptProfileId: "c", attemptedProfileIds: ["a", "b"],
      challenge: { kind: "captcha", url: "https://source.test/challenge" },
    });
    runtime.seed(value);
    const coordinator = new VpnDownloadCoordinator(runtime);
    await coordinator.restore();
    expect(current(coordinator, "a")).toMatchObject({
      phase: "paused", pauseReason: "interrupted", checkpoint: 1, attemptProfileId: "c", attemptedProfileIds: ["a", "b"],
    });
    await coordinator.networkChanged(true);
    expect(runtime.native.size).toBe(0);
    expect(runtime.tasks.size).toBe(0);
    await coordinator.resumeRange("plan", "a");
    await until(() => expect(runtime.task("a")[1].job.id).toBe(2));
    expect(current(coordinator, "a").generation).toBeGreaterThan(12);
    expect(current(coordinator, "a").attemptedProfileIds).toEqual(["a", "b", "c"]);
  });

  it.each(["challenge-forbidden", "site-forbidden"] as const)("keeps the %s hold through restore and work Resume until an explicit range action", async pauseReason => {
    const runtime = new Runtime();
    const value = plan([range("a", "a", [1, 2])]);
    Object.assign(value.ranges[0]!, {
      generation: 12, pauseReason,
      challenge: pauseReason === "challenge-forbidden" ? { kind: "forbidden", url: "https://source.test/chapter/1" } : null,
    });
    runtime.seed(value);
    const coordinator = new VpnDownloadCoordinator(runtime);
    await coordinator.restore();
    try {
      expect(current(coordinator, "a")).toMatchObject({ phase: "paused", pauseReason, checkpoint: 0 });
      await coordinator.networkChanged(true);
      await coordinator.profilesChanged();
      await coordinator.resumeWork("source", 10, () => true);
      expect(runtime.tasks.size).toBe(0);
      await coordinator.resumeRange("plan", "a");
      await until(() => expect(runtime.tasks.size).toBe(1));
      expect(runtime.task("a")[1].job.id).toBe(1);
      expect(runtime.verifications).toHaveLength(pauseReason === "challenge-forbidden" ? 1 : 0);
    } finally { await coordinator.cancelPlan("plan"); }
  });

  it.each(["run", "work", "range"] as const)("keeps a plain HTTP 403 hold through %s Pause instead of treating it as an ordinary stopped range", async action => {
    const runtime = new Runtime();
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan();
    await coordinator.start(value, jobsFor(value));
    await until(() => expect(runtime.tasks.size).toBe(1));
    const [, task] = runtime.task("a");
    task.result.reject(new Error("HTTP 403 Forbidden on https://source.test/chapter/9"));
    task.cleanup.resolve(undefined);
    await until(() => expect(current(coordinator, "a").pauseReason).toBe("site-forbidden"));
    try {
      if (action === "run") await coordinator.stopAutomatic();
      else if (action === "work") await coordinator.pauseWork("source", 10);
      else await coordinator.pauseRange("plan", "a");
      expect(current(coordinator, "a")).toMatchObject({ phase: "paused", pauseReason: "site-forbidden", checkpoint: 0 });
      await coordinator.resumeWork("source", 10, () => true);
      expect(runtime.tasks.size).toBe(1);
    } finally { await coordinator.cancelPlan("plan"); }
  });

  it.each([false, true])("does not fence a forbidden-only work and preserves a held range beside a healthy sibling=%s", async mixed => {
    const runtime = new Runtime();
    const value = plan([range("a", "a", [1]), ...(mixed ? [range("b", "b", [2])] : [])]);
    Object.assign(value.ranges[0]!, { pauseReason: "site-forbidden", generation: 12 });
    runtime.seed(value);
    const coordinator = new VpnDownloadCoordinator(runtime);
    await coordinator.restore();
    if (mixed) {
      await coordinator.resumeRange("plan", "b");
      await until(() => expect(runtime.tasks.size).toBe(1));
    }
    try {
      await coordinator.pauseWork("source", 10);
      expect(current(coordinator, "a")).toMatchObject({ phase: "paused", pauseReason: "site-forbidden", userPaused: false });
      if (mixed) {
        expect(current(coordinator, "b")).toMatchObject({ pauseReason: "work-paused", userPaused: true });
        await coordinator.resumeWork("source", 10, () => true);
        await until(() => expect(runtime.tasks.size).toBe(2));
      }
      await coordinator.resumeRange("plan", "a");
      await until(() => expect(runtime.tasks.size).toBe(mixed ? 3 : 1));
      expect(runtime.task("a")[1].job.id).toBe(1);
    } finally { await coordinator.cancelPlan("plan"); }
  });

  it("keeps user pauses and run holds through restore and interrupts only the ranges a restart stopped", async () => {
    const runtime = new Runtime();
    const value = plan([range("a", "a", [1]), range("b", "b", [2]), range("c", "c", [3]), range("d", "d", [4])]);
    Object.assign(value.ranges[0]!, { phase: "running" });
    Object.assign(value.ranges[1]!, { pauseReason: "user-paused", userPaused: true });
    Object.assign(value.ranges[2]!, { pauseReason: "automatic-off" });
    Object.assign(value.ranges[3]!, { pauseReason: "profile-in-use" });
    runtime.seed(value);
    const coordinator = new VpnDownloadCoordinator(runtime);
    await coordinator.restore();
    expect(coordinator.getPlans()[0]!.ranges.map(item => [item.phase, item.pauseReason])).toEqual([
      ["paused", "interrupted"], ["paused", "user-paused"], ["paused", "automatic-off"], ["paused", "interrupted"],
    ]);
  });

  it("owns internal cancellation before rejection and waits for A's source cleanup while B progresses", async () => {
    const runtime = new Runtime(); const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan([range("a", "a", [1, 2]), range("b", "b", [3, 4])]);
    try {
      await coordinator.start(value, jobsFor(value));
      await until(() => expect(runtime.tasks.size).toBe(2));
      runtime.holdCleanup = true;
      const [taskId, task] = runtime.task("a");
      const recovery = coordinator.handleTaskChallenge(taskId, runtime.block("a"));
      expect(task.cancelled).toBe(true);
      runtime.succeed("b");
      await until(() => expect(runtime.task("b", 1)?.[1].job.id).toBe(4));
      expect(runtime.events.filter(event => event.startsWith("connect:a:"))).toHaveLength(1);
      expect(runtime.native.get(task.worker.slot)?.profile.id).toBe("a");
      task.cleanup.resolve(undefined);
      expect(await recovery).toBe(true);
      await resumeOnAnotherProfile(coordinator, "a");
      await until(() => expect(runtime.task("a", 1)?.[1].job.id).toBe(1));
      const [, retry] = runtime.task("a", 1);
      expect(runtime.native.get(retry.worker.slot)?.profile.id).toBe("c");
      expect(runtime.verifications).toContain(runtime.task("a", 1)[0]);
      expect(current(coordinator, "a")).toMatchObject({ checkpoint: 0, attemptedProfileIds: ["a", "c"], userPaused: false });
      expect(runtime.events.indexOf(`cleanup:1:${task.worker.generation}`)).toBeLessThan(runtime.events.indexOf(`disconnect:a:${task.worker.generation}`));
      runtime.holdCleanup = false;
      runtime.succeed("a", 1);
      await until(() => expect(runtime.task("a", 2)?.[1].job.id).toBe(2));
      expect(current(coordinator, "a")).toMatchObject({ checkpoint: 1, attemptedProfileIds: [], challenge: null });
    } finally { runtime.holdCleanup = false; for (const task of runtime.tasks.values()) task.cleanup.resolve(undefined); await coordinator.stopAutomatic(); }
  });

  it("does not bypass batch exclusion through restartPass and resumes only after explicit profile reallow after explicit range resume", async () => {
    const runtime = new Runtime();
    runtime.profiles = [profile("a"), profile("b")];
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan();
    await coordinator.start(value, jobsFor(value));
    await until(() => expect(runtime.tasks.size).toBe(1));
    await coordinator.handleTaskChallenge(runtime.task("a")[0], runtime.block("a"));
    await resumeOnAnotherProfile(coordinator, "a");
    await until(() => expect(runtime.tasks.size).toBe(2));
    await coordinator.handleTaskChallenge(runtime.task("a", 1)[0], runtime.block("a", 1, "cloudflare", 8));
    await resumeOnAnotherProfile(coordinator, "a");
    await until(() => expect(current(coordinator, "a").pauseReason).toBe("profiles-exhausted"));
    expect(current(coordinator, "a").attemptedProfileIds).toEqual(["a", "b"]);
    expect(runtime.native.size).toBe(0);
    expect(runtime.notices).toContainEqual({ planId: "plan", rangeId: "a", reason: "profiles-exhausted" });
    await coordinator.resumeRange("plan", "a");
    await until(() => expect(current(coordinator, "a").pauseReason).toBe("profiles-exhausted"));
    expect(runtime.tasks.size).toBe(2);
    await coordinator.resumeRange("plan", "a", { restartPass: true });
    await until(() => expect(current(coordinator, "a").pauseReason).toBe("profiles-exhausted"));
    expect(runtime.tasks.size).toBe(2);
    const issue = runtime.issues.find(issue => issue.profileId === "a")!;
    await coordinator.reallowProfile(issue.batchId, issue.ip, issue.revision);
    await until(() => expect(runtime.tasks.size).toBe(3));
    expect(current(coordinator, "a").profileId).toBe("a");
    expect(current(coordinator, "a").challenge?.kind).toBe("cloudflare");
  });

  it("holds the first failed connection and persists its attempted profile", async () => {
    const runtime = new Runtime();
    runtime.connect = async (_worker, candidate) => {
      if (candidate.id === "a" || candidate.id === "b") throw Object.assign(new Error("Proxy refused"), { code: "plugin-vpn-unavailable" });
      return "connected";
    };
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan();
    await coordinator.start(value, jobsFor(value));
    await until(() => expect(current(coordinator, "a").pauseReason).toBe("runtime-error"));
    expect(runtime.tasks.size).toBe(0);
    expect(runtime.events.filter(event => event.startsWith("connect:")).map(event => event.split(":")[2])).toEqual(["a"]);
    expect(current(coordinator, "a")).toMatchObject({ profileId: "a", attemptedProfileIds: ["a"] });
    expect(runtime.profiles.map(item => item.id)).toEqual(["a", "b", "c", "d"]);
  });

  it("stops for authentication input instead of trying another approved profile", async () => {
    const runtime = new Runtime();
    runtime.connect = async () => "authentication-required";
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan();
    await coordinator.start(value, jobsFor(value));
    await until(() => expect(current(coordinator, "a").pauseReason).toBe("authentication-required"));
    expect(runtime.tasks.size).toBe(0);
    expect(runtime.events.filter(event => event.startsWith("connect:"))).toHaveLength(1);
    expect(runtime.native.size).toBe(0);
  });

  it("holds both challenge kinds and retains the episode until explicit range resume", async () => {
    const runtime = new Runtime();
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan();
    value.policies.captcha = "pause";
    await coordinator.start(value, jobsFor(value));
    await until(() => expect(runtime.tasks.size).toBe(1));
    const originalWorker = runtime.task("a")[1].worker;
    await coordinator.handleTaskChallenge(runtime.task("a")[0], runtime.block("a"));
    expect(current(coordinator, "a")).toMatchObject({ phase: "paused", pauseReason: "challenge-captcha", attemptedProfileIds: ["a"] });
    expect(runtime.native.get(originalWorker.slot)?.worker).toEqual(originalWorker);
    await coordinator.resumeRange("plan", "a");
    await until(() => expect(runtime.tasks.size).toBe(2));
    expect(runtime.task("a", 1)[1].worker).toEqual(originalWorker);
    await coordinator.handleTaskChallenge(runtime.task("a", 1)[0], runtime.block("a", 1, "cloudflare", 22));
    await resumeOnAnotherProfile(coordinator, "a");
    await until(() => expect(runtime.tasks.size).toBe(3));
    expect(current(coordinator, "a")).toMatchObject({ profileId: "b", checkpoint: 0, attemptedProfileIds: ["a", "b"] });
    expect(runtime.task("a", 2)[1].job.id).toBe(9);
  });

  it("keeps attempts through a BODY canary and a later source-owned asset challenge until full chapter settlement after explicit range resume", async () => {
    const runtime = new Runtime();
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan();
    await coordinator.start(value, jobsFor(value));
    await until(() => expect(runtime.tasks.size).toBe(1));
    await coordinator.handleTaskChallenge(runtime.task("a")[0], runtime.block("a"));
    await resumeOnAnotherProfile(coordinator, "a");
    await until(() => expect(runtime.tasks.size).toBe(2));
    expect(runtime.verifications).toContain(runtime.task("a", 1)[0]);
    expect(current(coordinator, "a")).toMatchObject({ checkpoint: 0, attemptedProfileIds: ["a", "b"] });
    const assetBlock = runtime.block("a", 1, "cloudflare", 100);
    assetBlock.challenge.url = "https://source.test/asset-protection";
    await coordinator.handleTaskChallenge(runtime.task("a", 1)[0], assetBlock);
    await resumeOnAnotherProfile(coordinator, "a");
    await until(() => expect(runtime.tasks.size).toBe(3));
    expect(current(coordinator, "a")).toMatchObject({ checkpoint: 0, attemptedProfileIds: ["a", "b", "c"] });
    runtime.succeed("a", 2);
    await until(() => expect(current(coordinator, "a").checkpoint).toBe(1));
    expect(current(coordinator, "a")).toMatchObject({ attemptedProfileIds: [], attemptProfileId: null, challenge: null });
  });

  it.each([
    "HTTP 503", "Request timed out", "Storage write failed",
    "scraper: TLS certificate error 3 at https://source.test",
    "scraper: navigation failed (-11): net::ERR_CERT_AUTHORITY_INVALID at https://source.test",
  ])("does not rotate for an unstructured task failure: %s", async message => {
    const runtime = new Runtime();
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan();
    await coordinator.start(value, jobsFor(value));
    await until(() => expect(runtime.tasks.size).toBe(1));
    const [, item] = runtime.task("a");
    item.result.reject(new Error(message));
    item.cleanup.resolve(undefined);
    await until(() => expect(current(coordinator, "a").pauseReason).toBe("chapter-failed"));
    expect(current(coordinator, "a").checkpoint).toBe(0);
    expect(runtime.events.filter(event => event.startsWith("connect:"))).toHaveLength(1);
    expect(runtime.notices.at(-1)?.error).toBeInstanceOf(Error);
  });

  it.each(["task", "source", "range", "generation", "scope", "origin"])("ignores a challenge with mismatched %s ownership", async field => {
    const runtime = new Runtime();
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan();
    await coordinator.start(value, jobsFor(value));
    await until(() => expect(runtime.tasks.size).toBe(1));
    let [taskId] = runtime.task("a");
    const block = runtime.block("a");
    if (field === "task") taskId = "metadata-task";
    if (field === "source") block.sourceId = "another-source";
    if (field === "range") block.rangeId = "another-range";
    if (field === "generation") block.workerGeneration!++;
    if (field === "scope") block.scopeKey = sourceAccessScopeKey(block.challenge.url, "source", "b");
    if (field === "origin") block.originTaskId = "metadata-task";
    expect(await coordinator.handleTaskChallenge(taskId, block)).toBe(false);
    expect(current(coordinator, "a")).toMatchObject({ phase: "running", challenge: null, attemptedProfileIds: [] });
    expect(runtime.task("a")[1].cancelled).toBe(false);
  });

  it("holds an interrupted connection after the network returns until explicit range resume", async () => {
    const runtime = new Runtime();
    const connection = deferred<"connected" | "authentication-required">();
    let calls = 0;
    runtime.connect = async () => ++calls === 1 ? connection.promise : "connected";
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan();
    await coordinator.start(value, jobsFor(value));
    await until(() => expect(runtime.events.some(event => event.startsWith("connect:"))).toBe(true));
    runtime.online = false;
    await coordinator.networkChanged(false);
    expect(current(coordinator, "a")).toMatchObject({ pauseReason: "download-failed", attemptedProfileIds: [], attemptProfileId: "a" });
    runtime.online = true;
    await coordinator.networkChanged(true);
    expect(runtime.tasks.size).toBe(0);
    await coordinator.resumeRange("plan", "a");
    await until(() => expect(runtime.tasks.size).toBe(1));
    const replacement = runtime.task("a")[1].worker;
    connection.resolve("connected");
    await until(() => expect(runtime.events.filter(event => event.startsWith("disconnect:a:"))).toHaveLength(2));
    expect(runtime.native.get(replacement.slot)?.worker).toEqual(replacement);
    expect(runtime.events.filter(event => event.startsWith("connect:")).map(event => event.split(":")[2])).toEqual(["a", "a"]);
    expect(current(coordinator, "a").attemptedProfileIds).toEqual([]);
  });

  it.each(["pause", "off"])("%s during connecting aborts intent and late completion cannot close a reused slot", async action => {
    const runtime = new Runtime();
    const connection = deferred<"connected" | "authentication-required">();
    let signal: AbortSignal | undefined;
    runtime.connect = async (worker, _profile, currentSignal) => {
      if (worker.rangeId === "a") { signal = currentSignal; return connection.promise; }
      return "connected";
    };
    const coordinator = new VpnDownloadCoordinator(runtime);
    const first = plan();
    await coordinator.start(first, jobsFor(first));
    await until(() => expect(signal).toBeDefined());
    if (action === "pause") await coordinator.pauseRange("plan", "a");
    else await coordinator.stopAutomatic();
    expect(signal!.aborted).toBe(true);
    runtime.online = false;
    await coordinator.networkChanged(false);
    runtime.online = true;
    await coordinator.networkChanged(true);
    const second = plan([range("b", "b", [20])], "second");
    await coordinator.start(second, jobsFor(second));
    await until(() => expect(runtime.tasks.size).toBe(1));
    const replacement = runtime.task("b")[1].worker;
    connection.resolve("connected");
    await until(() => expect(runtime.events.filter(event => event.startsWith("disconnect:a:"))).toHaveLength(2));
    expect(runtime.native.get(replacement.slot)?.worker).toEqual(replacement);
    expect(current(coordinator, "a")).toMatchObject({ phase: "paused", userPaused: action === "pause" });
    expect(runtime.tasks.size).toBe(1);
  });

  it("never assigns a default or sibling reserved profile during recovery after explicit range resume", async () => {
    const runtime = new Runtime(); runtime.defaultProfiles = ["c"];
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan([range("a", "a", [1]), range("b", "b", [2])]);
    try {
      await coordinator.start(value, jobsFor(value));
      await until(() => expect(runtime.tasks.size).toBe(2));
      await coordinator.handleTaskChallenge(runtime.task("a")[0], runtime.block("a"));
      await resumeOnAnotherProfile(coordinator, "a");
      await until(() => expect(runtime.tasks.size).toBe(3));
      expect(current(coordinator, "a").profileId).toBe("d");
      expect(runtime.native.get(runtime.task("b")[1].worker.slot)?.profile.id).toBe("b");
      expect(runtime.defaultProfiles).toEqual(["c"]);
    } finally { await coordinator.cancelPlan(value.id); }
  });

  it("serializes exclusive profile allocation across plans then wakes the waiting owner", async () => {
    const runtime = new Runtime(); runtime.profiles = [profile("a")];
    const coordinator = new VpnDownloadCoordinator(runtime);
    const first = plan([range("a", "a", [1])]);
    const second = plan([range("b", "a", [2])], "second");
    await Promise.all([coordinator.start(first, jobsFor(first)), coordinator.start(second, jobsFor(second))]);
    await until(() => expect(runtime.tasks.size).toBe(1));
    expect(runtime.events.filter(event => event.startsWith("connect:"))).toHaveLength(1);
    runtime.succeed("a");
    await until(() => expect(runtime.tasks.size).toBe(2));
    expect(runtime.task("b")[1].job.id).toBe(2);
    expect(runtime.native.size).toBe(1);
  });

  it("uses an idle eligible profile when another plan's worker or the foreground VPN holds the assigned one", async () => {
    const runtime = new Runtime(); runtime.defaultProfiles = ["d"];
    const coordinator = new VpnDownloadCoordinator(runtime); coordinator.setWorkerLimit(3);
    const first = plan([range("a", "a", [1])]);
    const second = plan([range("b", "a", [2]), range("c", "d", [3])], "second");
    try {
      await coordinator.start(first, jobsFor(first)); await until(() => expect(runtime.tasks.size).toBe(1));
      await coordinator.start(second, jobsFor(second)); await until(() => expect(runtime.tasks.size).toBe(3));
      expect([...runtime.native.values()].map(item => item.profile.id).sort()).toEqual(["a", "b", "c"]);
      expect(current(coordinator, "a").profileId).toBe("a");
      expect([current(coordinator, "b").profileId, current(coordinator, "c").profileId].sort()).toEqual(["b", "c"]);
      expect(runtime.events.filter(event => event.startsWith("connect:")).map(event => event.split(":")[2])).not.toContain("d");
      expect(runtime.notices).toEqual([]);
    } finally { await coordinator.stopAutomatic(); }
  });

  it("lets a waiting range lease the profile a paused range released after explicit range resume", async () => {
    const runtime = new Runtime(); runtime.profiles = [profile("a"), profile("b")];
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan([range("a", "a", [1]), range("b", "b", [2])]);
    await coordinator.start(value, jobsFor(value)); await until(() => expect(runtime.tasks.size).toBe(2));
    await coordinator.handleTaskChallenge(runtime.task("a")[0], runtime.block("a"));
    await resumeOnAnotherProfile(coordinator, "a");
    await until(() => expect(current(coordinator, "a")).toMatchObject({ phase: "paused", pauseReason: null }));
    await coordinator.pauseRange(value.id, "b");
    await until(() => expect(runtime.task("a", 1)?.[1].job.id).toBe(1));
    expect(runtime.native.size).toBe(1);
    expect(current(coordinator, "a")).toMatchObject({ profileId: "b", checkpoint: 0, phase: "running" });
    expect(current(coordinator, "b")).toMatchObject({ profileId: "b", attemptProfileId: null, userPaused: true, pauseReason: "user-paused" });
    await coordinator.cancelPlan(value.id);
  });

  it.each([["removed", "c", "hash-c"], ["hash-changed", "a", "replacement-hash"]])("moves only the affected range to an idle eligible profile at the next chapter boundary when its exact profile is %s", async (change, profileId, profileHash) => {
    const runtime = new Runtime(); const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan([range("a", "a", [1, 2]), range("b", "b", [3, 4])]);
    try {
      await coordinator.start(value, jobsFor(value));
      await until(() => expect(runtime.tasks.size).toBe(2));
      const original = runtime.task("a")[1].worker.generation;
      if (change === "removed") runtime.profiles = runtime.profiles.filter(item => item.id !== "a");
      else runtime.profiles[0]!.hash = "replacement-hash";
      runtime.succeed("a");
      runtime.succeed("b");
      await until(() => expect(runtime.task("a", 1)?.[1].job.id).toBe(2));
      await until(() => expect(runtime.task("b", 1)?.[1].job.id).toBe(4));
      expect(current(coordinator, "a")).toMatchObject({ checkpoint: 1, profileId, profileHash, pauseReason: null, attemptedProfileIds: [] });
      expect(runtime.events).toContain(`disconnect:a:${original}`);
      expect(runtime.notices).toEqual([]);
    } finally { await coordinator.stopAutomatic(); }
  });

  it("reassigns a range whose assigned profile was removed before the restart instead of stopping it", async () => {
    const runtime = new Runtime();
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan([range("a", "gone", [1])]);
    await coordinator.start(value, jobsFor(value));
    await until(() => expect(runtime.tasks.size).toBe(1));
    expect(current(coordinator, "a")).toMatchObject({ profileId: "a", profileHash: "hash-a", phase: "running" });
    expect(runtime.notices).toEqual([]);
  });

  it("waits for a foreground-reserved replacement when its active profile disappears", async () => {
    const runtime = new Runtime(); runtime.profiles = [profile("a"), profile("b")];
    const coordinator = new VpnDownloadCoordinator(runtime); const value = plan([range("a", "a", [1, 2])]);
    try {
      await coordinator.start(value, jobsFor(value)); await until(() => expect(runtime.tasks.size).toBe(1));
      runtime.profiles = [profile("b")]; runtime.defaultProfiles = ["b"];
      runtime.succeed("a");
      await until(() => expect(current(coordinator, "a")).toMatchObject({ phase: "paused", pauseReason: null, checkpoint: 1 }));
      expect(runtime.native.size).toBe(0); expect(runtime.notices).toEqual([]);
      expect(runtime.task("a", 1)).toBeUndefined();
      runtime.defaultProfiles = []; await coordinator.profilesChanged();
      await until(() => expect(runtime.task("a", 1)?.[1].job.id).toBe(2));
      expect(current(coordinator, "a").profileId).toBe("b");
    } finally { await coordinator.stopAutomatic(); }
  });

  it("holds failed connection ranges while healthy plans fill all available slots", async () => {
    const runtime = new Runtime(); runtime.profiles = ["a", "b", "c", "d", "e", "f", "g"].map(profile);
    const dead = new Set(["a", "b", "c"]);
    runtime.connect = async (_worker, value) => { if (dead.has(value.id)) throw new PluginVpnUnavailableError(); return "connected"; };
    const coordinator = new VpnDownloadCoordinator(runtime); coordinator.setWorkerLimit(4);
    const plans = Array.from({ length: 5 }, (_, index) => Object.assign(
      plan(["x", "y", "z"].map((name, offset) => range(`${name}${index}`, ["a", "b", "c"][offset]!, [index * 10 + offset + 1])), `plan-${index}`),
      { batchId: "shared-batch", createdAt: index + 1 }));
    try {
      for (const value of plans) await coordinator.start(value, jobsFor(value));
      await until(() => expect(runtime.native.size).toBe(4));
      await until(() => expect(runtime.tasks.size).toBe(4));
      expect([...runtime.native.values()].map(item => item.profile.id).sort()).toEqual(["d", "e", "f", "g"]);
      const running = [...runtime.tasks.values()].map(item => item.worker.rangeId);
      expect(running).toHaveLength(4);
      expect(coordinator.getPlans().flatMap(value => value.ranges).filter(item => item.pauseReason === "runtime-error")).toHaveLength(3);
      expect(runtime.issues.map(issue => issue.profileId).sort()).toEqual(["a", "b", "c"]);
      expect(coordinator.getPlans().flatMap(value => value.ranges).filter(item => item.pauseReason === "profiles-exhausted")).toEqual([]);
      expect(runtime.notices).toHaveLength(3);
      runtime.succeed(running[0]!);
      await until(() => expect(runtime.tasks.size).toBe(5));
      expect(runtime.tasks.size).toBe(5);
    } finally { await coordinator.stopAutomatic(); }
  });

  it("dispatches by plan creation order, then range order, when a slot frees", async () => {
    const runtime = new Runtime(); runtime.profiles = [profile("a")];
    const coordinator = new VpnDownloadCoordinator(runtime); coordinator.setWorkerLimit(1);
    const blocker = Object.assign(plan([range("blocker", "a", [4])], "blocker"), { createdAt: 9 });
    const later = Object.assign(plan([range("late", "a", [1])], "a-later"), { createdAt: 5 });
    const earlier = Object.assign(plan([range("first", "a", [2]), range("second", "a", [3])], "z-earlier"), { createdAt: 2 });
    try {
      await coordinator.start(blocker, jobsFor(blocker));
      await until(() => expect(runtime.tasks.size).toBe(1));
      await coordinator.start(later, jobsFor(later));
      await coordinator.start(earlier, jobsFor(earlier));
      runtime.succeed("blocker");
      await until(() => expect(runtime.tasks.size).toBe(2));
      expect(runtime.task("first")[1].job.id).toBe(2);
      runtime.succeed("first");
      await until(() => expect(runtime.tasks.size).toBe(3));
      expect(runtime.task("second")[1].job.id).toBe(3);
      expect(current(coordinator, "late")).toMatchObject({ phase: "paused", generation: 0 });
    } finally { await coordinator.stopAutomatic(); }
  });

  it("hands a timed-out range slot to waiting ranges and never restarts the failed ranges", async () => {
    const runtime = new Runtime();
    const coordinator = new VpnDownloadCoordinator(runtime); coordinator.setWorkerLimit(1);
    const value = plan([range("first", "a", [1, 2]), range("second", "b", [3, 4]), range("third", "c", [5, 6])]);
    const timeOut = async (rangeId: string, occurrence: number) => {
      await until(() => expect(runtime.task(rangeId, occurrence)).toBeDefined());
      const [, task] = runtime.task(rangeId, occurrence);
      task.result.reject(new Error("webview_extract: timeout after 35000ms")); task.cleanup.resolve(undefined);
    };
    const connections = () => runtime.events.filter(event => event.startsWith("connect:")).map(event => event.split(":")[1]);
    try {
      await coordinator.start(value, jobsFor(value));
      await timeOut("first", 0);
      await until(() => expect(runtime.task("second")?.[1].job.id).toBe(3));
      expect(current(coordinator, "first")).toMatchObject({ phase: "paused", pauseReason: "chapter-failed", checkpoint: 0, attemptedProfileIds: ["a"] });
      await timeOut("second", 0);
      await until(() => expect(runtime.task("third")?.[1].job.id).toBe(5));
      await timeOut("third", 0);
      await until(() => expect(current(coordinator, "third").pauseReason).toBe("chapter-failed"));
      expect(connections()).toEqual(["first", "second", "third"]);
      expect(runtime.tasks.size).toBe(3);
      await until(() => expect(runtime.native.size).toBe(0));
    } finally { await coordinator.stopAutomatic(); }
  });

  it.each([false, true])("stops on the first scraper timeout without trying the spare profile (transport diagnostic: %s)", async diagnostic => {
    const runtime = new Runtime();
    const coordinator = new VpnDownloadCoordinator(runtime); coordinator.setWorkerLimit(1);
    const value = plan([range("only", "a", [1, 2])]);
    const original = new Error("Android scraper extract timed out");
    const error = diagnostic ? new PluginVpnTransportError({
      routeGeneration: 7, requestId: 42, host: "source.test", port: 443,
      kind: "dns", message: "VPN DNS lookup returned no address",
    }, original) : original;
    try {
      await coordinator.start(value, jobsFor(value));
      await until(() => expect(runtime.task("only", 0)).toBeDefined());
      const [, task] = runtime.task("only", 0);
      task.result.reject(error); task.cleanup.resolve(undefined);
      await until(() => expect(current(coordinator, "only").pauseReason).toBe("chapter-failed"));
      const connections = runtime.events.filter(event => event.startsWith("connect:"));
      expect(connections).toHaveLength(1);
      expect(runtime.tasks.size).toBe(1);
      expect(current(coordinator, "only")).toMatchObject({ profileId: "a", checkpoint: 0, attemptedProfileIds: ["a"], attemptProfileId: null });
      expect(runtime.issues).toMatchObject([{ profileId: "a", cause: "page-unresponsive", excluded: true }]);
      expect(runtime.chapterFailures[0]?.error).toBe(error);
      expect(runtime.notices.find(notice => notice.reason === "chapter-failed")?.error).toBe(error);
    } finally { await coordinator.stopAutomatic(); }
  });

  it("discovers servers after the user explicitly resumes a failed connection", async () => {
    const runtime = new Runtime(); runtime.profiles = [profile("a")];
    runtime.connect = async (_worker, value) => { if (value.id === "a") throw new PluginVpnUnavailableError(); return "connected"; };
    runtime.candidates = [{ candidateId: "dead", ip: "203.0.113.1", score: 9 }, { candidateId: "live", ip: "203.0.113.2", score: 5 }];
    const coordinator = new VpnDownloadCoordinator(runtime);
    runtime.test = async candidate => {
      if (candidate.candidateId !== "live") return false;
      runtime.profiles.push({ ...profile("y"), ip: candidate.ip, automatic: true, score: candidate.score } as SavedVpnProfile);
      return true;
    };
    const value = plan();
    try {
      await coordinator.start(value, jobsFor(value));
      await until(() => expect(current(coordinator, "a").pauseReason).toBe("runtime-error"));
      expect(runtime.tested).toEqual([]);
      await coordinator.resumeRange("plan", "a");
      await until(() => expect(runtime.tasks.size).toBe(1));
      expect(runtime.discoveries).toEqual([true]);
      expect(runtime.tested.sort()).toEqual(["dead", "live"]);
      expect(current(coordinator, "a")).toMatchObject({ profileId: "y", checkpoint: 0, attemptedProfileIds: ["a", "y"] });
      expect(runtime.task("a")[1].job.id).toBe(9);
      expect(runtime.notices.map(notice => notice.reason)).toEqual(["runtime-error"]);
      expect(runtime.results).toEqual([["y", true]]);
    } finally { await coordinator.stopAutomatic(); }
  });

  it("holds only the failed connection while another plan can use a healthy server", async () => {
    const runtime = new Runtime(); runtime.profiles = [profile("a")];
    runtime.connect = async (_worker, value) => { if (value.id === "a") throw new PluginVpnUnavailableError(); return "connected"; };
    const coordinator = new VpnDownloadCoordinator(runtime);
    const first = plan([range("a", "a", [1])], "first");
    const second = Object.assign(plan([range("b", "b", [2])], "second"), { createdAt: 2 });
    try {
      await coordinator.start(first, jobsFor(first));
      await until(() => expect(current(coordinator, "a").pauseReason).toBe("runtime-error"));
      expect(runtime.discoveries).toEqual([]);
      runtime.profiles.push(profile("b"));
      await coordinator.start(second, jobsFor(second));
      await until(() => expect(runtime.task("b")?.[1].job.id).toBe(2));
      expect(runtime.notices.map(notice => [notice.rangeId, notice.reason])).toEqual([["a", "runtime-error"]]);
      expect(runtime.discoveries).toEqual([]);
    } finally { await coordinator.stopAutomatic(); }
  });

  it("tests candidates only in idle slots, at most three at once, while ranges wait for leased profiles", async () => {
    const runtime = new Runtime(); runtime.profiles = [profile("a")];
    const coordinator = new VpnDownloadCoordinator(runtime); coordinator.setWorkerLimit(5);
    runtime.candidates = ["c1", "c2", "c3", "c4", "c5"].map((candidateId, index) => ({ candidateId, ip: `203.0.113.${index + 1}`, score: 10 - index }));
    const gates = new Map<string, ReturnType<typeof deferred<boolean>>>();
    runtime.test = candidate => { const gate = deferred<boolean>(); gates.set(candidate.candidateId, gate); return gate.promise; };
    const value = plan([range("a", "a", [1]), range("b", "b", [2])]);
    try {
      await coordinator.start(value, jobsFor(value));
      await until(() => expect(runtime.tasks.size).toBe(1));
      await until(() => expect(gates.size).toBe(3));
      expect(runtime.discoveries).toEqual([false]);
      expect([...gates.keys()]).toEqual(["c1", "c2", "c3"]);
      runtime.profiles.push({ ...profile("z"), automatic: true, score: 1 } as SavedVpnProfile);
      gates.get("c1")!.resolve(true);
      await until(() => expect(runtime.tasks.size).toBe(2));
      expect(current(coordinator, "b").profileId).toBe("z");
      gates.get("c2")!.resolve(false); gates.get("c3")!.resolve(false);
      await new Promise(resolve => setTimeout(resolve, 5));
      expect(runtime.tested).toEqual(["c1", "c2", "c3"]);
    } finally { for (const gate of gates.values()) gate.resolve(false); await coordinator.stopAutomatic(); }
  });

  it("reports automatic server failures for retirement but never approved ones", async () => {
    const runtime = new Runtime();
    runtime.profiles = [profile("a"), { ...profile("t"), automatic: true, score: 3 } as SavedVpnProfile];
    runtime.connect = async () => { throw new PluginVpnUnavailableError(); };
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan();
    try {
      await coordinator.start(value, jobsFor(value));
      await until(() => expect(current(coordinator, "a").pauseReason).toBe("runtime-error"));
      await coordinator.resumeRange("plan", "a");
      await until(() => expect(runtime.events.filter(event => event.startsWith("connect:"))).toHaveLength(2));
      await until(() => expect(current(coordinator, "a").pauseReason).toBe("runtime-error"));
      expect(runtime.events.filter(event => event.startsWith("connect:")).map(event => event.split(":")[2])).toEqual(["a", "t"]);
      expect(runtime.results).toEqual([["t", false]]);
    } finally { await coordinator.stopAutomatic(); }
  });

  it("pauses once as exhausted when no eligible profile exists, then continues when a new one is saved", async () => {
    const runtime = new Runtime(); runtime.profiles = [profile("a")];
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan([range("a", "a", [1, 2])]);
    await coordinator.start(value, jobsFor(value));
    await until(() => expect(runtime.tasks.size).toBe(1));
    runtime.profiles = [];
    runtime.succeed("a");
    await until(() => expect(current(coordinator, "a").pauseReason).toBe("profiles-exhausted"));
    expect(runtime.notices.map(notice => notice.reason)).toEqual(["profiles-exhausted"]);
    runtime.profiles = [profile("e")];
    await coordinator.profilesChanged();
    await until(() => expect(runtime.task("a", 1)[1].job.id).toBe(2));
    expect(current(coordinator, "a")).toMatchObject({ checkpoint: 1, profileId: "e" });
  });

  it("keeps manual ownership and the challenge until explicitly resumed same-session canary settles", async () => {
    const runtime = new Runtime();
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan();
    value.policies.captcha = "pause";
    await coordinator.start(value, jobsFor(value));
    await until(() => expect(runtime.tasks.size).toBe(1));
    const [taskId, task] = runtime.task("a");
    const block = runtime.block("a");
    await coordinator.handleTaskChallenge(taskId, block);
    await coordinator.openVerification("plan", "a");
    expect(runtime.events).toContain("show:a:https://source.test/challenge");
    expect(await coordinator.handleTaskChallenge(taskId, { ...block, revision: 2 })).toBe(false);
    await coordinator.networkChanged(true);
    expect(runtime.tasks.size).toBe(1);
    await coordinator.finishVerification("plan", "a", { resume: false });
    expect(current(coordinator, "a").challenge).toEqual(block.challenge);
    await coordinator.openVerification("plan", "a");
    await coordinator.finishVerification("plan", "a", { resume: true });
    await until(() => expect(runtime.tasks.size).toBe(2));
    expect(runtime.task("a", 1)[1].worker).toEqual(task.worker);
    expect(current(coordinator, "a").challenge).toEqual(block.challenge);
    runtime.succeed("a", 1);
    await until(() => expect(current(coordinator, "a").challenge).toBeNull());
  });

  it("waits for source settlement before user pause disconnects and does not reset the current pass after explicit range resume", async () => {
    const runtime = new Runtime();
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan();
    await coordinator.start(value, jobsFor(value));
    await until(() => expect(runtime.tasks.size).toBe(1));
    await coordinator.handleTaskChallenge(runtime.task("a")[0], runtime.block("a"));
    await resumeOnAnotherProfile(coordinator, "a");
    await until(() => expect(runtime.tasks.size).toBe(2));
    runtime.holdCleanup = true;
    const [, retry] = runtime.task("a", 1);
    const paused = coordinator.pauseRange("plan", "a");
    expect(retry.cancelled).toBe(true);
    expect(runtime.native.get(retry.worker.slot)?.profile.id).toBe("b");
    retry.cleanup.resolve(undefined);
    await paused;
    expect(runtime.native.size).toBe(0);
    runtime.holdCleanup = false;
    await coordinator.resumeRange("plan", "a");
    await until(() => expect(runtime.tasks.size).toBe(3));
    expect(current(coordinator, "a")).toMatchObject({ profileId: "c", attemptedProfileIds: ["a", "b", "c"] });
  });

  it("serializes simultaneous A/B atomic settlements and subsequent CAS writes per plan", async () => {
    const runtime = new Runtime(); const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan([range("a", "a", [1, 2]), range("b", "b", [3, 4])]);
    await coordinator.start(value, jobsFor(value));
    await until(() => expect(runtime.tasks.size).toBe(2));
    runtime.writeBarrier = deferred();
    try {
      runtime.succeed("a");
      runtime.succeed("b");
      await until(() => expect(runtime.writesActive).toBe(1));
      expect(runtime.maxConcurrentWrites).toBe(1);
      runtime.writeBarrier.resolve(undefined);
      runtime.writeBarrier = null;
      await until(() => expect(runtime.tasks.size).toBe(4));
      expect(coordinator.getPlans()[0]!.ranges.map(item => item.checkpoint)).toEqual([1, 1]);
      expect(runtime.stored.get("plan")!.ranges.map(item => item.checkpoint)).toEqual([1, 1]);
      expect(runtime.maxConcurrentWrites).toBe(1);
      expect(runtime.notices).toEqual([]);
    } finally {
      runtime.writeBarrier?.resolve(undefined); runtime.writeBarrier = null;
      await coordinator.cancelPlan("plan");
    }
  });

  it("cancels only its range after executor cleanup, then deletes its plan without touching another plan", async () => {
    const runtime = new Runtime(); const coordinator = new VpnDownloadCoordinator(runtime);
    const first = plan([range("a", "a", [1]), range("b", "b", [2])]);
    const second = plan([range("c", "c", [3])], "second");
    await coordinator.start(first, jobsFor(first));
    await coordinator.start(second, jobsFor(second));
    await until(() => expect(runtime.tasks.size).toBe(2));
    runtime.holdCleanup = true;
    const [, task] = runtime.task("a");
    const cancellation = coordinator.cancelRange("plan", "a");
    expect(runtime.events).not.toContain("cancel-range:a");
    task.cleanup.resolve(undefined);
    await cancellation;
    expect(current(coordinator, "a").phase).toBe("cancelled");
    await until(() => expect(runtime.task("c")?.[1].job.id).toBe(3));
    runtime.holdCleanup = false;
    await coordinator.cancelPlan("plan");
    expect(coordinator.getPlans().map(item => item.id)).toEqual(["second"]);
    expect(runtime.stored.has("plan")).toBe(false);
    expect(runtime.native.get(runtime.task("c")[1].worker.slot)?.profile.id).toBe("a");
    expect(runtime.events.indexOf(`cleanup:1:${task.worker.generation}`)).toBeLessThan(runtime.events.indexOf("cancel-range:a"));
    await coordinator.cancelPlan("second");
  });

  it("never publishes a restored running or connecting phase before the interrupted pause is durable", async () => {
    const runtime = new Runtime();
    const value = plan();
    value.ranges[0]!.phase = "running";
    runtime.seed(value);
    const coordinator = new VpnDownloadCoordinator(runtime);
    const observed: string[] = [];
    coordinator.subscribe(() => { observed.push(current(coordinator, "a").phase); });
    await coordinator.restore();
    expect(observed).toEqual(["paused"]);
  });

  it("publishes a running phase when resuming a retained challenged session", async () => {
    const runtime = new Runtime();
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan();
    value.policies.captcha = "pause";
    await coordinator.start(value, jobsFor(value));
    await until(() => expect(runtime.tasks.size).toBe(1));
    await coordinator.handleTaskChallenge(runtime.task("a")[0], runtime.block("a"));
    await coordinator.resumeRange("plan", "a");
    await until(() => expect(runtime.tasks.size).toBe(2));
    expect(current(coordinator, "a")).toMatchObject({ phase: "running", pauseReason: null });
  });

  it("does not retry the failed profile when the network interrupts challenge cleanup", async () => {
    const runtime = new Runtime();
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan();
    await coordinator.start(value, jobsFor(value));
    await until(() => expect(runtime.tasks.size).toBe(1));
    runtime.holdCleanup = true;
    const recovery = coordinator.handleTaskChallenge(runtime.task("a")[0], runtime.block("a"));
    await until(() => expect(current(coordinator, "a").challenge?.kind).toBe("captcha"));
    runtime.online = false;
    const offline = coordinator.networkChanged(false);
    runtime.task("a")[1].cleanup.resolve(undefined);
    await Promise.all([recovery, offline]);
    runtime.holdCleanup = false;
    runtime.online = true;
    await coordinator.networkChanged(true);
    expect(runtime.tasks.size).toBe(1);
    expect(current(coordinator, "a").pauseReason).toBe("challenge-captcha");
    await resumeOnAnotherProfile(coordinator, "a");
    await until(() => expect(runtime.tasks.size).toBe(2));
    expect(current(coordinator, "a").profileId).toBe("b");
    expect(current(coordinator, "a").attemptedProfileIds).toEqual(["a", "b"]);
  });

  it("does not bypass a pause policy when the network changes before challenge cleanup settles", async () => {
    const runtime = new Runtime();
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan();
    value.policies.captcha = "pause";
    await coordinator.start(value, jobsFor(value));
    await until(() => expect(runtime.tasks.size).toBe(1));
    runtime.holdCleanup = true;
    const recovery = coordinator.handleTaskChallenge(runtime.task("a")[0], runtime.block("a"));
    runtime.online = false;
    const offline = coordinator.networkChanged(false);
    runtime.task("a")[1].cleanup.resolve(undefined);
    await Promise.all([recovery, offline]);
    runtime.holdCleanup = false;
    runtime.online = true;
    await coordinator.networkChanged(true);
    expect(runtime.tasks.size).toBe(1);
    expect(current(coordinator, "a").pauseReason).toBe("challenge-captcha");
  });

  it("preserves next-profile recovery when pause and resume overlap pending source cleanup", async () => {
    const runtime = new Runtime();
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan();
    await coordinator.start(value, jobsFor(value));
    await until(() => expect(runtime.tasks.size).toBe(1));
    runtime.holdCleanup = true;
    const recovery = coordinator.handleTaskChallenge(runtime.task("a")[0], runtime.block("a"));
    await until(() => expect(current(coordinator, "a").challenge?.kind).toBe("captcha"));
    const pause = coordinator.pauseRange("plan", "a");
    const resume = coordinator.resumeRange("plan", "a");
    runtime.task("a")[1].cleanup.resolve(undefined);
    await Promise.all([recovery, pause, resume]);
    runtime.holdCleanup = false;
    await until(() => expect(runtime.tasks.size).toBe(2));
    expect(current(coordinator, "a").profileId).toBe("b");
  });

  it("keeps an offline task failure held after connectivity returns", async () => {
    const runtime = new Runtime();
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan();
    await coordinator.start(value, jobsFor(value));
    await until(() => expect(runtime.tasks.size).toBe(1));
    runtime.online = false;
    runtime.task("a")[1].result.reject(new Error("Network unavailable"));
    runtime.task("a")[1].cleanup.resolve(undefined);
    await until(() => expect(current(coordinator, "a").pauseReason).toBe("chapter-failed"));
    expect(current(coordinator, "a").attemptedProfileIds).toEqual([]);
    runtime.online = true;
    await coordinator.networkChanged(true);
    expect(runtime.tasks.size).toBe(1);
    await coordinator.resumeRange("plan", "a");
    await until(() => expect(runtime.tasks.size).toBe(2));
    expect(runtime.task("a", 1)[1].job.id).toBe(9);
    expect(current(coordinator, "a").profileId).toBe("a");
  });

  it("separates an externally user-cancelled task from transport failure and internal recovery cancellation", async () => {
    const runtime = new Runtime();
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan();
    await coordinator.start(value, jobsFor(value));
    await until(() => expect(runtime.tasks.size).toBe(1));
    runtime.task("a")[1].result.reject(new TaskUserCancelledError());
    runtime.task("a")[1].cleanup.resolve(undefined);
    await until(() => expect(current(coordinator, "a").userPaused).toBe(true));
    expect(current(coordinator, "a").pauseReason).toBe("user-paused");
    await coordinator.networkChanged(true);
    expect(runtime.tasks.size).toBe(1);
  });

  it("does not evict a paused challenge session to make space for a third range", async () => {
    const runtime = new Runtime(); const coordinator = new VpnDownloadCoordinator(runtime);
    const first = plan([range("a", "a", [1]), range("b", "b", [2])]);
    first.policies.captcha = "pause";
    const second = plan([range("c", "c", [3])], "second");
    await coordinator.start(first, jobsFor(first));
    await until(() => expect(runtime.tasks.size).toBe(2));
    const [, original] = runtime.task("a");
    await coordinator.handleTaskChallenge(runtime.task("a")[0], runtime.block("a"));
    await coordinator.start(second, jobsFor(second));
    expect(runtime.tasks.size).toBe(2);
    expect(runtime.native.get(original.worker.slot)?.worker).toEqual(original.worker);
    runtime.succeed("b");
    await until(() => expect(runtime.task("c")?.[1].job.id).toBe(3));
    expect(runtime.native.get(original.worker.slot)?.worker).toEqual(original.worker);
    await coordinator.cancelPlan("plan"); await coordinator.cancelPlan("second");
  });

  it("checks the retained hash after durable resume writes and dispatches on a replacement instead", async () => {
    const runtime = new Runtime();
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan();
    value.policies.captcha = "pause";
    await coordinator.start(value, jobsFor(value));
    await until(() => expect(runtime.tasks.size).toBe(1));
    await coordinator.handleTaskChallenge(runtime.task("a")[0], runtime.block("a"));
    const update = runtime.updatePlan.bind(runtime);
    runtime.updatePlan = async (next, revision) => {
      const stored = await update(next, revision);
      if (next.ranges[0]!.phase === "running") runtime.profiles = runtime.profiles.filter(item => item.id !== "a");
      return stored;
    };
    await coordinator.resumeRange("plan", "a");
    await until(() => expect(runtime.tasks.size).toBe(2));
    const [taskId, replacement] = runtime.task("a", 1);
    expect(runtime.native.get(replacement.worker.slot)?.profile.id).toBe("b");
    expect(runtime.verifications).toEqual([taskId]);
    expect(current(coordinator, "a")).toMatchObject({ profileId: "b", challenge: { kind: "captcha" } });
  });

  it("cancels a refused scheduler canary without dispatching a replacement or clearing its challenge after explicit range resume", async () => {
    const runtime = new Runtime();
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan();
    await coordinator.start(value, jobsFor(value));
    await until(() => expect(runtime.tasks.size).toBe(1));
    runtime.requestVerification = () => false;
    await coordinator.handleTaskChallenge(runtime.task("a")[0], runtime.block("a"));
    await resumeOnAnotherProfile(coordinator, "a");
    await until(() => expect(current(coordinator, "a").pauseReason).toBe("verification-unavailable"));
    expect(runtime.task("a", 1)[1].cancelled).toBe(true);
    expect(current(coordinator, "a")).toMatchObject({ checkpoint: 0, attemptedProfileIds: ["a", "b"], challenge: { kind: "captcha" } });
    expect(runtime.tasks.size).toBe(2);
  });

  it("pauses on atomic settlement failure without resetting the episode or rotating the route after explicit range resume", async () => {
    const runtime = new Runtime();
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan();
    await coordinator.start(value, jobsFor(value));
    await until(() => expect(runtime.tasks.size).toBe(1));
    await coordinator.handleTaskChallenge(runtime.task("a")[0], runtime.block("a"));
    await resumeOnAnotherProfile(coordinator, "a");
    await until(() => expect(runtime.tasks.size).toBe(2));
    runtime.settleChapter = async () => { throw new Error("SQLite transaction rolled back"); };
    runtime.succeed("a", 1);
    await until(() => expect(current(coordinator, "a").pauseReason).toBe("runtime-error"));
    expect(current(coordinator, "a")).toMatchObject({ checkpoint: 0, attemptedProfileIds: ["a", "b"], challenge: { kind: "captcha" } });
    expect(runtime.events.filter(event => event.startsWith("connect:"))).toHaveLength(2);
    expect(runtime.stored.get("plan")!.ranges[0]!.checkpoint).toBe(0);
  });

  it("does not infer rotation from a rejected source-access error without an enrolled structured block", async () => {
    const runtime = new Runtime();
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan();
    await coordinator.start(value, jobsFor(value));
    await until(() => expect(runtime.tasks.size).toBe(1));
    runtime.task("a")[1].result.reject(new SourceAccessRequiredError("Blocked", { kind: "captcha", url: "https://source.test/challenge" }));
    runtime.task("a")[1].cleanup.resolve(undefined);
    await until(() => expect(current(coordinator, "a").pauseReason).toBe("chapter-failed"));
    expect(runtime.events.filter(event => event.startsWith("connect:"))).toHaveLength(1);
    expect(current(coordinator, "a").challenge).toBeNull();
  });

  it("settles a live canary's source requests before foregrounding the same manual worker after explicit range resume", async () => {
    const runtime = new Runtime();
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan();
    await coordinator.start(value, jobsFor(value));
    await until(() => expect(runtime.tasks.size).toBe(1));
    await coordinator.handleTaskChallenge(runtime.task("a")[0], runtime.block("a"));
    await resumeOnAnotherProfile(coordinator, "a");
    await until(() => expect(runtime.tasks.size).toBe(2));
    runtime.holdCleanup = true;
    const [taskId, canary] = runtime.task("a", 1);
    const opening = coordinator.openVerification("plan", "a");
    expect(canary.cancelled).toBe(true);
    expect(runtime.events.some(event => event.startsWith("show:"))).toBe(false);
    expect(await coordinator.handleTaskChallenge(taskId, runtime.block("a", 1))).toBe(false);
    canary.cleanup.resolve(undefined);
    expect(await opening).toBe(true);
    expect(runtime.native.get(canary.worker.slot)?.worker).toEqual(canary.worker);
    expect(runtime.events.filter(event => event.startsWith("connect:"))).toHaveLength(2);
  });

  it("starts offline plans held with a durable reason and resumes only after a network return", async () => {
    const runtime = new Runtime();
    runtime.online = false;
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan();
    await coordinator.start(value, jobsFor(value));
    expect(current(coordinator, "a")).toMatchObject({ phase: "paused", pauseReason: "offline", userPaused: false });
    expect(runtime.stored.get("plan")!.ranges[0]!.pauseReason).toBe("offline");
    expect(runtime.tasks.size).toBe(0);
    runtime.online = true;
    await coordinator.networkChanged(true);
    await until(() => expect(runtime.task("a")[1].job.id).toBe(9));
  });

  it.each(["pause", "off"])("persists an accepted challenge even when %s supersedes its queued recovery write immediately", async action => {
    const runtime = new Runtime();
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan();
    await coordinator.start(value, jobsFor(value));
    await until(() => expect(runtime.tasks.size).toBe(1));
    const recovery = coordinator.handleTaskChallenge(runtime.task("a")[0], runtime.block("a"));
    const stopping = action === "pause" ? coordinator.pauseRange("plan", "a") : coordinator.stopAutomatic();
    await Promise.all([recovery, stopping]);
    expect(current(coordinator, "a")).toMatchObject({
      userPaused: action === "pause", attemptedProfileIds: ["a"], challenge: { kind: "captcha" },
    });
    await coordinator.resumeRange("plan", "a");
    await until(() => expect(runtime.tasks.size).toBe(2));
    expect(current(coordinator, "a")).toMatchObject({ profileId: "b", attemptedProfileIds: ["a", "b"] });
  });

  it("does not advance or clear the canary episode until successful task executor settlement after explicit range resume", async () => {
    const runtime = new Runtime();
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan();
    await coordinator.start(value, jobsFor(value));
    await until(() => expect(runtime.tasks.size).toBe(1));
    await coordinator.handleTaskChallenge(runtime.task("a")[0], runtime.block("a"));
    await resumeOnAnotherProfile(coordinator, "a");
    await until(() => expect(runtime.tasks.size).toBe(2));
    const [taskId, canary] = runtime.task("a", 1);
    canary.result.resolve(undefined);
    await until(() => expect(runtime.events).toContain(`waiting:${taskId}`));
    expect(current(coordinator, "a")).toMatchObject({ checkpoint: 0, attemptedProfileIds: ["a", "b"], challenge: { kind: "captcha" } });
    expect(runtime.tasks.size).toBe(2);
    canary.cleanup.resolve(undefined);
    await until(() => expect(current(coordinator, "a").checkpoint).toBe(1));
    expect(current(coordinator, "a")).toMatchObject({ attemptedProfileIds: [], challenge: null });
  });

  it.each(["completed", "cancelled"] as const)("lets a challenged range lease a %s sibling's released profile without starting a paused range after explicit range resume", async phase => {
    const runtime = new Runtime(); runtime.profiles = [profile("a"), profile("c"), profile("b")];
    const coordinator = new VpnDownloadCoordinator(runtime);
    const paused = range("c", "c", [3]); paused.userPaused = true;
    const value = plan([range("a", "a", [1]), range("b", "b", [2]), paused]);
    await coordinator.start(value, jobsFor(value));
    await until(() => expect(runtime.tasks.size).toBe(2));
    if (phase === "completed") {
      runtime.succeed("b");
      await until(() => expect(current(coordinator, "b").phase).toBe("completed"));
      await until(() => expect(runtime.native.size).toBe(1));
    } else await coordinator.cancelRange("plan", "b");
    await coordinator.handleTaskChallenge(runtime.task("a")[0], runtime.block("a"));
    await resumeOnAnotherProfile(coordinator, "a");
    await until(() => expect(current(coordinator, "a")).toMatchObject({ profileId: "c", phase: "running" }));
    expect(runtime.task("a", 1)[1].job.id).toBe(1);
    expect(current(coordinator, "a")).toMatchObject({ profileId: "c", attemptedProfileIds: ["a", "c"] });
    expect(current(coordinator, "b")).toMatchObject({ profileId: "c", phase });
    expect(current(coordinator, "c")).toMatchObject({ profileId: "c", phase: "paused", userPaused: true });
    expect(runtime.events.some(event => event.startsWith("connect:c:"))).toBe(false);
    expect(runtime.native.get(runtime.task("a", 1)[1].worker.slot)?.profile.id).toBe("c");
    await coordinator.cancelPlan("plan");
  });

  it("persists A's higher restart generation without invalidating B's pending native ref in the same plan", async () => {
    const runtime = new Runtime(); const pending = deferred<"connected" | "authentication-required">();
    let pendingWorker: VpnDownloadWorkerRef | undefined; let aConnections = 0;
    runtime.connect = async worker => {
      if (worker.rangeId === "b") { pendingWorker = worker; return pending.promise; }
      return ++aConnections === 1 ? "authentication-required" : "connected";
    };
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan([range("a", "a", [1]), range("b", "b", [2])]);
    await coordinator.start(value, jobsFor(value));
    await until(() => expect(current(coordinator, "a").pauseReason).toBe("authentication-required"));
    await until(() => expect(pendingWorker).toBeDefined());
    const oldGeneration = current(coordinator, "a").generation;
    await coordinator.resumeRange("plan", "a", { restartPass: true });
    await until(() => expect(runtime.task("a")?.[1].job.id).toBe(1));
    const restarted = runtime.task("a")[1].worker;
    expect(restarted.generation).toBeGreaterThan(oldGeneration);
    expect(restarted.generation).toBeGreaterThan(pendingWorker!.generation);
    expect(current(coordinator, "b")).toMatchObject({ phase: "connecting", generation: pendingWorker!.generation, attemptProfileId: "b" });
    pending.resolve("connected");
    await until(() => expect(runtime.task("b")?.[1].worker).toEqual(pendingWorker));
    expect(current(coordinator, "b").generation).toBe(pendingWorker!.generation);
    expect(current(coordinator, "a").generation).toBe(restarted.generation);
    expect(runtime.maxConcurrentWrites).toBe(1);
    expect(runtime.notices.filter(notice => notice.reason !== "authentication-required")).toEqual([]);
    await coordinator.cancelPlan("plan");
  });

  it("releases a retained challenged session before persisting and connecting its explicit new pass", async () => {
    const runtime = new Runtime(); const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan([range("a", "a", [1]), range("b", "b", [2])]); value.policies.captcha = "pause";
    await coordinator.start(value, jobsFor(value));
    await until(() => expect(runtime.tasks.size).toBe(2));
    const oldWorker = runtime.task("a")[1].worker;
    const sibling = runtime.task("b")[1].worker;
    await coordinator.handleTaskChallenge(runtime.task("a")[0], runtime.block("a"));
    const issue = runtime.issues[0]!; await coordinator.reallowProfile(issue.batchId, issue.ip, issue.revision);
    await coordinator.resumeRange("plan", "a", { restartPass: true });
    await until(() => expect(runtime.task("a", 1)?.[1].job.id).toBe(1));
    const replacement = runtime.task("a", 1)[1].worker;
    expect(replacement.generation).toBeGreaterThan(oldWorker.generation);
    expect(current(coordinator, "a").generation).toBe(replacement.generation);
    expect(current(coordinator, "a").challenge?.kind).toBe("captcha");
    expect(runtime.events.indexOf(`disconnect:a:${oldWorker.generation}`)).toBeLessThan(runtime.events.indexOf(`connect:a:a:${replacement.generation}`));
    expect(runtime.native.get(sibling.slot)?.worker).toEqual(sibling);
    runtime.succeed("a", 1);
    await until(() => expect(current(coordinator, "a").phase).toBe("completed"));
    expect(runtime.notices.filter(notice => notice.reason === "runtime-error")).toEqual([]);
    await coordinator.cancelPlan("plan");
  });

  it("rejects resume after plan cancellation has quiesced only one sibling", async () => {
    const runtime = new Runtime(); const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan([range("a", "a", [1]), range("b", "b", [2])]);
    await coordinator.start(value, jobsFor(value)); await until(() => expect(runtime.tasks.size).toBe(2));
    runtime.holdCleanup = true;
    const cancelling = coordinator.cancelPlan("plan");
    runtime.task("a")[1].cleanup.resolve(undefined);
    await until(() => expect(runtime.events.some(event => event.startsWith("disconnect:a:"))).toBe(true));
    await expect(coordinator.resumeRange("plan", "a")).rejects.toThrow(/cancel/i);
    runtime.task("b")[1].cleanup.resolve(undefined); await cancelling;
    expect(runtime.native.size).toBe(0); expect(runtime.tasks.size).toBe(2);
    expect(runtime.stored.has("plan")).toBe(false); expect(runtime.jobs.has("plan")).toBe(false);
    expect(coordinator.getPlans()).toEqual([]);
  });

  it("retries failed plan deletion while keeping the cancellation fence during the retry", async () => {
    const runtime = new Runtime();
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan([range("a", "a", [1]), range("b", "b", [2])]);
    await coordinator.start(value, jobsFor(value));
    await until(() => expect(runtime.tasks.size).toBe(2));
    const remove = runtime.cancelPlan.bind(runtime);
    const retryDeletion = deferred();
    const storageError = new Error("Database deletion failed");
    let attempts = 0;
    runtime.cancelPlan = async id => {
      if (++attempts === 1) throw storageError;
      await retryDeletion.promise;
      await remove(id);
    };

    await expect(coordinator.cancelPlan("plan")).rejects.toBe(storageError);
    expect(attempts).toBe(1);
    expect(runtime.native.size).toBe(0);
    expect(runtime.stored.has("plan")).toBe(true);
    expect(coordinator.getPlans()[0]!.ranges.every(range => range.phase === "paused" && range.userPaused)).toBe(true);

    const retry = coordinator.cancelPlan("plan");
    await until(() => expect(attempts).toBe(2));
    await expect(coordinator.resumeRange("plan", "a")).rejects.toThrow(/cancel/i);
    retryDeletion.resolve(undefined);
    await retry;

    expect(runtime.stored.has("plan")).toBe(false);
    expect(runtime.jobs.has("plan")).toBe(false);
    expect(coordinator.getPlans()).toEqual([]);
    expect(runtime.native.size).toBe(0);
    expect(runtime.tasks.size).toBe(2);
  });

  it("holds a pending plan creation paused when explicit Off arrives before publication", async () => {
    const runtime = new Runtime(); const publication = deferred<unknown>();
    const create = runtime.createPlan.bind(runtime);
    runtime.createPlan = async (plan, jobs) => { await publication.promise; await create(plan, jobs); };
    const coordinator = new VpnDownloadCoordinator(runtime); const value = plan();
    const start = coordinator.start(value, jobsFor(value));
    await coordinator.stopAutomatic(); publication.resolve(undefined); await start;
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(runtime.events.filter(event => event.startsWith("connect:"))).toEqual([]);
    expect(current(coordinator, "a")).toMatchObject({ phase: "paused", pauseReason: "automatic-off", userPaused: false });
    expect(runtime.stored.get("plan")!.ranges[0]).toMatchObject({ pauseReason: "automatic-off" });
  });

  it("stops a pause-policy same-profile resume after one connection failure", async () => {
    const runtime = new Runtime(); const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan(); value.policies.captcha = "pause";
    await coordinator.start(value, jobsFor(value)); await until(() => expect(runtime.tasks.size).toBe(1));
    await coordinator.handleTaskChallenge(runtime.task("a")[0], runtime.block("a"));
    await coordinator.pauseRange("plan", "a");
    const issue = runtime.issues[0]!; await coordinator.reallowProfile(issue.batchId, issue.ip, issue.revision);
    let attempts = 0;
    runtime.connect = async () => { if (++attempts < 3) throw Object.assign(new Error("Transport failed"), { code: "plugin-vpn-unavailable" }); return "authentication-required"; };
    await coordinator.resumeRange("plan", "a");
    await until(() => expect(runtime.notices.some(notice => notice.error instanceof Error)).toBe(true));
    expect(attempts).toBe(1);
    expect(current(coordinator, "a")).toMatchObject({ phase: "paused", pauseReason: "runtime-error", attemptedProfileIds: ["a"] });
  });

  it("finishes accepted challenge cleanup before explicit Resume reuses its retained worker", async () => {
    const runtime = new Runtime(); const coordinator = new VpnDownloadCoordinator(runtime); const value = plan();
    await coordinator.start(value, jobsFor(value)); await until(() => expect(runtime.tasks.size).toBe(1));
    runtime.holdCleanup = true;
    const recovery = coordinator.handleTaskChallenge(runtime.task("a")[0], runtime.block("a"));
    await until(() => expect(current(coordinator, "a").challenge).not.toBeNull());
    const resume = coordinator.resumeRange("plan", "a");
    runtime.task("a")[1].cleanup.resolve(undefined); await Promise.all([recovery, resume]);
    await until(() => expect(runtime.tasks.size).toBe(2));
    expect(runtime.task("a", 1)[1].worker.generation).toBe(runtime.task("a")[1].worker.generation);
    expect(current(coordinator, "a").profileId).toBe("a");
  });

  it("keeps explicit restart gated while its durable reset is pending after explicit range resume", async () => {
    const runtime = new Runtime(); runtime.profiles = [profile("a")];
    const coordinator = new VpnDownloadCoordinator(runtime); const value = plan();
    await coordinator.start(value, jobsFor(value)); await until(() => expect(runtime.tasks.size).toBe(1));
    await coordinator.handleTaskChallenge(runtime.task("a")[0], runtime.block("a"));
    await resumeOnAnotherProfile(coordinator, "a");
    await until(() => expect(current(coordinator, "a").pauseReason).toBe("profiles-exhausted"));
    await coordinator.pauseRange("plan", "a");
    const issue = runtime.issues[0]!; await coordinator.reallowProfile(issue.batchId, issue.ip, issue.revision);
    const update = runtime.updatePlan.bind(runtime); const reset = deferred(); const entered = deferred();
    runtime.updatePlan = async (plan, revision, options) => { if (options) { entered.resolve(undefined); await reset.promise; } return update(plan, revision, options); };
    const restart = coordinator.resumeRange("plan", "a", { restartPass: true }); await entered.promise;
    await coordinator.networkChanged(true);
    await new Promise(resolve => setTimeout(resolve, 10)); reset.resolve(undefined); await restart;
    await until(() => expect(runtime.tasks.size).toBe(2));
    expect(current(coordinator, "a")).toMatchObject({ phase: "running", pauseReason: null });
  });

  it("allocates the waiting range after native release and waits for its identity write before connect", async () => {
    const runtime = new Runtime(); runtime.profiles = [profile("a")]; const coordinator = new VpnDownloadCoordinator(runtime);
    const first = plan([range("a", "a", [1])], "first");
    await coordinator.start(first, jobsFor(first)); await until(() => expect(runtime.tasks.size).toBe(1));
    const original = runtime.task("a")[1].worker;
    const disconnect = runtime.disconnectWorker.bind(runtime); const release = deferred(); const closing = deferred();
    runtime.disconnectWorker = async ref => { if (ref.rangeId === "a") { closing.resolve(undefined); await release.promise; } await disconnect(ref); };
    runtime.succeed("a"); await closing.promise;
    const update = runtime.updatePlan.bind(runtime); const publication = deferred(); const publishing = deferred();
    runtime.updatePlan = async (value, revision, options) => {
      if (value.id === "second" && value.ranges[0]?.phase === "connecting") { publishing.resolve(undefined); await publication.promise; }
      return update(value, revision, options);
    };
    const waiter = range("b", "a", [2]); waiter.pauseReason = "interrupted";
    const second = plan([waiter], "second"); await coordinator.start(second, jobsFor(second));
    try {
      expect(current(coordinator, "b").generation).toBe(0);
      expect(runtime.task("b")).toBeUndefined(); expect(runtime.native.get(0)?.worker).toEqual(original);
      release.resolve(undefined); await publishing.promise;
      expect(runtime.native.size).toBe(0); expect(runtime.task("b")).toBeUndefined();
      expect(runtime.events.some(event => event.startsWith("connect:b:"))).toBe(false);
      expect(runtime.stored.get("second")!.ranges[0]!.generation).toBe(0);
      publication.resolve(undefined);
      await until(() => expect(runtime.task("b")?.[1].job.id).toBe(2));
      expect(runtime.task("b")[1].worker).toMatchObject({ slot: 0, rangeId: "b" });
      expect(runtime.task("b")[1].worker.generation).toBeGreaterThan(original.generation);
      expect(runtime.native.size).toBe(1);
    } finally {
      release.resolve(undefined); publication.resolve(undefined);
      await coordinator.cancelPlan("first"); await coordinator.cancelPlan("second");
    }
  });

  it.each(["nextProfile", "reconnect"] as const)(
    "resets a range to paused when an earlier plan preempts the single worker slot during %s connection recovery",
    async mode => {
      const runtime = new Runtime();
      const coordinator = new VpnDownloadCoordinator(runtime);
      coordinator.setWorkerLimit(1);
      const firstRange = range("a", "a", [1]);
      firstRange.userPaused = true;
      firstRange.pauseReason = "user-paused";
      const first = { ...plan([firstRange], "first"), createdAt: 1, mode: "single" as const };
      const second = { ...plan([range("b", "a", [2])], "second"), createdAt: 2, mode: "single" as const };

      const bConnecting = deferred();
      const triggerFailure = deferred();
      const allowRetryLookup = deferred();
      const retryLookupEntered = deferred();
      let bConnectAttempts = 0;
      let bDisconnected = false;
      let phaseAtDisconnect: string | undefined;
      let retryLookupHeld = false;

      runtime.connect = async (worker, value) => {
        if (worker.rangeId === "b" && ++bConnectAttempts === 1) {
          bConnecting.resolve(undefined);
          await triggerFailure.promise;
          if (mode === "nextProfile") {
            throw new DownloadRecoveryNextProfileError("recovery", [value.id]);
          }
          runtime.recoveryProfile = () => ({ id: value.id, hash: value.hash });
          throw new DownloadRecoveryReconnectError();
        }
        return "connected";
      };

      const disconnect = runtime.disconnectWorker.bind(runtime);
      runtime.disconnectWorker = async worker => {
        if (worker.rangeId === "b" && !bDisconnected) {
          bDisconnected = true;
          phaseAtDisconnect = current(coordinator, "b").phase;
        }
        await disconnect(worker);
      };

      const listProfiles = runtime.listProfiles.bind(runtime);
      runtime.listProfiles = async () => {
        if (bDisconnected && !retryLookupHeld) {
          retryLookupHeld = true;
          retryLookupEntered.resolve(undefined);
          await allowRetryLookup.promise;
        }
        return listProfiles();
      };

      try {
        await coordinator.start(first, jobsFor(first));
        await coordinator.start(second, jobsFor(second));
        await bConnecting.promise;

        expect(current(coordinator, "b")).toMatchObject({ phase: "connecting", attemptProfileId: "a", pauseReason: null });
        await coordinator.resumeRange("first", "a");
        expect(current(coordinator, "a")).toMatchObject({ phase: "paused", userPaused: false, pauseReason: null });

        triggerFailure.resolve(undefined);
        await retryLookupEntered.promise;
        await until(() => expect(runtime.task("a")?.[1].job.id).toBe(1));

        allowRetryLookup.resolve(undefined);
        await new Promise(resolve => setTimeout(resolve, 10));

        expect(phaseAtDisconnect).toBe("paused");
        expect(current(coordinator, "a")).toMatchObject({ phase: "running", pauseReason: null });
        expect(current(coordinator, "b")).toMatchObject({
          phase: "paused",
          pauseReason: null,
          attemptProfileId: null,
          attemptedProfileIds: mode === "nextProfile" ? ["a"] : [],
        });
        expect(runtime.stored.get("second")!.ranges[0]).toMatchObject({
          phase: "paused",
          pauseReason: null,
          attemptProfileId: null,
        });
        const activeRanges = coordinator.getPlans().flatMap(item => item.ranges)
          .filter(item => item.phase === "connecting" || item.phase === "running");
        expect(activeRanges.map(item => item.id)).toEqual(["a"]);

        runtime.succeed("a");
        await until(() => expect(runtime.task("b")?.[1].job.id).toBe(2));
        expect(current(coordinator, "a").phase).toBe("completed");
        expect(current(coordinator, "b")).toMatchObject({
          phase: "running",
          profileId: mode === "nextProfile" ? "b" : "a",
          pauseReason: null,
          attemptProfileId: null,
        });
        runtime.succeed("b");
        await until(() => expect(current(coordinator, "b").phase).toBe("completed"));
        expect(hasActiveVpnDownloads(coordinator.getPlans())).toBe(false);
      } finally {
        triggerFailure.resolve(undefined);
        allowRetryLookup.resolve(undefined);
        await coordinator.cancelPlan("first").catch(() => undefined);
        await coordinator.cancelPlan("second").catch(() => undefined);
      }
    },
  );

  it("resets a running range to paused when its profile disappears and an earlier plan preempts the single worker slot", async () => {
    const runtime = new Runtime();
    const coordinator = new VpnDownloadCoordinator(runtime);
    coordinator.setWorkerLimit(1);
    const firstRange = range("a", "b", [1]);
    firstRange.userPaused = true;
    firstRange.pauseReason = "user-paused";
    const first = { ...plan([firstRange], "first"), createdAt: 1, mode: "single" as const };
    const second = { ...plan([range("b", "a", [2, 3])], "second"), createdAt: 2, mode: "single" as const };

    const allowRetryLookup = deferred();
    const retryLookupEntered = deferred();
    let bDisconnected = false;
    let retryLookupHeld = false;

    const disconnect = runtime.disconnectWorker.bind(runtime);
    runtime.disconnectWorker = async worker => {
      if (worker.rangeId === "b" && !bDisconnected) bDisconnected = true;
      await disconnect(worker);
    };

    const listProfiles = runtime.listProfiles.bind(runtime);
    runtime.listProfiles = async () => {
      if (bDisconnected && !retryLookupHeld) {
        retryLookupHeld = true;
        retryLookupEntered.resolve(undefined);
        await allowRetryLookup.promise;
      }
      return listProfiles();
    };

    try {
      await coordinator.start(first, jobsFor(first));
      await coordinator.start(second, jobsFor(second));
      await until(() => expect(runtime.task("b")?.[1].job.id).toBe(2));

      await coordinator.resumeRange("first", "a");
      runtime.profiles = runtime.profiles.filter(item => item.id !== "a");
      runtime.succeed("b");

      await retryLookupEntered.promise;
      await until(() => expect(runtime.task("a")?.[1].job.id).toBe(1));

      allowRetryLookup.resolve(undefined);
      await new Promise(resolve => setTimeout(resolve, 10));

      expect(current(coordinator, "a")).toMatchObject({ phase: "running", pauseReason: null });
      expect(current(coordinator, "b")).toMatchObject({ phase: "paused", pauseReason: null, attemptProfileId: null, checkpoint: 1 });
      expect(runtime.stored.get("second")!.ranges[0]).toMatchObject({ phase: "paused", pauseReason: null, attemptProfileId: null });
      const activeRanges = coordinator.getPlans().flatMap(item => item.ranges)
        .filter(item => item.phase === "connecting" || item.phase === "running");
      expect(activeRanges.map(item => item.id)).toEqual(["a"]);

      runtime.succeed("a");
      await until(() => expect(runtime.task("b", 1)?.[1].job.id).toBe(3));
      runtime.succeed("b", 1);
      await until(() => expect(current(coordinator, "b").phase).toBe("completed"));
      expect(hasActiveVpnDownloads(coordinator.getPlans())).toBe(false);
    } finally {
      allowRetryLookup.resolve(undefined);
      await coordinator.cancelPlan("first").catch(() => undefined);
      await coordinator.cancelPlan("second").catch(() => undefined);
    }
  });

});


describe("content server before VPN source access", () => {
  it("downloads server bodies without profiles or a free source browser and clears only completed chapter failures", async () => {
    const runtime = new Runtime(); runtime.profiles = []; runtime.switchAllowed = false;
    runtime.storedChapterFailures.set(9, { failureClass: "content", nextRetryAt: null });
    runtime.storedChapterFailures.set(99, { failureClass: "content", nextRetryAt: null });
    runtime.tryServerChapter = vi.fn(async job => { runtime.events.push(`server:${job.id}`); return true; });
    const profiles = vi.spyOn(runtime, "listProfiles");
    const coordinator = new VpnDownloadCoordinator(runtime); const value = plan([range("a", "a", [9, 2])]);
    try {
      await coordinator.start(value, jobsFor(value));
      await until(() => expect(current(coordinator, "a").phase).toBe("completed"));
      expect(runtime.events).toEqual(["server:9", "settle:a:9", "server:2", "settle:a:2"]);
      expect(profiles).not.toHaveBeenCalled();
      expect(runtime.tasks.size).toBe(0); expect(runtime.native.size).toBe(0);
      expect(runtime.storedChapterFailures.has(9)).toBe(false);
      expect(runtime.storedChapterFailures.has(99)).toBe(true);
      expect(runtime.issues).toEqual([]);
    } finally { await coordinator.cancelPlan("plan"); }
  });

  it("uses the source only for a confirmed server miss in a mixed range", async () => {
    const runtime = new Runtime();
    runtime.tryServerChapter = vi.fn(async job => { runtime.events.push(`server:${job.id}`); return job.id !== 2; });
    const coordinator = new VpnDownloadCoordinator(runtime); const value = plan();
    try {
      await coordinator.start(value, jobsFor(value));
      await until(() => expect(runtime.task("a")?.[1].job.id).toBe(2));
      expect(runtime.events.slice(0, 3)).toEqual(["server:9", "settle:a:9", "server:2"]);
      runtime.succeed("a");
      await until(() => expect(current(coordinator, "a").phase).toBe("completed"));
      expect([...runtime.tasks.values()].map(task => task.job.id)).toEqual([2]);
      expect(runtime.events.filter(event => event.startsWith("server:"))).toEqual(["server:9", "server:2", "server:7"]);
      expect(runtime.issues).toEqual([]);
    } finally { await coordinator.cancelPlan("plan"); }
  });

  it("pauses a server error without connecting, verifying or excluding a source profile", async () => {
    const runtime = new Runtime();
    const failure = Object.assign(new Error("Content server unavailable"), { code: "content-server-request-failed", status: 503 });
    runtime.tryServerChapter = vi.fn(async () => { throw failure; });
    const coordinator = new VpnDownloadCoordinator(runtime); const value = plan([range("a", "a", [9])]);
    try {
      await coordinator.start(value, jobsFor(value));
      await until(() => expect(current(coordinator, "a").pauseReason).toBe("chapter-failed"));
      expect(current(coordinator, "a").checkpoint).toBe(0);
      expect(runtime.events.some(event => event.startsWith("connect:"))).toBe(false);
      expect(runtime.tasks.size).toBe(0); expect(runtime.verifications).toEqual([]); expect(runtime.issues).toEqual([]);
      expect(runtime.chapterFailures).toEqual([{ chapterId: 9, error: failure }]);
    } finally { await coordinator.cancelPlan("plan"); }
  });

  it("aborts a paused server transfer and resumes with a new check without a stale checkpoint", async () => {
    const runtime = new Runtime(); const pending = deferred<boolean>(); let signal!: AbortSignal;
    const server = vi.fn().mockImplementationOnce(async (_job: ChapterDownloadJob, nextSignal: AbortSignal) => {
      signal = nextSignal;
      signal.addEventListener("abort", () => pending.reject(new DOMException("Cancelled", "AbortError")), { once: true });
      return pending.promise;
    }).mockResolvedValue(true);
    runtime.tryServerChapter = server;
    const coordinator = new VpnDownloadCoordinator(runtime); const value = plan([range("a", "a", [9])]);
    try {
      await coordinator.start(value, jobsFor(value));
      await until(() => expect(server).toHaveBeenCalledOnce());
      await coordinator.pauseRange("plan", "a");
      expect(signal.aborted).toBe(true); expect(current(coordinator, "a").checkpoint).toBe(0);
      expect(runtime.tasks.size).toBe(0); expect(runtime.chapterFailures).toEqual([]);
      await coordinator.resumeRange("plan", "a");
      await until(() => expect(current(coordinator, "a").phase).toBe("completed"));
      expect(server).toHaveBeenCalledTimes(2); expect(runtime.native.size).toBe(0);
    } finally { await coordinator.cancelPlan("plan"); }
  });

  it("checks once while the source browser is busy and waits to use the source after a miss", async () => {
    const runtime = new Runtime(); runtime.switchAllowed = false;
    runtime.tryServerChapter = vi.fn(async () => false);
    const coordinator = new VpnDownloadCoordinator(runtime); const value = plan([range("a", "a", [9])]);
    try {
      await coordinator.start(value, jobsFor(value));
      await until(() => expect(runtime.tryServerChapter).toHaveBeenCalledOnce());
      coordinator.browserActivityChanged();
      await Promise.resolve(); await Promise.resolve();
      expect(runtime.tryServerChapter).toHaveBeenCalledOnce(); expect(runtime.tasks.size).toBe(0);
      runtime.switchAllowed = true; coordinator.browserActivityChanged();
      await until(() => expect(runtime.task("a")?.[1].job.id).toBe(9));
      runtime.succeed("a");
      await until(() => expect(current(coordinator, "a").phase).toBe("completed"));
    } finally { await coordinator.cancelPlan("plan"); }
  });

  it("keeps all parallel VPN worker slots active while workerLimit content server ranges are syncing", async () => {
    const runtime = new Runtime();
    runtime.profiles = [profile("a"), profile("b"), profile("c"), profile("d")];
    const serverGates = new Map<number, ReturnType<typeof deferred<boolean>>>();
    const serverRanges = new Set(["s1", "s2", "s3", "s4"]);
    runtime.tryServerChapter = vi.fn(async (job, _signal, onPhase) => {
      if (!serverRanges.has(job.vpnRangeId!)) return false;
      onPhase?.("server-download");
      const gate = deferred<boolean>();
      serverGates.set(job.id, gate);
      return gate.promise;
    });

    const coordinator = new VpnDownloadCoordinator(runtime);
    coordinator.setWorkerLimit(4);
    const serverPlan = {
      ...plan([
        { ...range("s1", "a", [101, 102]), profileId: null, profileHash: null },
        { ...range("s2", "a", [103, 104]), profileId: null, profileHash: null },
        { ...range("s3", "a", [105, 106]), profileId: null, profileHash: null },
        { ...range("s4", "a", [107, 108]), profileId: null, profileHash: null },
      ], "plan-server"),
      createdAt: 1,
      novelId: 101,
    };
    const vpnPlan = {
      ...plan([
        { ...range("v1", "a", [201]), profileId: null, profileHash: null },
        { ...range("v2", "a", [202]), profileId: null, profileHash: null },
        { ...range("v3", "a", [203]), profileId: null, profileHash: null },
        { ...range("v4", "a", [204]), profileId: null, profileHash: null },
      ], "plan-vpn"),
      createdAt: 2,
      novelId: 102,
    };

    try {
      await coordinator.start(serverPlan, jobsFor(serverPlan));
      await coordinator.start(vpnPlan, jobsFor(vpnPlan));

      await until(() => {
        expect(serverGates.size).toBe(4);
        for (const id of ["s1", "s2", "s3", "s4"]) {
          expect(current(coordinator, id)).toMatchObject({ phase: "running", pauseReason: null, profileId: null, generation: 0 });
        }
        for (const id of ["v1", "v2", "v3", "v4"]) {
          expect(runtime.task(id)?.[1].job.id).toBeDefined();
          expect(current(coordinator, id).phase).toBe("running");
        }
      });

      expect(runtime.native.size).toBe(4);
      expect(new Set(["v1", "v2", "v3", "v4"].map(id => current(coordinator, id).profileId))).toEqual(new Set(["a", "b", "c", "d"]));
      expect(hasActiveVpnDownloads(coordinator.getPlans())).toBe(true);

      for (const id of ["v1", "v2", "v3", "v4"]) runtime.succeed(id);
      await until(() => {
        for (const id of ["v1", "v2", "v3", "v4"]) expect(current(coordinator, id).phase).toBe("completed");
      });
      expect(runtime.native.size).toBe(0);

      for (const id of [101, 103, 105, 107]) serverGates.get(id)!.resolve(true);
      await until(() => {
        for (const id of [102, 104, 106, 108]) expect(serverGates.has(id)).toBe(true);
      });
      for (const id of [102, 104, 106, 108]) serverGates.get(id)!.resolve(true);
      await until(() => {
        for (const id of ["s1", "s2", "s3", "s4"]) expect(current(coordinator, id).phase).toBe("completed");
      });
    } finally {
      for (const gate of serverGates.values()) gate.resolve(true);
      await coordinator.stopAutomatic();
    }
  });

  it("discovers fresh VPN ranges behind excess server-backed ranges without starving VPN slots or exceeding server concurrency", async () => {
    const runtime = new Runtime();
    runtime.profiles = [profile("a"), profile("b"), profile("c")];
    const serverGates = new Map<number, ReturnType<typeof deferred<boolean>>>();
    const serverRanges = new Set(["s1", "s2", "s3", "s4"]);
    runtime.tryServerChapter = vi.fn(async (job, _signal, onPhase) => {
      if (!serverRanges.has(job.vpnRangeId!)) return false;
      onPhase?.("server-download");
      if (job.vpnRangeId === "s4" && job.id === 107) return true;
      const gate = deferred<boolean>();
      serverGates.set(job.id, gate);
      return gate.promise;
    });

    const coordinator = new VpnDownloadCoordinator(runtime);
    coordinator.setWorkerLimit(3);
    const serverPlan = {
      ...plan([
        { ...range("s1", "a", [101, 102]), profileId: null, profileHash: null },
        { ...range("s2", "a", [103, 104]), profileId: null, profileHash: null },
        { ...range("s3", "a", [105, 106]), profileId: null, profileHash: null },
        { ...range("s4", "a", [107, 108]), profileId: null, profileHash: null },
      ], "plan-server"),
      createdAt: 1,
      novelId: 201,
    };
    const vpnPlan = {
      ...plan([
        { ...range("v1", "a", [201]), profileId: null, profileHash: null },
        { ...range("v2", "a", [202]), profileId: null, profileHash: null },
        { ...range("v3", "a", [203]), profileId: null, profileHash: null },
      ], "plan-vpn"),
      createdAt: 2,
      novelId: 202,
    };

    try {
      await coordinator.start(serverPlan, jobsFor(serverPlan));
      await coordinator.start(vpnPlan, jobsFor(vpnPlan));

      await until(() => {
        for (const id of ["v1", "v2", "v3"]) expect(runtime.task(id)?.[1].job.id).toBeDefined();
      });

      // s4 probed one chapter, reverted to waiting (paused) because serverBudget is full, and did not block v1..v3.
      expect(current(coordinator, "s4")).toMatchObject({ checkpoint: 1, phase: "paused", pauseReason: null });
      expect(serverGates.has(108)).toBe(false);
      expect(runtime.native.size).toBe(3);

      // Once s1 completes, s4 claims the freed serverBudget slot and finishes chapter 108.
      serverGates.get(101)!.resolve(true);
      await until(() => expect(serverGates.has(102)).toBe(true));
      serverGates.get(102)!.resolve(true);
      await until(() => {
        expect(current(coordinator, "s1").phase).toBe("completed");
        expect(serverGates.has(108)).toBe(true);
        expect(current(coordinator, "s4").phase).toBe("running");
      });

      serverGates.get(108)!.resolve(true);
      for (const id of [103, 105]) serverGates.get(id)!.resolve(true);
      await until(() => {
        expect(serverGates.has(104)).toBe(true);
        expect(serverGates.has(106)).toBe(true);
      });
      serverGates.get(104)!.resolve(true);
      serverGates.get(106)!.resolve(true);
      for (const id of ["v1", "v2", "v3"]) runtime.succeed(id);
      await until(() => {
        for (const id of ["s1", "s2", "s3", "s4", "v1", "v2", "v3"]) {
          expect(current(coordinator, id).phase).toBe("completed");
        }
      });
    } finally {
      for (const gate of serverGates.values()) gate.resolve(true);
      await coordinator.stopAutomatic();
    }
  });

  it("respects workerLimit and single-plan slot cap when server misses transition to VPN downloads", async () => {
    const runtime = new Runtime();
    runtime.profiles = [profile("a"), profile("b"), profile("c"), profile("d")];
    let peakNative = 0;
    const origConnect = runtime.connectWorker.bind(runtime);
    runtime.connectWorker = async (worker, value, signal) => {
      const outcome = await origConnect(worker, value, signal);
      peakNative = Math.max(peakNative, runtime.native.size);
      return outcome;
    };
    runtime.tryServerChapter = vi.fn(async () => false);

    const coordinator = new VpnDownloadCoordinator(runtime);
    coordinator.setWorkerLimit(2);
    const singlePlan = {
      ...plan([
        { ...range("p1-a", "a", [1]), profileId: null, profileHash: null },
        { ...range("p1-b", "a", [2]), profileId: null, profileHash: null },
      ], "plan-single"),
      mode: "single" as const,
      createdAt: 1,
      novelId: 301,
    };
    const otherPlan = {
      ...plan([
        { ...range("p2-a", "a", [3]), profileId: null, profileHash: null },
        { ...range("p2-b", "a", [4]), profileId: null, profileHash: null },
      ], "plan-other"),
      mode: "parallel" as const,
      createdAt: 2,
      novelId: 302,
    };

    try {
      await coordinator.start(singlePlan, jobsFor(singlePlan));
      await coordinator.start(otherPlan, jobsFor(otherPlan));

      await until(() => {
        expect(runtime.task("p1-a")?.[1].job.id).toBe(1);
        expect(runtime.task("p2-a")?.[1].job.id).toBe(3);
      });
      expect(runtime.native.size).toBe(2);
      expect(peakNative).toBeLessThanOrEqual(2);
      expect(runtime.task("p1-b")).toBeUndefined();
      expect(current(coordinator, "p1-b")).toMatchObject({ phase: "paused", pauseReason: null });
      expect(current(coordinator, "p2-b")).toMatchObject({ phase: "paused", pauseReason: null });

      runtime.succeed("p1-a");
      await until(() => {
        expect(current(coordinator, "p1-a").phase).toBe("completed");
        expect(runtime.task("p1-b")?.[1].job.id).toBe(2);
      });
      expect(runtime.native.size).toBe(2);

      runtime.succeed("p2-a");
      await until(() => {
        expect(current(coordinator, "p2-a").phase).toBe("completed");
        expect(runtime.task("p2-b")?.[1].job.id).toBe(4);
      });
      runtime.succeed("p1-b");
      runtime.succeed("p2-b");
      await until(() => {
        expect(current(coordinator, "p1-b").phase).toBe("completed");
        expect(current(coordinator, "p2-b").phase).toBe("completed");
      });
      expect(peakNative).toBe(2);
    } finally {
      await coordinator.stopAutomatic();
    }
  });

  it("reverts running phase on server-download fallback miss while foreground browser blocks VPN switching", async () => {
    const runtime = new Runtime();
    runtime.switchAllowed = false;
    const transfer = deferred<boolean>();
    runtime.tryServerChapter = vi.fn(async (_job, _signal, onPhase) => {
      onPhase?.("server-lookup");
      onPhase?.("server-download");
      return transfer.promise;
    });

    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan([{ ...range("a", "a", [9]), profileId: "a", profileHash: "hash-a" }]);
    try {
      await coordinator.start(value, jobsFor(value));
      await until(() => expect(current(coordinator, "a")).toMatchObject({
        phase: "running", pauseReason: null, profileId: null, profileHash: null,
      }));
      expect(hasActiveVpnDownloads(coordinator.getPlans())).toBe(true);

      // Simulate a recoverable transfer fallback to source while foreground browser owns the shared route.
      transfer.resolve(false);
      await until(() => expect(current(coordinator, "a")).toMatchObject({ phase: "paused", pauseReason: null }));
      expect(hasActiveVpnDownloads(coordinator.getPlans())).toBe(false);
      expect(runtime.tasks.size).toBe(0);
      expect(runtime.native.size).toBe(0);

      runtime.switchAllowed = true;
      coordinator.browserActivityChanged();
      await until(() => expect(runtime.task("a")?.[1].job.id).toBe(9));
      expect(runtime.tryServerChapter).toHaveBeenCalledOnce();
      runtime.succeed("a");
      await until(() => expect(current(coordinator, "a").phase).toBe("completed"));
    } finally {
      transfer.resolve(false);
      await coordinator.stopAutomatic();
    }
  });

  it("surfaces running phase during server sync, handles pause and restore recovery, and honors lowered workerLimit", async () => {
    const runtime = new Runtime();
    const gates = new Map<number, ReturnType<typeof deferred<boolean>>>();
    runtime.tryServerChapter = vi.fn(async (job, signal, onPhase) => {
      onPhase?.("server-download");
      const gate = deferred<boolean>();
      gates.set(job.id, gate);
      signal.addEventListener("abort", () => gate.reject(new DOMException("Cancelled", "AbortError")), { once: true });
      return gate.promise;
    });

    const coordinator = new VpnDownloadCoordinator(runtime);
    coordinator.setWorkerLimit(2);
    const value = plan([
      { ...range("s1", "a", [1, 2, 3]), profileId: null, profileHash: null },
      { ...range("s2", "a", [4, 5]), profileId: null, profileHash: null },
    ]);

    let crashedSnapshot!: VpnDownloadPlan;
    try {
      await coordinator.start(value, jobsFor(value));
      await until(() => {
        expect(current(coordinator, "s1")).toMatchObject({ phase: "running", pauseReason: null, profileId: null });
        expect(current(coordinator, "s2")).toMatchObject({ phase: "running", pauseReason: null, profileId: null });
      });
      expect(hasActiveVpnDownloads(coordinator.getPlans())).toBe(true);

      // Lower workerLimit to 1 while both server sync ranges are active; s2 yields to paused after settling ch 4.
      coordinator.setWorkerLimit(1);
      gates.get(4)!.resolve(true);
      await until(() => expect(current(coordinator, "s2")).toMatchObject({ checkpoint: 1, phase: "paused", pauseReason: null }));
      expect(gates.has(5)).toBe(false);
      expect(current(coordinator, "s1").phase).toBe("running");

      // Advance s1 chapter 1 so DB records checkpoint 1 with phase "running", then pause s2 explicitly and snapshot crash state.
      gates.get(1)!.resolve(true);
      await until(() => expect(gates.has(2)).toBe(true));
      expect(runtime.stored.get("plan")!.ranges[0]).toMatchObject({ checkpoint: 1, phase: "running", profileId: null, generation: 0 });
      await coordinator.pauseRange("plan", "s2");
      expect(current(coordinator, "s2")).toMatchObject({ phase: "paused", userPaused: true, pauseReason: "user-paused" });
      crashedSnapshot = copy(runtime.stored.get("plan")!);
    } finally {
      await coordinator.stopAutomatic();
    }

    // Simulate process restart from persisted state without emitting onPhase.
    const restoredRuntime = new Runtime();
    const restoredGates = new Map<number, ReturnType<typeof deferred<boolean>>>();
    restoredRuntime.tryServerChapter = vi.fn(async (job, signal) => {
      const gate = deferred<boolean>();
      restoredGates.set(job.id, gate);
      signal.addEventListener("abort", () => gate.reject(new DOMException("Cancelled", "AbortError")), { once: true });
      return gate.promise;
    });
    restoredRuntime.seed(crashedSnapshot);

    const restored = new VpnDownloadCoordinator(restoredRuntime);
    restored.setWorkerLimit(2);
    try {
      await restored.restore();
      expect(current(restored, "s1")).toMatchObject({ checkpoint: 1, phase: "paused", pauseReason: "interrupted", userPaused: false });
      expect(current(restored, "s2")).toMatchObject({ checkpoint: 1, phase: "paused", pauseReason: "user-paused", userPaused: true });
      expect(hasActiveVpnDownloads(restored.getPlans())).toBe(false);

      // Even when a runtime does not emit onPhase, settling chapter 2 marks s1 running for chapter 3.
      await restored.resumeRange("plan", "s1");
      await until(() => expect(restoredGates.has(2)).toBe(true));
      restoredGates.get(2)!.resolve(true);
      await until(() => {
        expect(restoredGates.has(3)).toBe(true);
        expect(current(restored, "s1")).toMatchObject({ checkpoint: 2, phase: "running", pauseReason: null });
      });
      restoredGates.get(3)!.resolve(true);
      await until(() => expect(current(restored, "s1").phase).toBe("completed"));
    } finally {
      await restored.stopAutomatic();
    }
  });

  it("dispatches already-missed VPN ranges immediately while server ranges hold all serverBudget slots without onPhase", async () => {
    const runtime = new Runtime();
    runtime.profiles = [profile("a"), profile("b")];
    runtime.switchAllowed = false;
    const serverGates = new Map<number, ReturnType<typeof deferred<boolean>>>();
    runtime.tryServerChapter = vi.fn(async job => {
      if (job.vpnRangeId!.startsWith("v")) return false;
      const gate = deferred<boolean>();
      serverGates.set(job.id, gate);
      return gate.promise;
    });

    const coordinator = new VpnDownloadCoordinator(runtime);
    coordinator.setWorkerLimit(2);
    const vpnPlan = {
      ...plan([
        { ...range("v1", "a", [10]), profileId: null, profileHash: null },
        { ...range("v2", "a", [11]), profileId: null, profileHash: null },
      ], "plan-vpn-first"),
      createdAt: 1,
      novelId: 401,
    };
    const serverPlan = {
      ...plan([
        { ...range("s1", "a", [20]), profileId: null, profileHash: null },
        { ...range("s2", "a", [21]), profileId: null, profileHash: null },
      ], "plan-server-second"),
      createdAt: 2,
      novelId: 402,
    };

    try {
      await coordinator.start(vpnPlan, jobsFor(vpnPlan));
      await until(() => expect(runtime.tryServerChapter).toHaveBeenCalledTimes(2));
      expect(runtime.tasks.size).toBe(0);

      // Start workerLimit server ranges that stay in-flight without emitting onPhase.
      await coordinator.start(serverPlan, jobsFor(serverPlan));
      await until(() => expect(serverGates.size).toBe(2));

      // Releasing the foreground browser immediately dispatches both already-missed VPN ranges.
      runtime.switchAllowed = true;
      coordinator.browserActivityChanged();
      await until(() => {
        expect(runtime.task("v1")?.[1].job.id).toBe(10);
        expect(runtime.task("v2")?.[1].job.id).toBe(11);
      });
      expect(runtime.native.size).toBe(2);

      runtime.succeed("v1");
      runtime.succeed("v2");
      serverGates.get(20)!.resolve(true);
      serverGates.get(21)!.resolve(true);
      await until(() => {
        for (const id of ["v1", "v2", "s1", "s2"]) expect(current(coordinator, id).phase).toBe("completed");
      });
    } finally {
      for (const gate of serverGates.values()) gate.resolve(true);
      await coordinator.stopAutomatic();
    }
  });

  it("defers server-missed ranges in an empty discovery batch without stalling unaffected batches", async () => {
    const runtime = new Runtime();
    runtime.profiles = [profile("a")];
    const probeGate = deferred<boolean>();
    runtime.findProfileCandidates = async () => [{ candidateId: "cand-1", ip: "203.0.113.40", score: 5 }];
    runtime.test = async () => probeGate.promise;
    const listProfiles = vi.spyOn(runtime, "listProfiles");
    const serverCheckGate = deferred<boolean>();
    runtime.tryServerChapter = vi.fn(async job => {
      if (job.vpnRangeId === "b1-miss") return serverCheckGate.promise;
      return false;
    });

    const batch1 = {
      ...plan([
        { ...range("b1-first", "a", [1]), profileId: null, profileHash: null },
        { ...range("b1-miss", "a", [2]), profileId: null, profileHash: null },
      ], "plan-b1"),
      batchId: "batch-empty",
      createdAt: 1,
      novelId: 501,
    };
    const batch2 = {
      ...plan([{ ...range("b2-ok", "a", [3]), profileId: null, profileHash: null }], "plan-b2"),
      batchId: "batch-healthy",
      createdAt: 2,
      novelId: 502,
    };
    runtime.issues.push({
      batchId: "batch-empty",
      ip: profile("a").ip,
      profileId: "a",
      profileHash: profile("a").hash,
      planId: "plan-b1",
      rangeId: "b1-first",
      generation: 1,
      cause: "captcha",
      recordedAt: 100,
      excluded: true,
      revision: 1,
    });

    const coordinator = new VpnDownloadCoordinator(runtime);
    coordinator.setWorkerLimit(2);
    try {
      await coordinator.start(batch1, jobsFor(batch1));
      await until(() => expect(runtime.tested).toEqual(["cand-1"]));
      const callsBeforeMiss = listProfiles.mock.calls.length;

      // b1-miss hits a server miss while batch-empty is in activeDiscovery.emptyBatches: must not call listProfiles.
      serverCheckGate.resolve(false);
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(listProfiles.mock.calls.length).toBe(callsBeforeMiss);

      // An unaffected batch can still use profile("a") on the remaining VPN slot concurrently with discovery.
      await coordinator.start(batch2, jobsFor(batch2));
      await until(() => expect(runtime.task("b2-ok")?.[1].job.id).toBe(3));
      runtime.succeed("b2-ok");
      await until(() => expect(current(coordinator, "b2-ok").phase).toBe("completed"));

      probeGate.resolve(false);
      await until(() => {
        expect(current(coordinator, "b1-first").pauseReason).toBe("profiles-exhausted");
        expect(current(coordinator, "b1-miss").pauseReason).toBe("profiles-exhausted");
      });
    } finally {
      serverCheckGate.resolve(false);
      probeGate.resolve(false);
      await coordinator.stopAutomatic();
    }
  });
});


it("does not skip a server transfer 404 after a VPN worker rechecks the server", async () => {
  const runtime = new Runtime(); runtime.tryServerChapter = async () => false;
  const coordinator = new VpnDownloadCoordinator(runtime); const value = plan([range("a", "a", [9])]);
  try {
    await coordinator.start(value, jobsFor(value));
    await until(() => expect(runtime.task("a")?.[1].job.id).toBe(9));
    const [, task] = runtime.task("a");
    task.result.reject(Object.assign(new Error("Content server request failed (404)."), { code: "content-server-request-failed", status: 404 }));
    task.cleanup.resolve(undefined);
    await until(() => expect(current(coordinator, "a").pauseReason).toBe("chapter-failed"));
    expect(current(coordinator, "a").checkpoint).toBe(0);
    expect(runtime.events.some(event => event.startsWith("settle:"))).toBe(false);
    expect(runtime.issues).toEqual([]);
  } finally { await coordinator.cancelPlan("plan"); }
});

describe("source-wide stops and recovery policy refresh", () => {
  it.each([
    ["raw site-move timeout", () => new Error("webview_extract: timeout after 35000ms; the page moved to https://new.example.test, outside the source site https://old.example.test")],
    ["transport-wrapped site-move timeout", () => new PluginVpnTransportError({
      routeGeneration: 1,
      requestId: 1,
      host: "old.example.test",
      port: 443,
      kind: "tcp",
      message: "timed out waiting for response",
    }, new Error("webview_extract: timeout after 35000ms; the page moved to https://new.example.test, outside the source site https://old.example.test"))],
  ])("stops only the affected source on %s without excluding VPN profiles", async (_label, makeError) => {
    const runtime = new Runtime();
    const coordinator = new VpnDownloadCoordinator(runtime);
    const planA1 = {
      ...plan([
        range("a1", "a", [1, 2]),
        range("a2", "b", [3, 4]),
        { ...range("a-user", "c", [5]), userPaused: true, pauseReason: "user-paused" },
        { ...range("a-failed", "d", [6]), pauseReason: "chapter-failed" },
      ], "plan-a1"),
      pluginId: "source-a",
      novelId: 10,
    };
    const planA2 = { ...plan([range("a3", "a", [7, 8])], "plan-a2"), pluginId: "source-a", novelId: 11 };
    const planB = { ...plan([range("b1", "a", [9])], "plan-b"), pluginId: "source-b", novelId: 12 };
    const lateA = { ...plan([range("a4", "a", [10])], "plan-a3"), pluginId: "source-a", novelId: 13 };
    try {
      await coordinator.start(planA1, jobsFor(planA1));
      await coordinator.start(planA2, jobsFor(planA2));
      await coordinator.start(planB, jobsFor(planB));
      await until(() => expect(runtime.task("a1")?.[1].job.id).toBe(1));

      const [, task] = runtime.task("a1");
      task.result.reject(makeError());
      task.cleanup.resolve(undefined);

      await until(() => {
        expect(current(coordinator, "a1").pauseReason).toBe("source-site-moved");
        expect(current(coordinator, "a2").pauseReason).toBe("source-site-moved");
        expect(current(coordinator, "a3").pauseReason).toBe("source-site-moved");
      });

      // Sibling user-paused and already failure-held ranges keep their existing pause reasons.
      expect(current(coordinator, "a-user")).toMatchObject({ phase: "paused", userPaused: true, pauseReason: "user-paused" });
      expect(current(coordinator, "a-failed")).toMatchObject({ phase: "paused", pauseReason: "chapter-failed" });

      // VPN profiles stay completely healthy and unexcluded.
      expect(runtime.issues).toEqual([]);
      expect(current(coordinator, "a1").attemptedProfileIds).toEqual([]);
      expect(runtime.notices.at(-1)).toMatchObject({ planId: "plan-a1", rangeId: "a1", reason: "source-site-moved" });

      // Plans for other sources continue using the healthy VPN profiles.
      await until(() => expect(runtime.task("b1")?.[1].job.id).toBe(9));
      runtime.succeed("b1");
      await until(() => expect(current(coordinator, "b1").phase).toBe("completed"));

      // A newly enrolled plan for the stopped source starts paused instead of retrying the dead origin.
      await coordinator.start(lateA, jobsFor(lateA));
      expect(current(coordinator, "a4")).toMatchObject({ phase: "paused", pauseReason: "source-site-moved", userPaused: false });

      // Stop/restore preserves the source-site-moved hold until the user explicitly resumes.
      await coordinator.stopAutomatic();
      expect(current(coordinator, "a1").pauseReason).toBe("source-site-moved");
      const restored = new VpnDownloadCoordinator(runtime);
      await restored.restore();
      expect(current(restored, "a1").pauseReason).toBe("source-site-moved");
      expect(current(restored, "a3").pauseReason).toBe("source-site-moved");

      // Explicit resume clears the source stop and allows the resumed range to complete.
      await restored.resumeRange("plan-a1", "a1");
      await until(() => expect(runtime.task("a1", 1)?.[1].job.id).toBe(1));
      runtime.succeed("a1", 1);
      await until(() => expect(runtime.task("a1", 2)?.[1].job.id).toBe(2));
      runtime.succeed("a1", 2);
      await until(() => expect(current(restored, "a1").phase).toBe("completed"));
      // Unresumed sibling ranges stay held until explicitly resumed.
      expect(current(restored, "a2").pauseReason).toBe("source-site-moved");
    } finally {
      await Promise.allSettled(["plan-a1", "plan-a2", "plan-a3", "plan-b"].map(id => coordinator.cancelPlan(id)));
    }
  });

  it("releases a source-site-moved stop once all stopped ranges for that source are cancelled", async () => {
    const runtime = new Runtime();
    const coordinator = new VpnDownloadCoordinator(runtime);
    const first = { ...plan([range("a1", "a", [1])], "plan-a1"), pluginId: "source-a", novelId: 10 };
    const next = { ...plan([range("a2", "a", [2])], "plan-a2"), pluginId: "source-a", novelId: 11 };
    try {
      await coordinator.start(first, jobsFor(first));
      await until(() => expect(runtime.task("a1")?.[1].job.id).toBe(1));
      const [, task] = runtime.task("a1");
      task.result.reject(new Error("webview_extract: timeout after 35000ms; the page moved to https://new.example.test, outside the source site https://old.example.test"));
      task.cleanup.resolve(undefined);
      await until(() => expect(current(coordinator, "a1").pauseReason).toBe("source-site-moved"));

      await coordinator.cancelPlan("plan-a1");
      await coordinator.start(next, jobsFor(next));
      await until(() => expect(runtime.task("a2")?.[1].job.id).toBe(2));
      runtime.succeed("a2");
      await until(() => expect(current(coordinator, "a2").phase).toBe("completed"));
    } finally {
      await Promise.allSettled(["plan-a1", "plan-a2"].map(id => coordinator.cancelPlan(id)));
    }
  });

  it.each([
    ["raw content-rejected error", () => new Error("content-rejected: Captured chapter content contains text the plugin rejects.")],
    ["recovery-held content-rejected error", () => new DownloadRecoveryHoldError(
      "Recovery paused after retry budget.",
      new Error("content-rejected: Captured chapter content contains text the plugin rejects."),
    )],
  ])("stops the affected source on %s instead of cascading chapter-failed across sibling ranges", async (_label, makeError) => {
    const runtime = new Runtime();
    const coordinator = new VpnDownloadCoordinator(runtime);
    const planA1 = { ...plan([range("a1", "a", [1, 2]), range("a2", "b", [3, 4])], "plan-a1"), pluginId: "source-a", novelId: 10 };
    const planA2 = { ...plan([range("a3", "c", [5, 6])], "plan-a2"), pluginId: "source-a", novelId: 11 };
    const planB = { ...plan([range("b1", "a", [7])], "plan-b"), pluginId: "source-b", novelId: 12 };
    try {
      await coordinator.start(planA1, jobsFor(planA1));
      await coordinator.start(planA2, jobsFor(planA2));
      await coordinator.start(planB, jobsFor(planB));
      await until(() => expect(runtime.task("a1")?.[1].job.id).toBe(1));

      const [, task] = runtime.task("a1");
      task.result.reject(makeError());
      task.cleanup.resolve(undefined);

      await until(() => {
        expect(current(coordinator, "a1").pauseReason).toBe("content-rejected");
        expect(current(coordinator, "a2").pauseReason).toBe("content-rejected");
        expect(current(coordinator, "a3").pauseReason).toBe("content-rejected");
      });
      // Sibling ranges never ran and were never marked chapter-failed.
      expect(runtime.chapterFailures.map(item => item.chapterId)).toEqual([1]);
      expect(runtime.issues).toEqual([]);
      expect(runtime.notices.at(-1)).toMatchObject({ planId: "plan-a1", rangeId: "a1", reason: "content-rejected" });

      // Other sources keep running normally.
      await until(() => expect(runtime.task("b1")?.[1].job.id).toBe(7));
      runtime.succeed("b1");
      await until(() => expect(current(coordinator, "b1").phase).toBe("completed"));
    } finally {
      await Promise.allSettled(["plan-a1", "plan-a2", "plan-b"].map(id => coordinator.cancelPlan(id)));
    }
  });

  it("allows recovery profile rotation before stopping the source on a held content-rejected failure", async () => {
    const runtime = new Runtime();
    const coordinator = new VpnDownloadCoordinator(runtime);
    const planA1 = { ...plan([range("a1", "a", [1])], "plan-a1"), pluginId: "source-a", novelId: 10 };
    const planA2 = { ...plan([range("a2", "b", [2])], "plan-a2"), pluginId: "source-a", novelId: 11 };
    try {
      await coordinator.start(planA1, jobsFor(planA1));
      await until(() => expect(runtime.task("a1")?.[1].job.id).toBe(1));

      // First attempt asks recovery to rotate to the next unused VPN profile.
      const [, firstAttempt] = runtime.task("a1", 0);
      firstAttempt.result.reject(new DownloadRecoveryNextProfileError("chapter:1", ["a"]));
      firstAttempt.cleanup.resolve(undefined);

      await until(() => expect(runtime.task("a1", 1)?.[1].job.id).toBe(1));
      expect(current(coordinator, "a1").profileId).toBe("b");
      // Queue another range for the same source while the rotated attempt is in flight.
      await coordinator.start(planA2, jobsFor(planA2));

      // Second attempt exhausts recovery and holds with content-rejected.
      const [, secondAttempt] = runtime.task("a1", 1);
      secondAttempt.result.reject(new DownloadRecoveryHoldError(
        "Recovery paused after profile budget.",
        new Error("content-rejected: Captured chapter content contains text the plugin rejects."),
      ));
      secondAttempt.cleanup.resolve(undefined);

      await until(() => {
        expect(current(coordinator, "a1").pauseReason).toBe("content-rejected");
        expect(current(coordinator, "a2").pauseReason).toBe("content-rejected");
      });
      expect(runtime.chapterFailures.map(item => item.chapterId)).toEqual([1]);
      expect(runtime.issues).toEqual([]);
    } finally {
      await Promise.allSettled(["plan-a1", "plan-a2"].map(id => coordinator.cancelPlan(id)));
    }
  });

  it("refreshes recovery on explicit range, work, and reallow resumes without refreshing on automatic profilesChanged", async () => {
    const runtime = new Runtime();
    const resumedBatches: { id: number; pluginId: string }[][] = [];
    runtime.resumeRecovery = vi.fn((jobs: readonly Pick<ChapterDownloadJob, "id" | "pluginId">[]) => {
      resumedBatches.push(jobs.map(({ id, pluginId }) => ({ id, pluginId })));
    });
    const loadJobsSpy = vi.spyOn(runtime, "loadJobs");
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = { ...plan([range("a", "a", [1, 2]), range("b", "b", [3])], "plan-a"), pluginId: "source-a", novelId: 10 };
    try {
      await coordinator.start(value, jobsFor(value));
      await until(() => expect(runtime.task("a")?.[1].job.id).toBe(1));

      // Automatic stop -> explicit resumeRange refreshes recovery synchronously without calling loadJobs.
      await coordinator.stopAutomatic();
      expect(current(coordinator, "a").pauseReason).toBe("automatic-off");
      loadJobsSpy.mockClear();
      await coordinator.resumeRange("plan-a", "a");
      expect(resumedBatches).toEqual([[{ id: 1, pluginId: "source-a" }, { id: 2, pluginId: "source-a" }]]);
      expect(loadJobsSpy).not.toHaveBeenCalled();

      // Pause work -> resumeWork batches all resumed ranges into a single resumeRecovery call.
      resumedBatches.length = 0;
      await coordinator.pauseWork("source-a", 10);
      await coordinator.resumeWork("source-a", 10, () => true);
      expect(resumedBatches).toEqual([[
        { id: 1, pluginId: "source-a" },
        { id: 2, pluginId: "source-a" },
        { id: 3, pluginId: "source-a" },
      ]]);

      // Exhaust all profiles so both ranges pause with profiles-exhausted.
      runtime.profiles = [profile("a")];
      await coordinator.stopAutomatic();
      const restored = new VpnDownloadCoordinator(runtime);
      const saved = runtime.stored.get("plan-a")!;
      for (const item of saved.ranges) {
        item.phase = "paused";
        item.userPaused = false;
        item.pauseReason = "profiles-exhausted";
      }
      await runtime.recordProfileIssue({
        batchId: saved.batchId,
        planId: saved.id,
        rangeId: "a",
        generation: 1,
        profileId: profile("a").id,
        profileHash: profile("a").hash,
        ip: profile("a").ip,
        cause: "page-unresponsive",
      });
      await restored.restore();
      // Preserve profiles-exhausted pause state (restore marks non-failure pauses interrupted; simulate live exhausted state).
      await restored.resumeRange("plan-a", "a", { resumeRecovery: false });
      await restored.resumeRange("plan-a", "b", { resumeRecovery: false });
      await until(() => {
        expect(current(restored, "a").pauseReason).toBe("profiles-exhausted");
        expect(current(restored, "b").pauseReason).toBe("profiles-exhausted");
      });

      // Automatic profilesChanged() does NOT refresh recovery policies.
      resumedBatches.length = 0;
      runtime.profiles = [profile("a"), profile("b")];
      await restored.profilesChanged();
      expect(resumedBatches).toEqual([]);

      // Re-exhaust both ranges on profile("a") and test explicit reallowProfile().
      await restored.stopAutomatic();
      runtime.profiles = [profile("a")];
      await restored.resumeRange("plan-a", "a", { resumeRecovery: false });
      await restored.resumeRange("plan-a", "b", { resumeRecovery: false });
      await until(() => {
        expect(current(restored, "a").pauseReason).toBe("profiles-exhausted");
        expect(current(restored, "b").pauseReason).toBe("profiles-exhausted");
      });
      resumedBatches.length = 0;
      await restored.reallowProfile(saved.batchId, profile("a").ip, 1);
      expect(resumedBatches).toEqual([[
        { id: 1, pluginId: "source-a" },
        { id: 2, pluginId: "source-a" },
        { id: 3, pluginId: "source-a" },
      ]]);
      await restored.cancelPlan("plan-a");
    } finally {
      await coordinator.cancelPlan("plan-a").catch(() => undefined);
    }
  });

  it("records failure and excludes dead profiles across auth and connection failures while failing over to a healthy profile", async () => {
    const runtime = new Runtime();
    runtime.allowsConnectionProfileFailover = () => true;
    runtime.profiles = [
      profile("a"),
      { ...profile("b"), automatic: true, score: 10 } as SavedVpnProfile,
      { ...profile("c"), automatic: true, score: 8 } as SavedVpnProfile,
      { ...profile("d"), automatic: true, score: 5 } as SavedVpnProfile,
    ];
    runtime.connect = async (_worker, value) => {
      if (value.id === "a" || value.id === "b") return "authentication-required";
      if (value.id === "c") throw new PluginVpnUnavailableError(true, "OpenVPN connection failed (CONNECTION_TIMEOUT)");
      return "connected";
    };
    const coordinator = new VpnDownloadCoordinator(runtime);
    coordinator.setWorkerLimit(1);
    const value = plan([range("r1", "a", [1]), range("r2", "a", [2])]);
    try {
      await coordinator.start(value, jobsFor(value));
      await until(() => expect(runtime.task("r1")?.[1].job.id).toBe(1));
      expect(current(coordinator, "r1")).toMatchObject({
        phase: "running",
        profileId: "d",
        attemptedProfileIds: ["a", "b", "c", "d"],
      });
      expect(runtime.issues.map(issue => [issue.profileId, issue.cause, issue.excluded])).toEqual([
        ["a", "authentication-required", true],
        ["b", "authentication-required", true],
        ["c", "connection-failed", true],
      ]);
      expect(runtime.results).toEqual([["b", false], ["c", false], ["d", true]]);
      expect(runtime.notices).toEqual([]);

      runtime.succeed("r1");
      await until(() => expect(runtime.task("r2")?.[1].job.id).toBe(2));
      // Second range skips all excluded dead profiles and connects directly to the healthy profile.
      expect(runtime.events.filter(event => event.startsWith("connect:r2:")).map(event => event.split(":")[2])).toEqual(["d"]);
      runtime.succeed("r2");
      await until(() => expect(current(coordinator, "r2").phase).toBe("completed"));
    } finally {
      await coordinator.cancelPlan("plan").catch(() => undefined);
    }
  });

  it("excludes every dead profile and pauses as profiles-exhausted when failover runs out of profiles", async () => {
    const runtime = new Runtime();
    runtime.allowsConnectionProfileFailover = () => true;
    runtime.profiles = [profile("a"), profile("b")];
    runtime.connect = async (_worker, value) => {
      if (value.id === "a") return "authentication-required";
      throw new PluginVpnUnavailableError(true, "OpenVPN connection failed (CONNECTION_TIMEOUT)");
    };
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan([range("a", "a", [1])]);
    try {
      await coordinator.start(value, jobsFor(value));
      await until(() => expect(current(coordinator, "a").pauseReason).toBe("profiles-exhausted"));
      expect(runtime.issues.map(issue => [issue.profileId, issue.cause, issue.excluded])).toEqual([
        ["a", "authentication-required", true],
        ["b", "connection-failed", true],
      ]);
      expect(runtime.tasks.size).toBe(0);
    } finally {
      await coordinator.cancelPlan("plan").catch(() => undefined);
    }
  });

  it("records automatic profile failure when authentication-required pauses a range", async () => {
    const runtime = new Runtime();
    runtime.profiles = [{ ...profile("a"), automatic: true, score: 5 } as SavedVpnProfile];
    runtime.connect = async () => "authentication-required";
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan([range("a", "a", [1])]);
    try {
      await coordinator.start(value, jobsFor(value));
      await until(() => expect(current(coordinator, "a").pauseReason).toBe("authentication-required"));
      expect(runtime.issues).toMatchObject([{ profileId: "a", cause: "authentication-required", excluded: true }]);
      expect(runtime.results).toEqual([["a", false]]);
    } finally {
      await coordinator.cancelPlan("plan").catch(() => undefined);
    }
  });

  it("resets a range to paused before closing a failed tunnel lease when an earlier plan preempts slot 0", async () => {
    const runtime = new Runtime();
    runtime.allowsConnectionProfileFailover = () => true;
    const coordinator = new VpnDownloadCoordinator(runtime);
    coordinator.setWorkerLimit(1);
    const firstRange = range("a", "a", [1]);
    firstRange.userPaused = true;
    firstRange.pauseReason = "user-paused";
    const first = { ...plan([firstRange], "first"), createdAt: 1, mode: "single" as const };
    const second = { ...plan([range("b", "a", [2])], "second"), createdAt: 2, mode: "single" as const };

    const bConnecting = deferred();
    const triggerFailure = deferred();
    const allowRetryLookup = deferred();
    const retryLookupEntered = deferred();
    let phaseAtDisconnect: string | undefined;
    let bDisconnected = false;
    let retryLookupHeld = false;

    runtime.connect = async (worker, value) => {
      if (worker.rangeId === "b" && value.id === "a") {
        bConnecting.resolve(undefined);
        await triggerFailure.promise;
        throw new PluginVpnUnavailableError(true, "OpenVPN connection failed (CONNECTION_TIMEOUT)");
      }
      return "connected";
    };
    const disconnect = runtime.disconnectWorker.bind(runtime);
    runtime.disconnectWorker = async worker => {
      if (worker.rangeId === "b" && !bDisconnected) {
        bDisconnected = true;
        phaseAtDisconnect = current(coordinator, "b").phase;
      }
      await disconnect(worker);
    };
    const listProfiles = runtime.listProfiles.bind(runtime);
    runtime.listProfiles = async () => {
      if (bDisconnected && !retryLookupHeld) {
        retryLookupHeld = true;
        retryLookupEntered.resolve(undefined);
        await allowRetryLookup.promise;
      }
      return listProfiles();
    };

    try {
      await coordinator.start(first, jobsFor(first));
      await coordinator.start(second, jobsFor(second));
      await bConnecting.promise;
      await coordinator.resumeRange("first", "a");
      triggerFailure.resolve(undefined);

      await retryLookupEntered.promise;
      await until(() => expect(runtime.task("a")?.[1].job.id).toBe(1));
      allowRetryLookup.resolve(undefined);
      await new Promise(resolve => setTimeout(resolve, 10));

      expect(phaseAtDisconnect).toBe("paused");
      expect(current(coordinator, "b")).toMatchObject({ phase: "paused", pauseReason: null, attemptProfileId: null });
      expect(runtime.issues).toMatchObject([{ profileId: "a", cause: "connection-failed", excluded: true }]);

      runtime.succeed("a");
      await until(() => expect(runtime.task("b")?.[1].job.id).toBe(2));
      expect(current(coordinator, "b")).toMatchObject({ phase: "running", profileId: "b" });
      runtime.succeed("b");
      await until(() => expect(current(coordinator, "b").phase).toBe("completed"));
    } finally {
      allowRetryLookup.resolve(undefined);
      await Promise.allSettled(["first", "second"].map(id => coordinator.cancelPlan(id)));
    }
  });

  it("resumes 2,070 stopped ranges across 267 plans with batched recovery, failure clear, per-plan writes, single publish, and event-loop yields", async () => {
    const runtime = new Runtime();
    runtime.online = false;
    const clearBatchSpy = vi.fn(async (chapterIds: readonly number[]) => {
      for (const id of chapterIds) runtime.storedChapterFailures.delete(id);
    });
    runtime.clearChapterFailures = clearBatchSpy;
    const clearSingleSpy = vi.spyOn(runtime, "clearChapterFailure");
    const resumeRecoverySpy = vi.fn();
    runtime.resumeRecovery = resumeRecoverySpy;

    const planCount = 267;
    const targets: { planId: string; rangeId: string }[] = [];
    let nextChapterId = 1;
    for (let planIndex = 0; planIndex < planCount; planIndex++) {
      const rangeCount = planIndex < 201 ? 8 : 7;
      const planId = `bulk-plan-${planIndex}`;
      const ranges: VpnDownloadRangeState[] = [];
      for (let rangeIndex = 0; rangeIndex < rangeCount; rangeIndex++) {
        const chapterId = nextChapterId++;
        const rangeId = `${planId}-r${rangeIndex}`;
        const item = range(rangeId, "a", [chapterId]);
        item.phase = "paused";
        item.pauseReason = "chapter-failed";
        ranges.push(item);
        runtime.storedChapterFailures.set(chapterId, { failureClass: "transient", nextRetryAt: null });
        targets.push({ planId, rangeId });
      }
      runtime.seed({
        ...plan(ranges, planId),
        pluginId: "source-bulk",
        novelId: planIndex + 1,
        createdAt: planIndex + 1,
      });
    }
    expect(targets).toHaveLength(2_070);

    const coordinator = new VpnDownloadCoordinator(runtime);
    await coordinator.restore();

    const updatePlanSpy = vi.spyOn(runtime, "updatePlan");
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    let publishCount = 0;
    const unsubscribe = coordinator.subscribe(() => { publishCount++; });
    try {
      await coordinator.resumeRanges(targets);
      expect(updatePlanSpy).toHaveBeenCalledTimes(planCount);
      expect(resumeRecoverySpy).toHaveBeenCalledTimes(1);
      expect(resumeRecoverySpy.mock.calls[0]![0]).toHaveLength(2_070);
      expect(clearBatchSpy).toHaveBeenCalledTimes(1);
      expect(clearBatchSpy.mock.calls[0]![0]).toHaveLength(2_070);
      expect(clearSingleSpy).not.toHaveBeenCalled();
      expect(runtime.storedChapterFailures.size).toBe(0);
      expect(publishCount).toBe(1);
      expect(setTimeoutSpy).toHaveBeenCalled();

      const resumedPlans = coordinator.getPlans();
      expect(resumedPlans).toHaveLength(planCount);
      for (const resumedPlan of resumedPlans) {
        const stored = runtime.stored.get(resumedPlan.id)!;
        for (const item of resumedPlan.ranges) {
          expect(item).toMatchObject({ phase: "paused", userPaused: false, pauseReason: "offline" });
        }
        expect(stored.revision).toBe(1);
      }

      // Coming back online also batches per plan with a single snapshot publish before scheduling.
      updatePlanSpy.mockClear();
      publishCount = 0;
      runtime.online = true;
      await coordinator.networkChanged(true);
      expect(updatePlanSpy).toHaveBeenCalledTimes(planCount);
      expect(publishCount).toBe(1);
      await until(() => expect(runtime.tasks.size).toBe(2));
      expect(runtime.task("bulk-plan-0-r0")?.[1].job.id).toBe(1);
      expect(runtime.task("bulk-plan-0-r1")?.[1].job.id).toBe(2);
    } finally {
      unsubscribe();
      setTimeoutSpy.mockRestore();
      await coordinator.stopAutomatic();
    }
  });

  it("handles mixed states, deduplication, and precondition errors in resumeRanges without skipping eligible ranges", async () => {
    const runtime = new Runtime();
    const clearBatchSpy = vi.fn(async (chapterIds: readonly number[]) => {
      for (const id of chapterIds) runtime.storedChapterFailures.delete(id);
    });
    runtime.clearChapterFailures = clearBatchSpy;

    const eligiblePlan = plan([
      { ...range("r-ok", "a", [1]), pauseReason: "download-failed" },
      { ...range("r-done", "a", [2]), checkpoint: 1, phase: "completed", pauseReason: null },
      { ...range("r-cancelled", "a", [3]), phase: "cancelled", pauseReason: "cancelled" },
    ], "plan-eligible");
    const pausedWorkPlan = {
      ...plan([
        { ...range("r-work-paused", "a", [4]), userPaused: true, pauseReason: "work-paused" },
        { ...range("r-work-failed", "a", [5]), userPaused: false, pauseReason: "chapter-failed" },
      ], "plan-paused-work"),
      novelId: 20,
    };
    const manualPlan = {
      ...plan([{ ...range("r-manual", "a", [6]), pauseReason: null }], "plan-manual"),
      novelId: 30,
      policies: { captcha: "pause" as const, cloudflare: "pause" as const },
    };
    runtime.seed(eligiblePlan);
    runtime.seed(pausedWorkPlan);

    const coordinator = new VpnDownloadCoordinator(runtime);
    coordinator.setWorkerLimit(1);
    await coordinator.restore();
    await coordinator.start(manualPlan, jobsFor(manualPlan));
    await until(() => expect(runtime.task("r-manual")?.[1].job.id).toBe(6));
    await coordinator.handleTaskChallenge(runtime.task("r-manual")[0], runtime.block("r-manual"));
    expect(await coordinator.openVerification("plan-manual", "r-manual")).toBe(true);

    const updatePlanSpy = vi.spyOn(runtime, "updatePlan");
    try {
      await expect(coordinator.resumeRanges([
        { planId: "plan-eligible", rangeId: "r-ok" },
        { planId: "plan-eligible", rangeId: "r-ok" },
        { planId: "plan-eligible", rangeId: "r-done" },
        { planId: "plan-eligible", rangeId: "r-cancelled" },
        { planId: "plan-paused-work", rangeId: "r-work-failed" },
        { planId: "plan-manual", rangeId: "r-manual" },
        { planId: "plan-missing", rangeId: "r-missing" },
      ])).rejects.toThrow("Resume the paused work before resuming its ranges.");

      // Only the eligible range in plan-eligible was persisted and resumed; manual lease still occupies the single slot.
      expect(updatePlanSpy).toHaveBeenCalledTimes(1);
      expect(clearBatchSpy).toHaveBeenCalledExactlyOnceWith([1]);
      expect(current(coordinator, "r-ok")).toMatchObject({ phase: "paused", userPaused: false, pauseReason: null });
      expect(current(coordinator, "r-done").phase).toBe("completed");
      expect(current(coordinator, "r-cancelled").phase).toBe("cancelled");
      expect(current(coordinator, "r-work-failed").pauseReason).toBe("chapter-failed");
      expect(current(coordinator, "r-manual").pauseReason).toBe("manual-verification");
      // Once manual verification finishes without resuming r-manual, r-ok takes the freed slot and runs.
      await coordinator.finishVerification("plan-manual", "r-manual", { resume: false });
      await coordinator.cancelPlan("plan-manual");
      await until(() => expect(runtime.task("r-ok")?.[1].job.id).toBe(1));
    } finally {
      await coordinator.stopAutomatic();
    }
  });

  it("preserves concurrent epoch invalidation and publishes already-persisted plans when an updatePlan write fails in resumeRanges", async () => {
    const runtime = new Runtime();
    runtime.online = false;
    const planOne = plan([
      { ...range("p1-a", "a", [1]), pauseReason: "chapter-failed" },
      { ...range("p1-b", "a", [2]), pauseReason: "chapter-failed" },
    ], "plan-1");
    const planTwo = { ...plan([{ ...range("p2-a", "a", [3]), pauseReason: "chapter-failed" }], "plan-2"), novelId: 20 };
    const planThree = { ...plan([{ ...range("p3-a", "a", [4]), pauseReason: "chapter-failed" }], "plan-3"), novelId: 30 };
    runtime.seed(planOne);
    runtime.seed(planTwo);
    runtime.seed(planThree);

    const coordinator = new VpnDownloadCoordinator(runtime);
    await coordinator.restore();

    const clearEntered = deferred();
    const clearRelease = deferred();
    runtime.clearChapterFailures = async chapterIds => {
      clearEntered.resolve(undefined);
      await clearRelease.promise;
      for (const id of chapterIds) runtime.storedChapterFailures.delete(id);
    };

    const originalUpdate = runtime.updatePlan.bind(runtime);
    const writeFailure = new Error("SQLite write rejected");
    runtime.updatePlan = async (value, revision, options) => {
      if (value.id === "plan-2") throw writeFailure;
      return originalUpdate(value, revision, options);
    };

    let publishCount = 0;
    const unsubscribe = coordinator.subscribe(() => { publishCount++; });
    try {
      const resuming = coordinator.resumeRanges([
        { planId: "plan-1", rangeId: "p1-a" },
        { planId: "plan-1", rangeId: "p1-b" },
        { planId: "plan-2", rangeId: "p2-a" },
        { planId: "plan-3", rangeId: "p3-a" },
      ]);
      await clearEntered.promise;
      // Pause p1-a while chapter failures are being cleared.
      await coordinator.pauseRange("plan-1", "p1-a");
      publishCount = 0;
      clearRelease.resolve(undefined);

      await expect(resuming).rejects.toBe(writeFailure);
      // Plan 1's p1-b was persisted and published; p1-a kept its newer user pause; plan 2 stayed paused.
      expect(publishCount).toBe(1);
      expect(current(coordinator, "p1-a")).toMatchObject({ userPaused: true, pauseReason: "chapter-failed" });
      expect(current(coordinator, "p1-b")).toMatchObject({ userPaused: false, pauseReason: "offline" });
      expect(current(coordinator, "p2-a")).toMatchObject({ userPaused: false, pauseReason: "chapter-failed" });
      expect(current(coordinator, "p3-a")).toMatchObject({ userPaused: false, pauseReason: "chapter-failed" });
    } finally {
      unsubscribe();
      runtime.updatePlan = originalUpdate;
      await coordinator.stopAutomatic();
    }
  });

  it("falls back to single clearChapterFailure calls when runtime omits clearChapterFailures", async () => {
    const runtime = new Runtime();
    runtime.online = false;
    const value = plan([
      { ...range("a", "a", [1]), pauseReason: "chapter-failed" },
      { ...range("b", "a", [2]), pauseReason: "chapter-failed" },
    ], "plan-fallback");
    runtime.storedChapterFailures.set(1, { failureClass: "content", nextRetryAt: null });
    runtime.storedChapterFailures.set(2, { failureClass: "content", nextRetryAt: null });
    runtime.seed(value);

    const coordinator = new VpnDownloadCoordinator(runtime);
    await coordinator.restore();
    const clearSpy = vi.spyOn(runtime, "clearChapterFailure");

    await coordinator.resumeRanges([
      { planId: "plan-fallback", rangeId: "a" },
      { planId: "plan-fallback", rangeId: "b" },
    ]);
    expect(clearSpy.mock.calls).toEqual([[1], [2]]);
    expect(runtime.storedChapterFailures.size).toBe(0);
    await coordinator.stopAutomatic();
  });

  it("batches stopForSourceFailure and profilesChanged per plan with one snapshot publish", async () => {
    const runtime = new Runtime();
    const coordinator = new VpnDownloadCoordinator(runtime);
    const planCount = 20;
    const rangesPerPlan = 5;
    let nextChapterId = 1;
    const created: VpnDownloadPlan[] = [];
    for (let planIndex = 0; planIndex < planCount; planIndex++) {
      const ranges: VpnDownloadRangeState[] = [];
      for (let rangeIndex = 0; rangeIndex < rangesPerPlan; rangeIndex++) {
        ranges.push(range(`p${planIndex}-r${rangeIndex}`, "a", [nextChapterId++]));
      }
      created.push({
        ...plan(ranges, `source-plan-${planIndex}`),
        pluginId: "source-stop-test",
        novelId: planIndex + 1,
        createdAt: planIndex + 1,
      });
    }
    try {
      for (const value of created) await coordinator.start(value, jobsFor(value));
      await until(() => expect(runtime.task("p0-r0")?.[1].job.id).toBe(1));

      const updatePlanSpy = vi.spyOn(runtime, "updatePlan");
      let publishCount = 0;
      const unsubscribe = coordinator.subscribe(() => { publishCount++; });
      const [, first] = runtime.task("p0-r0");
      first.result.reject(new Error("content-rejected: Rejected content."));
      first.cleanup.resolve(undefined);
      await until(() => expect(current(coordinator, "p19-r4").pauseReason).toBe("content-rejected"));
      // 100 ranges stopped across 20 plans in 20 plan updates and 1 snapshot publish.
      expect(updatePlanSpy).toHaveBeenCalledTimes(planCount);
      expect(publishCount).toBe(1);
      unsubscribe();

      // Re-seed all 100 ranges as profiles-exhausted and verify profilesChanged batches per plan too.
      const exhaustedRuntime = new Runtime();
      exhaustedRuntime.online = false;
      exhaustedRuntime.profiles = [profile("a"), profile("b")];
      const resumeRecoverySpy = vi.fn();
      exhaustedRuntime.resumeRecovery = resumeRecoverySpy;
      for (const value of created) {
        const exhausted = copy(value);
        for (const item of exhausted.ranges) {
          item.phase = "paused";
          item.userPaused = false;
          item.pauseReason = "profiles-exhausted";
          item.attemptedProfileIds = ["a"];
        }
        exhaustedRuntime.seed(exhausted);
      }
      const exhaustedCoordinator = new VpnDownloadCoordinator(exhaustedRuntime);
      await exhaustedCoordinator.restore();
      // Restore marks non-failure pauses interrupted; explicitly set profiles-exhausted without running workers.
      const exhaustedUpdateSpy = vi.spyOn(exhaustedRuntime, "updatePlan");
      await exhaustedCoordinator.resumeRanges(created.flatMap(p => p.ranges.map(r => ({ planId: p.id, rangeId: r.id }))), { resumeRecovery: false });
      exhaustedRuntime.online = true;
      exhaustedRuntime.profiles = [profile("a")];
      await exhaustedCoordinator.networkChanged(true);
      await until(() => expect(current(exhaustedCoordinator, "p19-r4").pauseReason).toBe("profiles-exhausted"));

      exhaustedRuntime.online = false;
      exhaustedRuntime.profiles = [profile("a"), profile("b")];
      exhaustedUpdateSpy.mockClear();
      resumeRecoverySpy.mockClear();
      let exhaustedPublishes = 0;
      const stopListening = exhaustedCoordinator.subscribe(() => { exhaustedPublishes++; });
      await exhaustedCoordinator.profilesChanged();
      stopListening();
      expect(exhaustedUpdateSpy).toHaveBeenCalledTimes(planCount);
      expect(exhaustedPublishes).toBe(1);
      expect(resumeRecoverySpy).not.toHaveBeenCalled();
      await exhaustedCoordinator.stopAutomatic();
    } finally {
      await coordinator.stopAutomatic();
    }
  });

  it("skips a content-not-found chapter at checkpoint, clears its failure/recovery state, and downloads remaining chapters", async () => {
    const runtime = new Runtime();
    const forgetRecoverySpy = vi.fn();
    const resumeRecoverySpy = vi.fn();
    runtime.forgetRecovery = forgetRecoverySpy;
    runtime.resumeRecovery = resumeRecoverySpy;
    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan([range("a", "a", [9, 2, 7])]);
    try {
      await coordinator.start(value, jobsFor(value));
      await until(() => expect(runtime.tasks.size).toBe(1));
      const [, first] = runtime.task("a");
      first.result.reject(new Error("content-not-found: Chapter content selector did not match."));
      first.cleanup.resolve(undefined);

      await until(() => expect(current(coordinator, "a").pauseReason).toBe("chapter-failed"));
      expect(current(coordinator, "a")).toMatchObject({ phase: "paused", checkpoint: 0, pauseReason: "chapter-failed" });
      expect(runtime.storedChapterFailures.has(9)).toBe(true);

      await coordinator.skipFailedChapter(value.id, "a");
      expect(forgetRecoverySpy).toHaveBeenCalledExactlyOnceWith([9]);
      expect(resumeRecoverySpy).toHaveBeenCalledExactlyOnceWith([
        { id: 2, pluginId: "source" },
        { id: 7, pluginId: "source" },
      ]);
      expect(runtime.storedChapterFailures.has(9)).toBe(false);
      expect(runtime.events).toContain("settle:a:9");

      // Idempotent if called again while already continuing on chapter 2.
      await coordinator.skipFailedChapter(value.id, "a");

      await until(() => expect(runtime.tasks.size).toBe(2));
      const [, second] = runtime.task("a", 1);
      expect(second.job.id).toBe(2);
      second.result.resolve(undefined);
      second.cleanup.resolve(undefined);

      await until(() => expect(runtime.tasks.size).toBe(3));
      const [, third] = runtime.task("a", 2);
      expect(third.job.id).toBe(7);
      third.result.resolve(undefined);
      third.cleanup.resolve(undefined);

      await until(() => expect(current(coordinator, "a").phase).toBe("completed"));
      expect(current(coordinator, "a")).toMatchObject({ checkpoint: 3, phase: "completed", pauseReason: null });
    } finally {
      await coordinator.stopAutomatic();
    }
  });

  it("completes the range and clears pauseReason when skipping the last failing chapter", async () => {
    const runtime = new Runtime();
    const forgetRecoverySpy = vi.fn();
    const resumeRecoverySpy = vi.fn();
    runtime.forgetRecovery = forgetRecoverySpy;
    runtime.resumeRecovery = resumeRecoverySpy;
    const value = plan([{ ...range("a", "a", [9]), phase: "paused", pauseReason: "chapter-failed", generation: 2 }]);
    runtime.storedChapterFailures.set(9, { failureClass: "content", nextRetryAt: null });
    runtime.seed(value);
    const coordinator = new VpnDownloadCoordinator(runtime);
    await coordinator.restore();

    await coordinator.skipFailedChapter(value.id, "a");
    expect(current(coordinator, "a")).toMatchObject({
      checkpoint: 1,
      phase: "completed",
      userPaused: false,
      pauseReason: null,
    });
    expect(forgetRecoverySpy).toHaveBeenCalledExactlyOnceWith([9]);
    expect(resumeRecoverySpy).not.toHaveBeenCalled();
    expect(runtime.storedChapterFailures.size).toBe(0);
    expect(runtime.tasks.size).toBe(0);
  });

  it("skips a cold-restored mid-range chapter-failed checkpoint and loads remaining jobs from storage", async () => {
    const runtime = new Runtime();
    const value = plan([{ ...range("a", "a", [9, 2, 7]), checkpoint: 1, phase: "paused", pauseReason: "chapter-failed", generation: 4 }]);
    runtime.storedChapterFailures.set(2, { failureClass: "content", nextRetryAt: null });
    runtime.seed(value);
    runtime.jobs.set(value.id, jobsFor(value).filter(job => job.id !== 9));
    const coordinator = new VpnDownloadCoordinator(runtime);
    await coordinator.restore();

    try {
      await coordinator.skipFailedChapter(value.id, "a");
      await until(() => expect(runtime.tasks.size).toBe(1));
      const [, nextTask] = runtime.task("a");
      expect(nextTask.job.id).toBe(7);
      nextTask.result.resolve(undefined);
      nextTask.cleanup.resolve(undefined);
      await until(() => expect(current(coordinator, "a").phase).toBe("completed"));
      expect(runtime.storedChapterFailures.has(2)).toBe(false);
    } finally {
      await coordinator.stopAutomatic();
    }
  });

  it("batches skipFailedChapters across many plans with sequential writes, single publish, yields, and precondition handling", async () => {
    const runtime = new Runtime();
    runtime.online = false;
    const clearBatchSpy = vi.fn(async (chapterIds: readonly number[]) => {
      for (const id of chapterIds) runtime.storedChapterFailures.delete(id);
    });
    runtime.clearChapterFailures = clearBatchSpy;
    const forgetRecoverySpy = vi.fn();
    const resumeRecoverySpy = vi.fn();
    runtime.forgetRecovery = forgetRecoverySpy;
    runtime.resumeRecovery = resumeRecoverySpy;

    const planCount = 40;
    const targets: { planId: string; rangeId: string }[] = [];
    let nextChapterId = 1;
    for (let planIndex = 0; planIndex < planCount; planIndex++) {
      const planId = `skip-plan-${planIndex}`;
      const failedCh = nextChapterId++;
      const nextCh = nextChapterId++;
      const dlFailedCh = nextChapterId++;
      const ranges: VpnDownloadRangeState[] = [
        { ...range(`${planId}-ch`, "a", [failedCh, nextCh]), phase: "paused", pauseReason: "chapter-failed", generation: 1 },
        { ...range(`${planId}-dl`, "a", [dlFailedCh]), phase: "paused", pauseReason: "download-failed", generation: 1 },
      ];
      runtime.storedChapterFailures.set(failedCh, { failureClass: "content", nextRetryAt: null });
      runtime.storedChapterFailures.set(dlFailedCh, { failureClass: "transient", nextRetryAt: null });
      runtime.seed({ ...plan(ranges, planId), novelId: planIndex + 1, createdAt: planIndex + 1 });
      targets.push({ planId, rangeId: `${planId}-ch` }, { planId, rangeId: `${planId}-dl` });
    }

    const pausedWorkPlan = {
      ...plan([
        { ...range("pw-paused", "a", [nextChapterId++]), userPaused: true, pauseReason: "work-paused" },
        { ...range("pw-failed", "a", [nextChapterId++]), userPaused: false, pauseReason: "chapter-failed" },
      ], "plan-paused"),
      novelId: 999,
      createdAt: 999,
    };
    runtime.seed(pausedWorkPlan);

    const coordinator = new VpnDownloadCoordinator(runtime);
    await coordinator.restore();

    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    let publishCount = 0;
    const unsubscribe = coordinator.subscribe(() => { publishCount++; });
    try {
      await expect(coordinator.skipFailedChapters([
        ...targets,
        targets[0]!,
        { planId: "plan-paused", rangeId: "pw-failed" },
      ])).rejects.toThrow("Resume the paused work before resuming its ranges.");

      expect(publishCount).toBe(1);
      expect(setTimeoutSpy).toHaveBeenCalled();
      expect(forgetRecoverySpy).toHaveBeenCalledTimes(1);
      expect(forgetRecoverySpy.mock.calls[0]![0]).toHaveLength(planCount);
      expect(resumeRecoverySpy).toHaveBeenCalledTimes(1);
      expect(resumeRecoverySpy.mock.calls[0]![0]).toHaveLength(planCount);
      expect(clearBatchSpy).toHaveBeenCalledTimes(1);
      expect(clearBatchSpy.mock.calls[0]![0]).toHaveLength(planCount);

      // Every chapter-failed range advanced checkpoint to 1 and resumed (waiting offline); download-failed ranges stayed at checkpoint 0.
      for (let planIndex = 0; planIndex < planCount; planIndex++) {
        expect(current(coordinator, `skip-plan-${planIndex}-ch`)).toMatchObject({ checkpoint: 1, phase: "paused", pauseReason: "offline" });
        expect(current(coordinator, `skip-plan-${planIndex}-dl`)).toMatchObject({ checkpoint: 0, phase: "paused", pauseReason: "download-failed" });
      }
      expect(current(coordinator, "pw-failed")).toMatchObject({ checkpoint: 0, pauseReason: "chapter-failed" });
    } finally {
      unsubscribe();
      setTimeoutSpy.mockRestore();
      await coordinator.stopAutomatic();
    }
  });

  it("settles a large queue to profiles-exhausted after one discovery pass without chaining runs", async () => {
    const runtime = new Runtime();
    runtime.profiles = [];
    runtime.candidates = [
      { candidateId: "dead-1", ip: "203.0.113.1", score: 30 },
      { candidateId: "dead-2", ip: "203.0.113.2", score: 20 },
      { candidateId: "dead-3", ip: "203.0.113.3", score: 10 },
    ];
    let finderCalls = 0;
    runtime.findProfileCandidates = async options => {
      runtime.discoveries.push(options.poolEmpty);
      finderCalls++;
      return runtime.candidates;
    };
    const updateCalls: string[] = [];
    const updatePlan = runtime.updatePlan.bind(runtime);
    runtime.updatePlan = async (value, revision, options) => {
      updateCalls.push(value.id);
      return updatePlan(value, revision, options);
    };

    const planCount = 20;
    const batchId = "large-batch";
    let nextChapterId = 1;
    for (let index = 0; index < planCount; index++) {
      const planId = `bulk-disc-${index}`;
      const r1 = range(`${planId}-r1`, "a", [nextChapterId++]);
      const r2 = range(`${planId}-r2`, "a", [nextChapterId++]);
      const p = { ...plan([r1, r2], planId), batchId, novelId: index + 1, createdAt: index + 1 };
      runtime.seed(p);
    }

    const coordinator = new VpnDownloadCoordinator(runtime);
    await coordinator.restore();
    try {
      const allTargets = coordinator.getPlans().flatMap(p => p.ranges.map(r => ({ planId: p.id, rangeId: r.id })));
      await coordinator.resumeRanges(allTargets);
      updateCalls.length = 0;

      await until(() => {
        const reasons = coordinator.getPlans().flatMap(p => p.ranges.map(r => r.pauseReason));
        expect(reasons).toHaveLength(planCount * 2);
        expect(reasons.every(reason => reason === "profiles-exhausted")).toBe(true);
      });

      expect(finderCalls).toBe(1);
      expect(runtime.discoveries).toEqual([true]);
      expect(runtime.tested).toEqual(["dead-1", "dead-2", "dead-3"]);
      // One batched update per plan for exhaustion (plus at most one initial pause write for the first range).
      expect(updateCalls.length).toBeLessThanOrEqual(planCount + 1);
      expect(runtime.notices.filter(notice => notice.reason === "profiles-exhausted")).toHaveLength(planCount * 2);
    } finally {
      await coordinator.stopAutomatic();
    }
  });

  it("covers ranges joining during an active empty-pool discovery without chaining a second run", async () => {
    const runtime = new Runtime();
    runtime.profiles = [];
    runtime.candidates = [{ candidateId: "dead-1", ip: "203.0.113.10", score: 10 }];
    const gate = deferred<boolean>();
    runtime.test = async () => gate.promise;
    let finderCalls = 0;
    runtime.findProfileCandidates = async options => {
      runtime.discoveries.push(options.poolEmpty);
      finderCalls++;
      return finderCalls === 1 ? runtime.candidates : [{ candidateId: "should-not-run", ip: "203.0.113.11", score: 5 }];
    };

    const coordinator = new VpnDownloadCoordinator(runtime);
    const first = { ...plan([range("r1", "a", [1])], "plan-1"), batchId: "batch-a", novelId: 1, createdAt: 1 };
    const second = { ...plan([range("r2", "a", [2])], "plan-2"), batchId: "batch-b", novelId: 2, createdAt: 2 };
    try {
      await coordinator.start(first, jobsFor(first));
      await until(() => expect(runtime.tested).toEqual(["dead-1"]));
      await coordinator.start(second, jobsFor(second));
      gate.resolve(false);

      await until(() => {
        expect(current(coordinator, "r1").pauseReason).toBe("profiles-exhausted");
        expect(current(coordinator, "r2").pauseReason).toBe("profiles-exhausted");
      });
      expect(finderCalls).toBe(1);
      expect(runtime.tested).toEqual(["dead-1"]);
    } finally {
      gate.resolve(false);
      await coordinator.stopAutomatic();
    }
  });

  it("does not clear awaitingDiscovery or loop when a candidate probe returns true without yielding an eligible profile", async () => {
    const runtime = new Runtime();
    runtime.profiles = [];
    runtime.candidates = [
      { candidateId: "evicted-candidate", ip: "203.0.113.20", score: 10 },
      { candidateId: "dead-candidate", ip: "203.0.113.21", score: 5 },
    ];
    // Simulate a probe returning true even though no eligible profile appears in listProfiles().
    runtime.test = async candidate => candidate.candidateId === "evicted-candidate";

    const coordinator = new VpnDownloadCoordinator(runtime);
    const value = plan([range("a", "a", [1]), range("b", "b", [2])]);
    try {
      await coordinator.start(value, jobsFor(value));
      await until(() => expect(coordinator.getPlans()[0]!.ranges.map(item => item.pauseReason))
        .toEqual(["profiles-exhausted", "profiles-exhausted"]));
      expect(runtime.discoveries).toEqual([true]);
      expect(runtime.tested).toEqual(["evicted-candidate", "dead-candidate"]);
    } finally {
      await coordinator.stopAutomatic();
    }
  });

  it("passes active batch-excluded IPs to discovery and lets an unaffected batch keep downloading", async () => {
    const runtime = new Runtime();
    runtime.profiles = [profile("a")];
    const seenExcluded: string[][] = [];
    const probeGate = deferred<boolean>();
    runtime.findProfileCandidates = async options => {
      runtime.discoveries.push(options.poolEmpty);
      seenExcluded.push([...(options.excludedIps ?? [])]);
      return [{ candidateId: "c1", ip: "203.0.113.30", score: 5 }];
    };
    runtime.test = async () => probeGate.promise;

    const first = { ...plan([range("r1", "a", [1])], "plan-1"), batchId: "batch-1", novelId: 1, createdAt: 1 };
    const second = { ...plan([range("r2", "a", [2])], "plan-2"), batchId: "batch-2", novelId: 2, createdAt: 2 };
    runtime.issues.push({
      batchId: "batch-1",
      ip: profile("a").ip,
      profileId: "a",
      profileHash: profile("a").hash,
      planId: "plan-1",
      rangeId: "r1",
      generation: 1,
      cause: "captcha",
      recordedAt: 100,
      excluded: true,
      revision: 1,
    });

    const coordinator = new VpnDownloadCoordinator(runtime);
    try {
      await coordinator.start(first, jobsFor(first));
      await until(() => expect(runtime.tested).toEqual(["c1"]));
      expect(seenExcluded).toEqual([[profile("a").ip]]);

      // Starting Batch 2 (where profile("a") is NOT excluded) lets Batch 2 download once probe finishes.
      await coordinator.start(second, jobsFor(second));
      probeGate.resolve(false);
      await until(() => expect(runtime.task("r2")?.[1].job.id).toBe(2));
      expect(current(coordinator, "r1").pauseReason).toBe("profiles-exhausted");
      expect(current(coordinator, "r2").profileId).toBe("a");
    } finally {
      probeGate.resolve(false);
      await coordinator.stopAutomatic();
    }
  });
});

describe("parallel multi-worker concurrency with recovery fixes", () => {
  it("halts multiple active workers on the same source during a source-wide stop while keeping another source running", async () => {
    const runtime = new Runtime();
    runtime.profiles = [profile("a"), profile("b"), profile("c")];
    const coordinator = new VpnDownloadCoordinator(runtime);
    coordinator.setWorkerLimit(3);
    const planA = { ...plan([range("a1", "a", [1, 2]), range("a2", "b", [3, 4])], "plan-a"), pluginId: "source-a", novelId: 1 };
    const planB = { ...plan([range("b1", "a", [5])], "plan-b"), pluginId: "source-b", novelId: 2 };
    try {
      await coordinator.start(planA, jobsFor(planA));
      await coordinator.start(planB, jobsFor(planB));
      await until(() => {
        expect(runtime.task("a1")?.[1].job.id).toBe(1);
        expect(runtime.task("a2")?.[1].job.id).toBe(3);
        expect(runtime.task("b1")?.[1].job.id).toBe(5);
      });

      const [, taskA1] = runtime.task("a1");
      taskA1.result.reject(new Error("webview_extract: timeout after 35000ms; the page moved to https://new.example.test, outside the source site https://old.example.test"));
      taskA1.cleanup.resolve(undefined);

      await until(() => {
        expect(current(coordinator, "a1").pauseReason).toBe("source-site-moved");
        expect(current(coordinator, "a2").pauseReason).toBe("source-site-moved");
      });
      expect(current(coordinator, "b1").phase).toBe("running");
      expect(runtime.issues).toEqual([]);

      runtime.succeed("b1");
      await until(() => expect(current(coordinator, "b1").phase).toBe("completed"));
      expect(runtime.native.size).toBe(0);
    } finally {
      await coordinator.stopAutomatic();
    }
  });

  it("fails over two concurrent workers past dead profiles without colliding on leased profiles or halting", async () => {
    const runtime = new Runtime();
    runtime.allowsConnectionProfileFailover = () => true;
    runtime.profiles = [profile("a"), profile("b"), profile("c"), profile("d")];
    runtime.connect = async (_worker, value) => {
      if (value.id === "a") return "authentication-required";
      if (value.id === "b") throw new PluginVpnUnavailableError(true, "OpenVPN connection failed (CONNECTION_TIMEOUT)");
      return "connected";
    };
    const coordinator = new VpnDownloadCoordinator(runtime);
    coordinator.setWorkerLimit(2);
    const value = plan([range("r1", "a", [1]), range("r2", "b", [2])]);
    try {
      await coordinator.start(value, jobsFor(value));
      await until(() => {
        expect(runtime.task("r1")?.[1].job.id).toBe(1);
        expect(runtime.task("r2")?.[1].job.id).toBe(2);
      });
      const activeProfiles = new Set([current(coordinator, "r1").profileId, current(coordinator, "r2").profileId]);
      expect(activeProfiles).toEqual(new Set(["c", "d"]));
      expect(runtime.issues.map(issue => issue.profileId).sort()).toEqual(["a", "b"]);
      expect(runtime.notices).toEqual([]);

      runtime.succeed("r1");
      runtime.succeed("r2");
      await until(() => {
        expect(current(coordinator, "r1").phase).toBe("completed");
        expect(current(coordinator, "r2").phase).toBe("completed");
      });
    } finally {
      await coordinator.stopAutomatic();
    }
  });

  it("skips failed chapters across multiple parallel ranges and resumes both workers concurrently", async () => {
    const runtime = new Runtime();
    runtime.profiles = [profile("a"), profile("b")];
    const value = plan([
      { ...range("r1", "a", [1, 2]), pauseReason: "chapter-failed" },
      { ...range("r2", "b", [3, 4]), pauseReason: "chapter-failed" },
    ], "plan-skip");
    runtime.storedChapterFailures.set(1, { failureClass: "content", nextRetryAt: null });
    runtime.storedChapterFailures.set(3, { failureClass: "content", nextRetryAt: null });
    runtime.seed(value);

    const coordinator = new VpnDownloadCoordinator(runtime);
    coordinator.setWorkerLimit(2);
    await coordinator.restore();
    try {
      await coordinator.skipFailedChapters([
        { planId: "plan-skip", rangeId: "r1" },
        { planId: "plan-skip", rangeId: "r2" },
      ]);
      await until(() => {
        expect(runtime.task("r1")?.[1].job.id).toBe(2);
        expect(runtime.task("r2")?.[1].job.id).toBe(4);
      });
      expect(current(coordinator, "r1").checkpoint).toBe(1);
      expect(current(coordinator, "r2").checkpoint).toBe(1);
      runtime.succeed("r1");
      runtime.succeed("r2");
      await until(() => {
        expect(current(coordinator, "r1").phase).toBe("completed");
        expect(current(coordinator, "r2").phase).toBe("completed");
      });
    } finally {
      await coordinator.stopAutomatic();
    }
  });

  it("excludes skipped chapters before clearing failures and publishing, deduplicating across duplicate plans without affecting resume", async () => {
    const runtime = new Runtime();
    runtime.online = false;
    const order: string[] = [];
    const excludeGate = deferred<void>();
    const excludeEntered = deferred<void>();
    const excludeSpy = vi.fn(async (chapterIds: readonly number[]) => {
      order.push(`exclude-start:${chapterIds.join(",")}`);
      excludeEntered.resolve(undefined);
      await excludeGate.promise;
      order.push(`exclude-done:${chapterIds.join(",")}`);
    });
    const clearBatchSpy = vi.fn(async (chapterIds: readonly number[]) => {
      order.push(`clear:${chapterIds.join(",")}`);
      for (const id of chapterIds) runtime.storedChapterFailures.delete(id);
    });
    const forgetRecoverySpy = vi.fn((chapterIds: readonly number[]) => {
      order.push(`forget-recovery:${chapterIds.join(",")}`);
    });
    runtime.excludeFromDownloadGoals = excludeSpy;
    runtime.clearChapterFailures = clearBatchSpy;
    runtime.forgetRecovery = forgetRecoverySpy;

    const dupPlanOne = plan([{ ...range("dup-1", "a", [9, 2]), phase: "paused", pauseReason: "chapter-failed", generation: 1 }], "dup-plan-1");
    const dupPlanTwo = plan([{ ...range("dup-2", "a", [9]), phase: "paused", pauseReason: "chapter-failed", generation: 1 }], "dup-plan-2");
    const otherPlan = { ...plan([{ ...range("other-1", "a", [12]), phase: "paused", pauseReason: "chapter-failed", generation: 1 }], "other-plan"), novelId: 20 };
    const resumePlan = { ...plan([{ ...range("res-1", "a", [15]), phase: "paused", pauseReason: "chapter-failed", generation: 1 }], "resume-plan"), novelId: 30 };
    runtime.storedChapterFailures.set(9, { failureClass: "content", nextRetryAt: null });
    runtime.storedChapterFailures.set(12, { failureClass: "content", nextRetryAt: null });
    runtime.storedChapterFailures.set(15, { failureClass: "content", nextRetryAt: null });
    runtime.seed(dupPlanOne);
    runtime.seed(dupPlanTwo);
    runtime.seed(otherPlan);
    runtime.seed(resumePlan);

    const coordinator = new VpnDownloadCoordinator(runtime);
    await coordinator.restore();
    const unsubscribe = coordinator.subscribe(() => { order.push("publish"); });
    try {
      const skipPromise = coordinator.skipFailedChapters([
        { planId: "dup-plan-1", rangeId: "dup-1" },
        { planId: "dup-plan-2", rangeId: "dup-2" },
        { planId: "other-plan", rangeId: "other-1" },
      ]);
      await excludeEntered.promise;
      // Neither failure clearing nor snapshot publication may run before exclusions commit.
      expect(clearBatchSpy).not.toHaveBeenCalled();
      expect(runtime.storedChapterFailures.has(9)).toBe(true);
      expect(runtime.storedChapterFailures.has(12)).toBe(true);
      expect(order).not.toContain("publish");

      excludeGate.resolve(undefined);
      await skipPromise;

      expect(excludeSpy).toHaveBeenCalledExactlyOnceWith([9, 12]);
      expect(clearBatchSpy).toHaveBeenCalledExactlyOnceWith([9, 12]);
      expect(forgetRecoverySpy).toHaveBeenCalledExactlyOnceWith([9, 12]);
      expect(order).toEqual([
        "forget-recovery:9,12",
        "exclude-start:9,12",
        "exclude-done:9,12",
        "clear:9,12",
        "publish",
      ]);
      expect(runtime.storedChapterFailures.has(9)).toBe(false);
      expect(runtime.storedChapterFailures.has(12)).toBe(false);

      // Resuming a failed range clears its failure to retry it without excluding it from download goals.
      excludeSpy.mockClear();
      await coordinator.resumeRange("resume-plan", "res-1");
      expect(excludeSpy).not.toHaveBeenCalled();
      expect(runtime.storedChapterFailures.has(15)).toBe(false);
    } finally {
      unsubscribe();
      await coordinator.stopAutomatic();
    }
  });

  it("preserves persisted chapter failures when download-goal exclusion persistence fails during skip", async () => {
    const runtime = new Runtime();
    runtime.online = false;
    const clearBatchSpy = vi.fn(async (chapterIds: readonly number[]) => {
      for (const id of chapterIds) runtime.storedChapterFailures.delete(id);
    });
    const excludeSpy = vi.fn(async () => {
      throw new Error("SQLite disk full");
    });
    runtime.clearChapterFailures = clearBatchSpy;
    runtime.excludeFromDownloadGoals = excludeSpy;

    const value = plan([{ ...range("a", "a", [9, 2]), phase: "paused", pauseReason: "chapter-failed", generation: 1 }]);
    runtime.storedChapterFailures.set(9, { failureClass: "content", nextRetryAt: null });
    runtime.seed(value);

    const coordinator = new VpnDownloadCoordinator(runtime);
    await coordinator.restore();
    try {
      await expect(coordinator.skipFailedChapter(value.id, "a")).rejects.toThrow("SQLite disk full");
      expect(excludeSpy).toHaveBeenCalledExactlyOnceWith([9]);
      expect(clearBatchSpy).not.toHaveBeenCalled();
      expect(runtime.storedChapterFailures.has(9)).toBe(true);
    } finally {
      await coordinator.stopAutomatic();
    }
  });
});
