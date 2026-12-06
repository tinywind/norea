import type { ScraperExecutorId } from "./scraper-queue";
import type { SourceAccessBlock } from "./source-access-gate";
import type { VpnDownloadWorkerRef } from "./vpn-download-types";
import type { DownloadFailureStops } from "./download-failure-stop";

export type TaskLane = "main" | "source";

export type TaskNotificationGroupKey =
  | "appUpdate"
  | "backup"
  | "contentSync"
  | "downloads"
  | "libraryMetadata"
  | "libraryUpdates"
  | "search";

export function taskNotificationGroupForKind(
  kind: TaskKind,
): TaskNotificationGroupKey | null {
  switch (kind) {
    case "app.downloadDevUpdate":
      return "appUpdate";
    case "backup.auto":
      return "backup";
    case "chapter.download":
    case "chapter.repairMedia":
      return "downloads";
    case "library.refreshNovels":
    case "source.refreshNovel":
      return "libraryMetadata";
    case "library.checkUpdates":
    case "source.checkLibraryUpdates":
      return "libraryUpdates";
    case "source.globalSearch":
    case "source.search":
      return "search";
    default:
      return null;
  }
}

export const TASK_PRIORITIES = [
  "interactive",
  "user",
  "normal",
  "deferred",
  "background",
] as const;

export type TaskPriority = (typeof TASK_PRIORITIES)[number];

export type TaskStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled";

export type MainTaskKind =
  | "app.downloadDevUpdate"
  | "backup.export"
  | "backup.auto"
  | "backup.restore"
  | "library.addServerWorks"
  | "library.checkUpdates"
  | "library.refreshNovels"
  | "maintenance.clearLibraryMembership"
  | "maintenance.clearDownloadedContent"
  | "maintenance.clearWebViewCache"
  | "maintenance.clearReadingProgress"
  | "maintenance.clearUpdates"
  | "repository.add"
  | "repository.remove"
  | "repository.refreshIndex"
  | "plugin.install"
  | "plugin.uninstall";

export type MainLaneTaskKind = MainTaskKind;

export type SourceTaskKind =
  | "source.clearCookies"
  | "source.openSite"
  | "source.openNovel"
  | "source.previewNovel"
  | "source.mergeNovel"
  | "source.listPopular"
  | "source.listLatest"
  | "source.search"
  | "source.refreshNovel"
  | "source.checkLibraryUpdates"
  | "source.globalSearch";

export type ChapterTaskKind =
  | "chapter.download"
  | "chapter.repairMedia"
  | "chapter.deleteDownload";

export type TaskKind = MainLaneTaskKind | SourceTaskKind | ChapterTaskKind;

export interface TaskSource {
  id: string;
  name: string;
}

/** A composed chapter's original network route; its subject keeps the local storage owner. */
export interface TaskSourceRoute {
  source: TaskSource;
  sourceAccessVerificationKey?: string;
  sourceCooldownKey?: string;
}

export interface TaskSubject {
  batchId?: string;
  batchTitle?: string;
  chapterId?: number;
  chapterName?: string;
  chapterNumber?: string;
  contentType?: string;
  categoryId?: number | null;
  novelId?: number;
  novelName?: string;
  novelPath?: string;
  path?: string;
  pluginId?: string;
  url?: string;
}

export interface TaskProgress {
  current: number;
  total?: number;
}

export type ChapterDownloadPhase =
  | "local"
  | "server-lookup"
  | "server-download"
  | "source-download";

export interface TaskRecord {
  id: string;
  lane: TaskLane;
  kind: TaskKind;
  priority: TaskPriority;
  title: string;
  source?: TaskSource;
  vpnWorker?: VpnDownloadWorkerRef;
  subject?: TaskSubject;
  status: TaskStatus;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  progress?: TaskProgress;
  queueIndex?: number;
  queueSize?: number;
  detail?: string;
  chapterDownloadPhase?: ChapterDownloadPhase;
  waitingForNetwork?: boolean;
  /** When an automatic retry waits for its backoff, the time it becomes eligible to start. */
  retryAt?: number;
  /** Download-goal work that waits while automatic downloads are paused by a budget. */
  automatic?: boolean;
  error?: string;
  canCancel: boolean;
  canRetry: boolean;
}

export type TaskMoveTarget = "top" | "up" | "down" | "bottom";

export type TaskQueueSortMode = "oldest" | "newest" | "priority" | "title";

export type SourceQueueSortMode =
  | "sourceName"
  | "oldestTask"
  | "newestTask"
  | "queuedCount";

export interface TaskSnapshot {
  downloadFailureStops?: DownloadFailureStops;
  pausedTaskGroups?: TaskNotificationGroupKey[];
  pausedSourceIds: string[];
  records: TaskRecord[];
  recordLimit: number;
  recordsTruncated: boolean;
  sourceQueueLimit: number;
  sourceQueueOrder: string[];
  sourceQueuesTotal: number;
  sourceQueuesTruncated: boolean;
  sourceQueuesPaused: boolean;
  sourceAccessBlocks: SourceAccessBlock[];
  total: number;
  running: number;
  queued: number;
  failed: number;
  succeeded: number;
  cancelled: number;
}

export interface TaskEvent {
  task: TaskRecord;
  previousStatus: TaskStatus | null;
}

export interface TaskRunContext {
  confirmSourceAccess?: () => boolean;
  executor?: ScraperExecutorId;
  setSourceAccessUrl?: (url: string) => boolean;
  shouldYield?: () => boolean;
  signal: AbortSignal;
  sourceAccessVerification?: boolean;
  taskId: string;
  setDetail: (detail: string) => void;
  setChapterDownloadPhase?: (phase: ChapterDownloadPhase) => void;
  setProgress: (progress: TaskProgress | undefined) => void;
  /** Returns false when the task must return so the scheduler can requeue it behind source gates. */
  tryStartSourceAccess?: (route?: TaskSourceRoute) => boolean;
}

export interface TaskRetryDecision {
  delayMs: number;
  detail?: string;
}

export interface TaskSpec<T> {
  lane: TaskLane;
  kind: TaskKind;
  title: string;
  priority?: TaskPriority;
  source?: TaskSource;
  vpnWorker?: VpnDownloadWorkerRef;
  subject?: TaskSubject;
  dedupeKey?: string;
  canCancel?: boolean;
  canRetry?: boolean;
  retryManually?: () => TaskHandle<T>;
  /** A fresh automatic retry stays queued until this time; a higher-priority request starts it sooner. */
  notBefore?: number;
  /** Download-goal work; an explicit request for the same task clears it. */
  automatic?: boolean;
  /**
   * Check and download content-server bodies before entering a source executor.
   * Only a confirmed missing body may move the same task to its source route;
   * server errors remain failures and never authorize source access.
   */
  serverLane?: boolean;
  canCompleteWithoutSourceAccess?: boolean;
  exclusive?: boolean;
  requiresForegroundExecutor?: boolean;
  resolveSourceAccessUrl?: () => string | Promise<string>;
  sourceAccessScopeKey?: string;
  sourceAccessVerificationKey?: string;
  sourceCooldownKey?: string;
  sourceCooldownMs?: number;
  /** Called only after a non-cancelled run has settled; retains the task and its promise. */
  retry?: (error: unknown, attempt: number) => TaskRetryDecision | null;
  run: (context: TaskRunContext) => Promise<T>;
}

export interface MainTaskSpec<T> extends Omit<TaskSpec<T>, "lane" | "source"> {
  kind: MainLaneTaskKind;
}

export interface SourceTaskSpec<T> extends Omit<TaskSpec<T>, "lane"> {
  kind: SourceTaskKind | ChapterTaskKind;
  source: TaskSource;
}

export interface TaskHandle<T> {
  id: string;
  promise: Promise<T>;
}

export interface TaskCancelOptions {
  discardQueued?: boolean;
  sourceId?: string;
  workKey?: string;
}
