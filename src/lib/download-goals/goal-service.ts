import {
  hasStoredChapterContent,
  listDownloadGoalWindowChapters,
  type LibraryDownloadChapter,
} from "../../db/queries/chapter";
import {
  excludeChaptersFromDownloadGoals,
  listDownloadGoalExcludedChapterIdsByNovels,
  listDownloadGoalNovels,
  listGoalNovelIdsForDownloadScope,
  resumeStoppedNovelDownloadGoals,
  setNovelDownloadGoals,
  type DownloadGoalNovel,
  type NovelDownloadGoal,
} from "../../db/queries/novel-download-goal";
import { translate } from "../../i18n";
import { useAppearanceStore } from "../../store/appearance";
import {
  DEFAULT_AUTOMATIC_DOWNLOAD_GOAL,
  useDownloadGoalSettingsStore,
} from "../../store/download-goals";
import { isApplyingSharedReaderResume, useReaderStore } from "../../store/reader";
import { planServerLaneJobs } from "../content-sync/server-lane";
import { useNetworkStore } from "../network";
import { pluginManager } from "../plugins/manager";
import {
  getActiveReaderChapterId,
  getActiveReaderNovelId,
  subscribeActiveReaderSession,
} from "../reader-active-chapters";
import {
  cancelChapterDownloadTasks,
  discardQueuedChapterDownloads,
  getChapterDownloadStatus,
  isChapterDownloadQueued,
  promoteQueuedChapterDownloads,
  subscribeChapterDownloads,
  waitForChapterDownloadQueueRestoration,
  type ChapterDownloadJob,
} from "../tasks/chapter-download";
import { cancelChapterDownloadRequest, submitChapterDownloadRequest } from "../tasks/chapter-download-requests";
import {
  getChapterDownloadFailureSnapshot,
  refreshChapterDownloadFailures,
  subscribeChapterDownloadFailures,
} from "../tasks/chapter-download-failures";
import { taskScheduler } from "../tasks/scheduler";
import { subscribeUpdatesIndexChanges } from "../updates/update-index-events";
import {
  automaticDownloadPause,
  clearDownloadGoalRestoreHold,
  isDownloadGoalRestoreHoldSet,
  readDownloadBudgetStatus,
  type DownloadGoalPause,
} from "./budget";
import {
  automaticDownloadActiveFilter,
  partitionGoalTargets,
  rememberedChaptersForNovels,
} from "./goal-targets";
import { recordChapterDownloadDuration } from "./download-eta";
import { migrateLegacyReadAhead } from "./legacy-read-ahead";

const RECONCILE_DELAY_MS = 500;
const PAUSED_RECHECK_MS = 60_000;
const EMPTY_CHAPTER_IDS: ReadonlySet<number> = new Set();

function interactiveAheadChapterIds(
  goal: Exclude<NovelDownloadGoal, { kind: "none" }>,
  windowChapters: readonly LibraryDownloadChapter[],
  anchorChapterId: number | null,
): ReadonlySet<number> {
  if (windowChapters.length === 0) return EMPTY_CHAPTER_IDS;
  if (goal.kind === "keep_ahead") {
    return new Set(windowChapters.map((chapter) => chapter.id));
  }
  const aheadCount = DEFAULT_AUTOMATIC_DOWNLOAD_GOAL.count;
  const anchorIndex =
    anchorChapterId !== null
      ? windowChapters.findIndex((chapter) => chapter.id === anchorChapterId)
      : -1;
  if (goal.kind === "all_remaining") {
    if (anchorIndex >= 0) {
      return new Set(
        windowChapters
          .slice(anchorIndex, anchorIndex + 1 + aheadCount)
          .map((chapter) => chapter.id),
      );
    }
    return new Set(windowChapters.slice(0, aheadCount).map((chapter) => chapter.id));
  }
  return new Set(
    windowChapters
      .slice(anchorIndex + 1, anchorIndex + 1 + aheadCount)
      .map((chapter) => chapter.id),
  );
}

interface DownloadGoalPauseState {
  pause: DownloadGoalPause | null;
}

let started = false;
let pauseState: DownloadGoalPauseState = { pause: null };
let allowedOnce = false;
let pendingNovelIds: Set<number> | "all" | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let pausedRecheck: ReturnType<typeof setTimeout> | null = null;
let running: Promise<void> = Promise.resolve();
const pauseListeners = new Set<() => void>();
/** User cancellations of goal chapters waiting to be persisted as goal exclusions. */
const pendingExclusionIds = new Set<number>();
let exclusionWrite: Promise<void> = Promise.resolve();
/** Goal chapters this service is withdrawing itself; their cancellation is not the user's. */
const withdrawingChapterIds = new Set<number>();
/** Goal chapters this session queued, per novel, so stopping a goal can withdraw them. */
const submittedByNovel = new Map<number, Set<number>>();
/** Goal chapters whose request is still being prepared and not yet visible as queued work. */
const preparingChapterIds = new Set<number>();
const preparingRequestsByNovel = new Map<number, Set<string>>();
const unsubscribers: (() => void)[] = [];

function publishPause(pause: DownloadGoalPause | null): void {
  taskScheduler.setAutomaticWorkPaused(pause !== null);
  if (pauseState.pause === pause) return;
  pauseState = { pause };
  for (const listener of pauseListeners) listener();
}

export function getDownloadGoalPauseSnapshot(): DownloadGoalPauseState {
  return pauseState;
}

export function subscribeDownloadGoalPause(listener: () => void): () => void {
  pauseListeners.add(listener);
  return () => { pauseListeners.delete(listener); };
}

/** Schedules a reconcile for some novels, or for every goal novel when ids are omitted. */
export function reconcileDownloadGoals(novelIds?: readonly number[]): void {
  if (!started) return;
  if (!novelIds) pendingNovelIds = "all";
  else if (pendingNovelIds !== "all") {
    pendingNovelIds ??= new Set();
    for (const id of novelIds) pendingNovelIds.add(id);
  }
  if (timer !== null) return;
  timer = setTimeout(() => {
    timer = null;
    const ids = pendingNovelIds;
    pendingNovelIds = null;
    if (ids === null) return;
    running = running.then(() => runReconcile(ids === "all" ? undefined : [...ids])).catch((error: unknown) => {
      console.warn("[download-goals] could not reconcile download goals:", error);
    });
  }, RECONCILE_DELAY_MS);
}

/** Resolves when every reconcile scheduled so far has finished. */
export async function waitForDownloadGoalReconcile(): Promise<void> {
  while (timer !== null || pendingNovelIds !== null) {
    await new Promise((resolve) => setTimeout(resolve, RECONCILE_DELAY_MS));
  }
  await running;
}

async function currentPause(): Promise<DownloadGoalPause | null> {
  const settings = useDownloadGoalSettingsStore.getState();
  return automaticDownloadPause({
    heldAfterRestore: isDownloadGoalRestoreHoldSet(),
    status: await readDownloadBudgetStatus(),
    allowMobileData: settings.automaticOnMobileData,
    allowedOnce,
  });
}

function schedulePausedRecheck(): void {
  if (pausedRecheck !== null) return;
  pausedRecheck = setTimeout(() => {
    pausedRecheck = null;
    reconcileDownloadGoals();
  }, PAUSED_RECHECK_MS);
}

function isOwned(chapter: LibraryDownloadChapter): boolean {
  return chapter.isDownloadQueued || preparingChapterIds.has(chapter.id) || isChapterDownloadQueued(chapter.id);
}

function activeFilterNow() {
  const { automaticGoal, automaticActiveWindow } = useDownloadGoalSettingsStore.getState();
  return automaticDownloadActiveFilter(automaticGoal, automaticActiveWindow);
}

function persistExclusions(chapterIds: readonly number[]): Promise<void> {
  for (const id of chapterIds) pendingExclusionIds.add(id);
  exclusionWrite = exclusionWrite.then(async () => {
    const ids = [...pendingExclusionIds];
    pendingExclusionIds.clear();
    if (ids.length > 0) await excludeChaptersFromDownloadGoals(ids);
  }).catch((error: unknown) => console.warn("[download-goals] could not save goal exclusions:", error));
  return exclusionWrite;
}

async function runReconcile(novelIds: number[] | undefined): Promise<void> {
  await exclusionWrite;
  const pause = await currentPause();
  publishPause(pause);
  if (pause !== null) {
    if (pause !== "restore") schedulePausedRecheck();
    return;
  }
  const { automaticGoal: goal, automaticActiveWindow: activeWindow } = useDownloadGoalSettingsStore.getState();
  if (goal.kind === "none") return;
  const activeFilter = automaticDownloadActiveFilter(goal, activeWindow);
  const novels = await listDownloadGoalNovels(activeFilter, novelIds);
  if (novels.length === 0) return;
  await pluginManager.loadInstalledFromDb();
  const failed = new Set(getChapterDownloadFailureSnapshot().map((row) => row.chapterId));
  // Candidates come most recently read first, so the first read one is the novel to keep ready first.
  const [latest] = novelIds ? await listDownloadGoalNovels(activeFilter) : novels;
  const focusNovelId = latest?.lastReadAt != null ? latest.id : undefined;
  const currentSettings = useDownloadGoalSettingsStore.getState();
  if (currentSettings.automaticGoal !== goal || currentSettings.automaticActiveWindow !== activeWindow) return;
  const installedNovels = novels.flatMap((novel) => {
    const plugin = pluginManager.getPlugin(novel.pluginId);
    return plugin ? [{ novel, pluginName: plugin.name }] : [];
  });
  if (installedNovels.length === 0) return;
  const activeReaderNovelId = getActiveReaderNovelId();
  const activeReaderChapterId = getActiveReaderChapterId();
  const targetNovelIds = installedNovels.map(({ novel }) => novel.id);
  const storedLastRead = useReaderStore.getState().lastReadChapterByNovel;
  const lastReadByNovel =
    activeReaderNovelId !== null && activeReaderChapterId !== null
      ? { ...storedLastRead, [activeReaderNovelId]: activeReaderChapterId }
      : storedLastRead;
  const remembered = rememberedChaptersForNovels(
    targetNovelIds,
    lastReadByNovel,
  );
  const [windowsByNovel, excludedIds] = await Promise.all([
    listDownloadGoalWindowChapters(targetNovelIds, goal, remembered),
    listDownloadGoalExcludedChapterIdsByNovels(targetNovelIds),
  ]);
  const afterSettings = useDownloadGoalSettingsStore.getState();
  if (afterSettings.automaticGoal !== goal || afterSettings.automaticActiveWindow !== activeWindow) return;
  const excluded = new Set(excludedIds);
  const currentActiveReaderNovelId = getActiveReaderNovelId();
  const currentActiveReaderChapterId = getActiveReaderChapterId();
  for (const { novel, pluginName } of installedNovels) {
    const windowChapters = windowsByNovel.get(novel.id) ?? [];
    const interactiveIds =
      novel.id === currentActiveReaderNovelId
        ? interactiveAheadChapterIds(goal, windowChapters, currentActiveReaderChapterId)
        : EMPTY_CHAPTER_IDS;
    const interactiveCandidates =
      interactiveIds.size > 0
        ? windowChapters.filter(
            (chapter) =>
              interactiveIds.has(chapter.id) &&
              !hasStoredChapterContent(chapter) &&
              !excluded.has(chapter.id) &&
              !failed.has(chapter.id),
          )
        : [];
    const activeInScheduler =
      interactiveCandidates.length > 0
        ? promoteQueuedChapterDownloads(
            interactiveCandidates.map((chapter) => chapter.id),
            "interactive",
          )
        : EMPTY_CHAPTER_IDS;
    const interactivePending = interactiveCandidates.filter(
      (chapter) => !activeInScheduler.has(chapter.id) && !preparingChapterIds.has(chapter.id),
    );
    const interactivePendingIds = new Set(interactivePending.map((chapter) => chapter.id));
    const targets = partitionGoalTargets(
      windowChapters,
      isOwned,
      (chapter) => excluded.has(chapter.id) || failed.has(chapter.id),
    );
    const remainingPending = targets.pending.filter((chapter) => !interactivePendingIds.has(chapter.id));
    if (interactivePending.length > 0) {
      submitGoalWork(novel, pluginName, interactivePending, true, true);
    }
    if (remainingPending.length > 0) {
      submitGoalWork(novel, pluginName, remainingPending, novel.id === focusNovelId, false);
    }
  }
}

function submitGoalWork(
  novel: DownloadGoalNovel,
  pluginName: string,
  chapters: readonly LibraryDownloadChapter[],
  focus: boolean,
  interactive: boolean,
): void {
  const locale = useAppearanceStore.getState().appLocale;
  const jobs: ChapterDownloadJob[] = chapters.map((chapter) => ({
    id: chapter.id,
    pluginId: novel.pluginId,
    pluginName,
    chapterPath: chapter.path,
    chapterName: chapter.name,
    chapterNumber: chapter.chapterNumber ?? undefined,
    contentType: chapter.contentType,
    novelId: novel.id,
    novelName: novel.name,
    novelPath: novel.path,
    // Ahead chapters for the actively read novel are UI interactions and jump to the front of the queue.
    priority: interactive ? "interactive" : focus ? "deferred" : "background",
    goal: true,
    ...(interactive ? { serverLane: true as const } : {}),
    title: translate(locale, "tasks.task.downloadChapter", { name: chapter.name }),
  }));
  const submitted = submittedByNovel.get(novel.id) ?? new Set<number>();
  for (const job of jobs) { submitted.add(job.id); preparingChapterIds.add(job.id); }
  submittedByNovel.set(novel.id, submitted);
  const title = translate(locale, "downloadGoals.task.title", { name: novel.name });
  const handle = submitChapterDownloadRequest({
    key: JSON.stringify([
      "download-goal",
      interactive ? "interactive" : "goal",
      novel.id,
      jobs.map((job) => job.id),
    ]),
    title,
    novelIds: [novel.id],
    total: jobs.length,
    prepare: async (signal) => {
      // Active reader ahead chapters start immediately on the server lane without waiting for a full catalog listing.
      const planned = interactive ? jobs : await planServerLaneJobs(novel, jobs, signal);
      return { jobs: planned, materializeAllTasks: true, title, total: planned.length };
    },
  });
  const requests = preparingRequestsByNovel.get(novel.id) ?? new Set<string>();
  requests.add(handle.id);
  preparingRequestsByNovel.set(novel.id, requests);
  const settle = () => {
    for (const job of jobs) preparingChapterIds.delete(job.id);
    requests.delete(handle.id);
  };
  void handle.materialized.then(settle, settle);
  void handle.promise.catch(() => undefined);
}

/** Explicitly resumes stopped novels under the current global policy without clearing their chapter exclusions or queued work. */
export async function resumeStoppedDownloadGoals(novelIds: readonly number[]): Promise<number> {
  const resumed = await resumeStoppedNovelDownloadGoals(novelIds);
  if (resumed.length > 0) reconcileDownloadGoals(resumed);
  return resumed.length;
}

/** The user paused automatic downloads for these novels; downloaded content is kept. */
export async function stopDownloadGoals(novelIds: readonly number[]): Promise<void> {
  await setNovelDownloadGoals(novelIds, { kind: "none" });
  await withdrawDownloadGoalWork(novelIds);
}

/** Removing a novel from the library ends its goal; queued goal work is withdrawn, downloads are kept. */
export async function removeDownloadGoals(novelIds: readonly number[]): Promise<void> {
  await setNovelDownloadGoals(novelIds, null);
  await withdrawDownloadGoalWork(novelIds);
}

/** Queued goal chapters for the novels, from this session's submissions and restored automatic tasks. */
function queuedGoalChapterIds(novelIds: readonly number[]): number[] {
  const wanted = new Set(novelIds);
  const ids = new Set<number>();
  for (const novelId of novelIds) for (const id of submittedByNovel.get(novelId) ?? []) ids.add(id);
  for (const record of taskScheduler.getSnapshot().records) {
    const chapterId = record.subject?.chapterId;
    if (record.kind === "chapter.download" && record.automatic && record.status === "queued" &&
        chapterId !== undefined && record.subject?.novelId !== undefined && wanted.has(record.subject.novelId)) {
      ids.add(chapterId);
    }
  }
  return [...ids].filter(isChapterDownloadQueued);
}

/** Cancels queued automatic work after another transaction already cleared the persisted goal. */
export async function withdrawDownloadGoalWork(novelIds: readonly number[]): Promise<void> {
  for (const novelId of novelIds) {
    for (const requestId of preparingRequestsByNovel.get(novelId) ?? []) cancelChapterDownloadRequest(requestId);
    preparingRequestsByNovel.delete(novelId);
  }
  const ids = queuedGoalChapterIds(novelIds).filter((id) => getChapterDownloadStatus(id)?.kind !== "running");
  for (const novelId of novelIds) submittedByNovel.delete(novelId);
  if (ids.length === 0) return;
  for (const id of ids) withdrawingChapterIds.add(id);
  try {
    await discardQueuedChapterDownloads(ids);
    await cancelChapterDownloadTasks(ids);
  } finally {
    for (const id of ids) withdrawingChapterIds.delete(id);
  }
}

/**
 * Called after the user deleted these chapters' downloads. Deleted chapters stay out of automatic work;
 * returns the covered novels so the caller can offer to pause their automatic downloads.
 */
export async function noteDownloadDeletion(chapterIds: readonly number[]): Promise<number[]> {
  await persistExclusions(chapterIds);
  return listGoalNovelIdsForDownloadScope("chapter", chapterIds, activeFilterNow());
}

/** "Allow once": lifts the mobile-data and battery budgets until the app restarts. */
export function allowAutomaticDownloadsOnce(): void {
  allowedOnce = true;
  reconcileDownloadGoals();
}

/** Resumes goals that a device restore held. */
export function resumeDownloadGoalsAfterRestore(): void {
  clearDownloadGoalRestoreHold();
  reconcileDownloadGoals();
}

function lastReadChanges(next: Record<number, number>, previous: Record<number, number>): number[] {
  const ids: number[] = [];
  for (const key of Object.keys(next)) {
    const id = Number(key);
    if (next[id] !== previous[id]) ids.push(id);
  }
  return ids;
}

/** Starts goal reconciliation after the restored download queue has been reattached. */
export function startDownloadGoals(): void {
  if (started) return;
  started = true;
  unsubscribers.push(
    taskScheduler.subscribeEvents(recordChapterDownloadDuration),
    useReaderStore.subscribe((state, previous) => {
      if (isApplyingSharedReaderResume() || state.lastReadChapterByNovel === previous.lastReadChapterByNovel) return;
      const changed = lastReadChanges(state.lastReadChapterByNovel, previous.lastReadChapterByNovel);
      if (changed.length) reconcileDownloadGoals(changed);
    }),
    subscribeActiveReaderSession((session) => {
      if (session) reconcileDownloadGoals([session.novelId]);
    }),
    useDownloadGoalSettingsStore.subscribe((state, previous) => {
      if (state.automaticGoal !== previous.automaticGoal ||
          state.automaticActiveWindow !== previous.automaticActiveWindow ||
          state.automaticOnMobileData !== previous.automaticOnMobileData) reconcileDownloadGoals();
    }),
    useNetworkStore.subscribe((state, previous) => {
      if (state.revision !== previous.revision) reconcileDownloadGoals();
    }),
    subscribeUpdatesIndexChanges((event) => {
      if (event.reason === "read-progress" || event.reason === "novel-sync") reconcileDownloadGoals();
    }),
    subscribeChapterDownloadFailuresCleared(() => reconcileDownloadGoals()),
    subscribeChapterDownloads((event) => {
      if (event.job.goal && event.status.kind === "cancelled" && !withdrawingChapterIds.has(event.job.id) &&
          (typeof document === "undefined" || document.visibilityState === "visible")) {
        void persistExclusions([event.job.id]);
      }
    }),
  );
  void waitForChapterDownloadQueueRestoration()
    .then(() => refreshChapterDownloadFailures())
    .catch((error: unknown) => console.warn("[download-goals] could not read download failures:", error))
    .then(() => migrateLegacyReadAhead())
    .catch((error: unknown) => console.warn("[download-goals] could not carry over the read-ahead setting:", error))
    .then(() => reconcileDownloadGoals());
}

function subscribeChapterDownloadFailuresCleared(listener: () => void): () => void {
  let previous = new Set(getChapterDownloadFailureSnapshot().map((row) => row.chapterId));
  return subscribeChapterDownloadFailures(() => {
    const current = new Set(getChapterDownloadFailureSnapshot().map((row) => row.chapterId));
    const cleared = [...previous].some((id) => !current.has(id));
    previous = current;
    if (cleared) listener();
  });
}

/** Test hook: forget all module state. */
export function resetDownloadGoalsForTests(): void {
  for (const unsubscribe of unsubscribers.splice(0)) unsubscribe();
  if (timer !== null) clearTimeout(timer);
  if (pausedRecheck !== null) clearTimeout(pausedRecheck);
  timer = null; pausedRecheck = null; pendingNovelIds = null;
  started = false; allowedOnce = false; pauseState = { pause: null };
  running = Promise.resolve();
  pendingExclusionIds.clear(); exclusionWrite = Promise.resolve(); withdrawingChapterIds.clear();
  submittedByNovel.clear(); preparingChapterIds.clear(); preparingRequestsByNovel.clear();
}
