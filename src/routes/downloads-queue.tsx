import { Button, Popover, Progress, Stack, Text, VisuallyHidden } from "@mantine/core";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
  type UIEvent,
} from "react";
import { PageFrame, PageHeader, StateView } from "../components/AppFrame";
import { ConsoleStatusDot } from "../components/ConsolePrimitives";
import { IconButton } from "../components/IconButton";
import {
  ChapterDownloadFailureAttention,
  ChapterDownloadRetryingStatus,
} from "../components/downloads/ChapterDownloadFailureAttention";
import { BackupFolderAttention, useBackupFolderUnavailable } from "../components/BackupFolderAttention";
import { DevUpdateDownloadCard } from "../components/downloads/DevUpdateDownloadCard";
import { DownloadFailureStopNotice } from "../components/downloads/DownloadFailureStopNotice";
import { DownloadRecoveryStatus } from "../components/downloads/DownloadRecoveryStatus";
import { DownloadGoalAttention } from "../components/downloads/DownloadGoalAttention";
import { DownloadGoalWorkLine } from "../components/DownloadGoalWorkLine";
import { SourceAccessBannerGroup } from "../components/SourceAccessBanner";
import { groupSourceAccessBanners } from "../components/downloads/source-access-groups";
import { DownloadWorkStatusLabel, type DownloadWorkStatus } from "../components/downloads/DownloadWorkStatusLabel";
import { VpnDownloadAttention } from "../components/downloads/VpnDownloadAttention";
import { VpnDownloadLaunchDialog } from "../components/downloads/VpnDownloadLaunchDialog";
import { VpnDownloadWorkRow, vpnDownloadWorks } from "../components/downloads/VpnDownloadWorks";
import { useConfirm } from "../components/ui/ConfirmDialog";
import { StatusAlert } from "../components/ui/StatusAlert";
import { goalNovelIdsOf, stopsGoalsLine, useCancelDownloadTask } from "../components/downloads/use-cancel-goal-work";
import {
  ChevronDownIcon,
  CloseIcon,
  DownloadsIcon,
  PauseIcon,
  PlayIcon,
  RetryIcon,
  SettingsIcon,
  SortIcon,
  TrashIcon,
  VpnIcon,
  WarningIcon,
} from "../components/ui/icons";
import { OverflowMenu, type OverflowMenuItem } from "../components/ui/OverflowMenu";
import { ResponsiveSheet } from "../components/ui/ResponsiveSheet";
import { useTranslation, type TranslationKey } from "../i18n";
import {
  getDownloadGoalPauseSnapshot,
  stopDownloadGoals,
  subscribeDownloadGoalPause,
} from "../lib/download-goals/goal-service";
import { describeError, userFacingErrorKey } from "../lib/errors";
import { parseDownloadsSearch } from "../lib/route-search";
import { cancelChapterDownloadBatches, resumeChapterDownloadQueueAfterFailure } from "../lib/tasks/chapter-download";
import {
  isChapterMediaVerificationFailure,
  isIncompleteMediaFailure,
  isServerChapterMissingFailure,
  isServerChapterMissingWithoutSourceFailure,
} from "../lib/tasks/download-failure";
import { chapterDownloadFailureAttention } from "../lib/tasks/chapter-download-failure-attention";
import { forgetChapterDownloadFailures } from "../lib/tasks/chapter-download-failures";
import { cancelChapterDownloadRequest } from "../lib/tasks/chapter-download-requests";
import {
  useChapterDownloadFailureSnapshot,
  useChapterDownloadRequestSnapshot,
  useTaskSnapshot,
  useVpnDownloadRuntimeSnapshot,
} from "../lib/tasks/hooks";
import { vpnDownloadAttention } from "../lib/tasks/vpn-download-notifications";
import { pauseVpnDownloadRun, resumeVpnDownloadRun, cancelVpnDownloadRun } from "../lib/tasks/vpn-download-runtime";
import { isDownloadWorkTask, workProgress } from "../lib/tasks/work-progress";
import { sourceAccessBlockSourceNames } from "../lib/tasks/source-access-coordinator";
import { taskNotificationGroupForKind } from "../lib/tasks/task-types";
import {
  taskWorkQueueKey,
  taskScheduler,
  type SourceAccessBlock,
  type SourceQueueSortMode,
  type TaskPriority,
  type TaskQueueSortMode,
  type TaskRecord,
  type TaskSnapshot,
  type TaskStatus,
} from "../lib/tasks/scheduler";
import {
  normalizeFontScalePercent,
  useAppearanceStore,
} from "../store/appearance";
import { useDevUpdatesStore } from "../store/dev-updates";
import "../styles/tasks.css";

const TASK_ROW_HEIGHT = 72;
const TASK_ROW_OVERSCAN = 8;
const TASK_VIRTUAL_FALLBACK_ROWS = 14;
const TASK_VIRTUALIZATION_THRESHOLD = 80;
/** How long an attention focus request waits for its items to load before it is dropped. */
const ATTENTION_FOCUS_TIMEOUT_MS = 3_000;

const ACTIVE_STATUSES = new Set<TaskStatus>(["queued", "running"]);

function taskErrorSummaryKey(error: string, kind: TaskRecord["kind"]): TranslationKey {
  if (isServerChapterMissingWithoutSourceFailure(error)) return "tasks.error.serverMissingNoSource";
  if (isServerChapterMissingFailure(error)) return "tasks.error.serverMissing";
  const key = userFacingErrorKey(error);
  if (key === "errors.forbidden" || key === "errors.siteAccess") return key;
  if (isIncompleteMediaFailure(error) || isChapterMediaVerificationFailure(error)) {
    return "tasks.error.mediaIncomplete";
  }
  if (key !== "errors.generic") return key;
  return kind === "chapter.download" ? "tasks.error.download" : "tasks.error.generic";
}

/** Which side a failed chapter download was using; a chapter the server lacks already names the server. */
function taskErrorOriginKey(task: TaskRecord): TranslationKey | null {
  if (task.kind !== "chapter.download" || !task.error || isServerChapterMissingFailure(task.error)) return null;
  switch (task.chapterDownloadPhase) {
    case "server-lookup":
    case "server-download":
      return "tasks.error.fromServer";
    case "source-download":
      return "tasks.error.fromSource";
    default:
      return null;
  }
}

/** A failure as one plain sentence; the raw error stays one tap away for reports. */
function TaskErrorLine({ error, kind, task }: { error: string; kind: TaskRecord["kind"]; task?: TaskRecord }) {
  const { t } = useTranslation();
  const message = t(taskErrorSummaryKey(error, kind));
  const originKey = task ? taskErrorOriginKey(task) : null;
  return (
    <div className="norea-task-row-error">
      <WarningIcon className="norea-task-row-error-icon" />
      <span className="norea-task-row-error-text">{originKey ? t(originKey, { message }) : message}</span>
      <Popover position="bottom-start" shadow="md">
        <Popover.Target>
          <button
            className="norea-task-row-error-details"
            type="button"
          >
            {t("common.details")}
          </button>
        </Popover.Target>
        <Popover.Dropdown>
          <Text className="norea-task-row-error-raw" size="sm">{error}</Text>
        </Popover.Dropdown>
      </Popover>
    </div>
  );
}

type SourceTaskGroup = {
  sourceId: string;
  sourceName: string;
  tasks: TaskRecord[];
};

type SourceWorkTaskGroup = {
  queueIndex: number;
  tasks: TaskRecord[];
  title: string;
  workKey: string;
};

type SourceTaskGroupItem =
  | { type: "task"; task: TaskRecord }
  | { type: "work"; group: SourceWorkTaskGroup };

/** A novel's chapter downloads from one source, shown as one row of the Downloads list. */
type NovelWork = {
  group: SourceWorkTaskGroup;
  key: string;
  sourceId: string;
  sourceName: string;
  /** Every listed task of the novel's source, for the source-wide actions in its overflow. */
  sourceTasks: TaskRecord[];
};

type ChapterDownloadTaskHeading = {
  chapterLabel: string;
  novelName: string;
  title: string;
};

function isRetryWaiting(task: TaskRecord): boolean {
  return task.status === "queued" && task.retryAt !== undefined;
}

function RetryCountdown({ retryAt }: { retryAt: number }) {
  const { t } = useTranslation();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [retryAt]);
  const seconds = Math.max(1, Math.ceil((retryAt - now) / 1_000));
  const time = seconds < 60
    ? t("time.secondsShort", { count: seconds })
    : t("time.minutesShort", { count: Math.ceil(seconds / 60) });
  return (
    <Text className="norea-task-row-detail" component="span" lineClamp={1} role="status">
      {t("tasks.retryingIn", { time })}
    </Text>
  );
}

function isActiveTask(task: TaskRecord): boolean {
  return ACTIVE_STATUSES.has(task.status);
}

function taskQueueStatusRank(status: TaskStatus): number {
  switch (status) {
    case "running":
      return 0;
    case "queued":
      return 1;
    case "failed":
      return 2;
    case "cancelled":
      return 3;
    case "succeeded":
      return 4;
  }
}

function taskQueuePriorityRank(priority: TaskPriority): number {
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

function taskQueueKey(task: TaskRecord): string {
  return task.lane === "main"
    ? "main"
    : `source:${task.source?.id ?? "unknown"}`;
}

function compareTaskQueueOrder(left: TaskRecord, right: TaskRecord): number {
  const status =
    taskQueueStatusRank(left.status) - taskQueueStatusRank(right.status);
  if (status !== 0) return status;

  if (
    left.status === "queued" &&
    right.status === "queued" &&
    taskQueueKey(left) === taskQueueKey(right) &&
    left.queueIndex !== undefined &&
    right.queueIndex !== undefined
  ) {
    return left.queueIndex - right.queueIndex;
  }

  if (isActiveTask(left) && isActiveTask(right)) {
    const priority =
      taskQueuePriorityRank(left.priority) -
      taskQueuePriorityRank(right.priority);
    if (priority !== 0) return priority;
    return left.createdAt - right.createdAt;
  }

  return right.createdAt - left.createdAt;
}

function taskStatusKey(status: TaskStatus): TranslationKey {
  switch (status) {
    case "queued":
      return "tasks.status.queued";
    case "running":
      return "tasks.status.running";
    case "succeeded":
      return "tasks.status.succeeded";
    case "failed":
      return "tasks.status.failed";
    case "cancelled":
      return "tasks.status.cancelled";
  }
}

function statusTone(
  status: TaskStatus,
): "active" | "done" | "error" | "idle" | "warning" {
  switch (status) {
    case "queued":
      return "idle";
    case "running":
      return "active";
    case "succeeded":
      return "done";
    case "failed":
      return "error";
    case "cancelled":
      return "warning";
  }
}

function progressLabel(task: TaskRecord): string | null {
  const progress = task.progress;
  if (!progress?.total) return null;
  return `${progress.current}/${progress.total}`;
}

function chapterDownloadTaskHeading(
  task: TaskRecord,
): ChapterDownloadTaskHeading | null {
  if (task.kind !== "chapter.download") return null;
  const novelName = task.subject?.novelName?.trim();
  const chapterNumber = task.subject?.chapterNumber?.trim();
  const chapterName = task.subject?.chapterName?.trim();
  const chapterLabelSource = chapterNumber || chapterName;
  if (!novelName || !chapterLabelSource) return null;
  const chapterLabel = chapterNumber
    ? chapterNumber.startsWith("#")
      ? chapterNumber
      : `#${chapterNumber}`
    : chapterLabelSource;
  return {
    chapterLabel,
    novelName,
    title: `${novelName} - ${chapterLabel}`,
  };
}

function sourceWorkTaskTitle(task: TaskRecord): string {
  const novelName = task.subject?.novelName?.trim();
  if (novelName) return novelName;
  const novelPath = task.subject?.novelPath?.trim();
  if (novelPath) return novelPath;
  return task.title;
}

function groupSourceTasksByWork(tasks: TaskRecord[]): SourceTaskGroupItem[] {
  const items: SourceTaskGroupItem[] = [];
  const groupsByKey = new Map<string, SourceWorkTaskGroup>();

  for (const task of tasks) {
    const workKey = taskWorkQueueKey(task.subject);
    if (!workKey) {
      items.push({ type: "task", task });
      continue;
    }

    const group = groupsByKey.get(workKey);
    if (group) {
      group.queueIndex = Math.min(group.queueIndex, task.queueIndex ?? Infinity);
      group.tasks.push(task);
    } else {
      const nextGroup = {
        queueIndex: task.queueIndex ?? Infinity,
        tasks: [task],
        title: sourceWorkTaskTitle(task),
        workKey,
      };
      groupsByKey.set(workKey, nextGroup);
      items.push({ type: "work", group: nextGroup });
    }
  }

  return items.sort((left, right) => {
    const leftIndex = left.type === "work" ? left.group.queueIndex : left.task.queueIndex ?? Infinity;
    const rightIndex = right.type === "work" ? right.group.queueIndex : right.task.queueIndex ?? Infinity;
    return leftIndex - rightIndex;
  });
}

function sourceWorkOpenKey(sourceId: string, workKey: string): string {
  return `${sourceId}::${workKey}`;
}

function activeSourceTaskCounts(records: TaskRecord[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const task of records) {
    const sourceId = task.source?.id;
    if (task.lane !== "source" || !sourceId || !isActiveTask(task)) continue;
    counts.set(sourceId, (counts.get(sourceId) ?? 0) + 1);
  }
  return counts;
}

function hasBlockingSourceTask(
  task: TaskRecord,
  sourceActiveTaskCounts: Map<string, number>,
): boolean {
  if (task.priority !== "background" || task.status !== "queued") {
    return false;
  }
  const sourceId = task.source?.id;
  if (!sourceId) return false;
  return (sourceActiveTaskCounts.get(sourceId) ?? 0) > 1;
}

function isSourceQueuePaused(task: TaskRecord, snapshot: TaskSnapshot): boolean {
  if (task.kind === "source.openSite" || !isActiveTask(task)) return false;
  if (task.kind === "chapter.download" || task.kind === "chapter.repairMedia") {
    return Boolean(
      task.source &&
        (snapshot.sourceQueuesPaused ||
          snapshot.pausedSourceIds.includes(task.source.id)),
    );
  }
  const group = taskNotificationGroupForKind(task.kind);
  return group !== null && Boolean(snapshot.pausedTaskGroups?.includes(group));
}

function hasCancellableActiveTask(records: TaskRecord[]): boolean {
  return records.some((task) => task.canCancel && isActiveTask(task));
}

function cancellableActiveTaskCount(records: TaskRecord[]): number {
  return records.filter((task) => task.canCancel && isActiveTask(task)).length;
}

function activeChapterDownloadBatchIds(records: TaskRecord[]): string[] {
  const batchIds = new Set<string>();
  for (const task of records) {
    if (task.kind !== "chapter.download" || !isActiveTask(task)) continue;
    const batchId = task.subject?.batchId;
    if (batchId) batchIds.add(batchId);
  }
  return [...batchIds];
}

function hasQueuedTask(records: TaskRecord[]): boolean {
  return records.some((task) => task.status === "queued");
}

function useLiveTaskRecord(task: TaskRecord): TaskRecord {
  const [liveTask, setLiveTask] = useState(task);

  useEffect(() => {
    setLiveTask(task);
  }, [task]);

  useEffect(
    () =>
      taskScheduler.subscribeEvents((event) => {
        if (event.task.id === task.id) {
          setLiveTask(event.task);
        }
      }),
    [task.id],
  );

  return liveTask.id === task.id ? liveTask : task;
}

const TaskRow = memo(function TaskRow({
  blockingSourceTask,
  onSelect,
  selected,
  sourcePaused,
  sourceQueuesPaused,
  task,
  withinWork = false,
}: {
  blockingSourceTask: boolean;
  onSelect: () => void;
  selected: boolean;
  sourcePaused: boolean;
  sourceQueuesPaused: boolean;
  task: TaskRecord;
  /** Inside a novel's group: the group already names the novel, source and waiting state. */
  withinWork?: boolean;
}) {
  const { t } = useTranslation();
  const cancelTask = useCancelDownloadTask();
  const currentTask = useLiveTaskRecord(task);
  const label = withinWork && currentTask.status === "queued" ? null : progressLabel(currentTask);
  const chapterHeading = chapterDownloadTaskHeading(currentTask);
  const chapterNumber = currentTask.subject?.chapterNumber?.trim().replace(/^#/, "");
  const workChapterTitle = withinWork && currentTask.kind === "chapter.download"
    ? [chapterNumber ? t("novel.chapterShort", { number: chapterNumber }) : null, currentTask.subject?.chapterName?.trim()]
      .filter(Boolean).join(" · ")
    : "";
  const canMove =
    currentTask.status === "queued" &&
    currentTask.queueIndex !== undefined &&
    currentTask.queueSize !== undefined &&
    currentTask.queueSize > 1;
  const showActions = selected || currentTask.status !== "queued";
  const retry = () => {
    const handle = taskScheduler.retry(currentTask.id);
    if (handle) void handle.promise.catch(() => undefined);
  };

  return (
    <div
      className="norea-task-row"
      data-selected={selected ? "true" : undefined}
      data-status={currentTask.status}
    >
      <ConsoleStatusDot
        status={statusTone(currentTask.status)}
        label={t(taskStatusKey(currentTask.status))}
      />
      <div className="norea-task-row-main">
        <button
          aria-pressed={selected}
          className="norea-task-row-select"
          onClick={onSelect}
          type="button"
        >
          <span className="norea-task-row-heading">
            {workChapterTitle ? (
              <Text className="norea-task-row-title" component="span" lineClamp={1}>
                {workChapterTitle}
              </Text>
            ) : chapterHeading ? (
              <span
                className="norea-task-row-title norea-task-row-download-title"
                title={chapterHeading.title}
              >
                <span className="norea-task-row-download-novel">
                  {chapterHeading.novelName}
                </span>
                <span className="norea-task-row-download-chapter">
                  {chapterHeading.chapterLabel}
                </span>
              </span>
            ) : (
              <Text className="norea-task-row-title" component="span" lineClamp={1}>
                {currentTask.title}
              </Text>
            )}
            {label ? <span className="norea-task-progress-text">{label}</span> : null}
          </span>
          {currentTask.source?.name && !withinWork ? (
            <Text className="norea-task-row-meta" component="span" lineClamp={1}>
              {currentTask.source.name}
            </Text>
          ) : null}
          {isRetryWaiting(currentTask) ? (
            <RetryCountdown retryAt={currentTask.retryAt!} />
          ) : sourcePaused ? (
            <Text className="norea-task-row-detail" component="span" lineClamp={1}>
              {sourceQueuesPaused
                ? t("tasks.allSourcesPaused")
                : t("tasks.sourcePaused")}
            </Text>
          ) : currentTask.waitingForNetwork ? (
            <Text className="norea-task-row-detail" component="span" lineClamp={1}>
              {t("network.waiting")}
            </Text>
          ) : blockingSourceTask && !withinWork ? (
            <Text className="norea-task-row-detail" component="span" lineClamp={1}>
              {t("tasks.downloadWaiting")}
            </Text>
          ) : currentTask.detail ? (
            <Text className="norea-task-row-detail" component="span" lineClamp={1}>
              {currentTask.detail}
            </Text>
          ) : null}
        </button>
        {currentTask.error ? (
          <TaskErrorLine error={currentTask.error} kind={currentTask.kind} task={currentTask} />
        ) : null}
        {currentTask.progress && !(withinWork && currentTask.status === "queued") ? (
          <Progress
            className="norea-task-row-progress"
            size="xs"
            value={
              currentTask.progress.total
                ? Math.min(
                    100,
                    (currentTask.progress.current /
                      currentTask.progress.total) *
                      100,
                  )
                : 100
            }
            animated={!currentTask.progress.total}
          />
        ) : null}
      </div>
      <div className="norea-task-row-actions">
        {showActions && canMove ? (
          <OverflowMenu
            label={t("common.more")}
            items={[
              { label: t("tasks.moveTaskTop"), disabled: currentTask.queueIndex === 0,
                onClick: () => taskScheduler.moveQueuedTask(currentTask.id, "top") },
              { label: t("tasks.moveTaskBottom"), disabled: currentTask.queueIndex === currentTask.queueSize! - 1,
                onClick: () => taskScheduler.moveQueuedTask(currentTask.id, "bottom") },
            ]}
          />
        ) : null}
        {showActions && currentTask.canCancel ? (
          <IconButton
            label={t("common.cancel")}
            onClick={() => void cancelTask(currentTask)}
            size="lg"
            tone="danger"
          >
            <CloseIcon />
          </IconButton>
        ) : null}
        {showActions && currentTask.canRetry ? (
          <IconButton label={t("common.retry")} onClick={retry} size="lg">
            <RetryIcon />
          </IconButton>
        ) : null}
      </div>
    </div>
  );
});

function TaskRows({
  className,
  renderTask,
  tasks,
}: {
  className: string;
  renderTask: (task: TaskRecord) => ReactNode;
  tasks: TaskRecord[];
}) {
  if (tasks.length <= TASK_VIRTUALIZATION_THRESHOLD) {
    return <div className={className}>{tasks.map(renderTask)}</div>;
  }

  return (
    <VirtualTaskRows
      className={className}
      renderTask={renderTask}
      tasks={tasks}
    />
  );
}

function VirtualTaskRows({
  className,
  renderTask,
  tasks,
}: {
  className: string;
  renderTask: (task: TaskRecord) => ReactNode;
  tasks: TaskRecord[];
}) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const pendingScrollTopRef = useRef(0);
  const scrollFrameRef = useRef<number | null>(null);
  const fontScalePercent = useAppearanceStore(
    (state) => state.fontScalePercent,
  );
  const taskRowHeight =
    TASK_ROW_HEIGHT * (normalizeFontScalePercent(fontScalePercent) / 100);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(
    taskRowHeight * TASK_VIRTUAL_FALLBACK_ROWS,
  );
  const totalHeight = tasks.length * taskRowHeight;
  const startIndex = Math.max(
    0,
    Math.floor(scrollTop / taskRowHeight) - TASK_ROW_OVERSCAN,
  );
  const endIndex = Math.min(
    tasks.length,
    Math.ceil((scrollTop + viewportHeight) / taskRowHeight) +
      TASK_ROW_OVERSCAN,
  );
  const visibleTasks = tasks.slice(startIndex, endIndex);
  const offsetY = startIndex * taskRowHeight;

  useEffect(() => {
    const element = viewportRef.current;
    if (!element) return;

    const updateViewportHeight = () => {
      setViewportHeight(element.clientHeight || TASK_ROW_HEIGHT);
    };

    updateViewportHeight();

    const resizeObserver =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(updateViewportHeight);

    resizeObserver?.observe(element);
    window.addEventListener("resize", updateViewportHeight);

    return () => {
      resizeObserver?.disconnect();
      window.removeEventListener("resize", updateViewportHeight);
    };
  }, []);

  useEffect(() => {
    const maxScrollTop = Math.max(0, totalHeight - viewportHeight);
    setScrollTop((current) => Math.min(current, maxScrollTop));
  }, [totalHeight, viewportHeight]);

  useEffect(
    () => () => {
      if (scrollFrameRef.current !== null) {
        window.cancelAnimationFrame(scrollFrameRef.current);
      }
    },
    [],
  );

  const handleScroll = (event: UIEvent<HTMLDivElement>) => {
    pendingScrollTopRef.current = event.currentTarget.scrollTop;
    if (scrollFrameRef.current !== null) return;
    scrollFrameRef.current = window.requestAnimationFrame(() => {
      scrollFrameRef.current = null;
      setScrollTop(pendingScrollTopRef.current);
    });
  };

  return (
    <div
      className={`${className} norea-task-virtual-viewport`}
      onScroll={handleScroll}
      ref={viewportRef}
    >
      <div
        className="norea-task-virtual-spacer"
        style={{ height: totalHeight }}
      >
        <div
          className="norea-task-virtual-window"
          style={{ transform: `translateY(${offsetY}px)` }}
        >
          {visibleTasks.map(renderTask)}
        </div>
      </div>
    </div>
  );
}

export function TaskSortSheet({ onClose, opened }: { onClose: () => void; opened: boolean }) {
  const { t } = useTranslation();
  const sortTasks = (mode: TaskQueueSortMode) => {
    taskScheduler.sortQueuedTasks(mode);
    onClose();
  };
  const sortSources = (mode: SourceQueueSortMode) => {
    taskScheduler.sortSourceQueues(mode);
    onClose();
  };
  const option = (label: string, onClick: () => void) => (
    <Button
      className="norea-task-sort-option"
      fullWidth
      justify="flex-start"
      onClick={onClick}
      variant="subtle"
    >
      {label}
    </Button>
  );

  return (
    <ResponsiveSheet onClose={onClose} opened={opened} title={t("tasks.sort")}>
      <div className="norea-task-sort-menu">
        <div className="norea-task-sort-section" role="group" aria-label={t("tasks.sortTasks")}>
          <span className="norea-task-sort-heading">{t("tasks.sortTasks")}</span>
          {option(t("tasks.sortTasksOldest"), () => sortTasks("oldest"))}
          {option(t("tasks.sortTasksNewest"), () => sortTasks("newest"))}
          {option(t("tasks.sortTasksPriority"), () => sortTasks("priority"))}
          {option(t("tasks.sortTasksTitle"), () => sortTasks("title"))}
        </div>
        <div className="norea-task-sort-section" role="group" aria-label={t("tasks.sortSources")}>
          <span className="norea-task-sort-heading">{t("tasks.sortSources")}</span>
          {option(t("tasks.sortSourcesName"), () => sortSources("sourceName"))}
          {option(t("tasks.sortSourcesOldest"), () => sortSources("oldestTask"))}
          {option(t("tasks.sortSourcesNewest"), () => sortSources("newestTask"))}
          {option(t("tasks.sortSourcesCount"), () => sortSources("queuedCount"))}
        </div>
      </div>
    </ResponsiveSheet>
  );
}

function sourceAccessBlockFor(snapshot: TaskSnapshot, sourceId: string): SourceAccessBlock | undefined {
  return snapshot.sourceAccessBlocks.find((block) => !block.rangeId && block.sourceId === sourceId);
}

/** One status for a novel's chapter downloads, from the most urgent state any of them is in. */
export function novelWorkStatus(
  tasks: readonly TaskRecord[],
  sourceId: string,
  snapshot: TaskSnapshot,
  automaticPaused: boolean,
): DownloadWorkStatus {
  if (tasks.some((task) => task.status === "failed") || sourceAccessBlockFor(snapshot, sourceId)) return "attention";
  const active = tasks.filter(isActiveTask);
  if (active.length === 0) return "done";
  if (active.some((task) => task.status === "running")) return "downloading";
  if (snapshot.sourceQueuesPaused || snapshot.pausedSourceIds.includes(sourceId)) return "paused";
  if (automaticPaused && active.every((task) => task.automatic)) return "paused";
  return "waiting";
}

interface DownloadQueueWorkContext {
  automaticPaused: boolean;
  onResumeSource: (sourceId: string) => Promise<void>;
  queueActionPending: boolean;
  snapshot: TaskSnapshot;
  sourceActiveTaskCounts: Map<string, number>;
}

interface NovelWorkGroupProps {
  downloadQueue: DownloadQueueWorkContext;
  onSelectTask: (taskId: string) => void;
  onToggleOpen: () => void;
  open: boolean;
  selectedTaskId: string | null;
  work: NovelWork;
}

function NovelWorkGroup({
  downloadQueue,
  onSelectTask,
  onToggleOpen,
  open,
  selectedTaskId,
  work,
}: NovelWorkGroupProps) {
  const {
    automaticPaused,
    onResumeSource,
    queueActionPending,
    snapshot,
    sourceActiveTaskCounts,
  } = downloadQueue;
  const { t } = useTranslation();
  const confirm = useConfirm();
  const { group, sourceId, sourceName, sourceTasks } = work;
  const canMove = hasQueuedTask(group.tasks);
  const canCancel = hasCancellableActiveTask(group.tasks);
  const sourcePaused = snapshot.pausedSourceIds.includes(sourceId);
  const retryWaits = group.tasks.filter(isRetryWaiting).map((task) => task.retryAt!);
  const nextRetryAt = retryWaits.length > 0 ? Math.min(...retryWaits) : null;
  const status = novelWorkStatus(group.tasks, sourceId, snapshot, automaticPaused);
  const progress = workProgress(group.workKey, group.tasks);
  const toggleLabel = open ? t("tasks.collapse") : t("tasks.expand");

  const cancelWork = async () => {
    const goalNovelIds = goalNovelIdsOf(group.tasks);
    const confirmed = await confirm({
      title: t("tasks.cancelGroupConfirm.title", { name: group.title }),
      message: [
        t("tasks.cancelWorkConfirm.message", { count: cancellableActiveTaskCount(group.tasks) }),
        stopsGoalsLine(t, goalNovelIds),
      ].filter(Boolean).join(" "),
      confirmLabel: t("tasks.cancelWorkCurrent"),
      cancelLabel: t("common.keep"),
      danger: true,
    });
    if (!confirmed) return;
    cancelChapterDownloadBatches(activeChapterDownloadBatchIds(group.tasks));
    taskScheduler.cancelActiveTasks({ discardQueued: true, sourceId, workKey: group.workKey });
    if (goalNovelIds.length > 0) await stopDownloadGoals(goalNovelIds);
  };
  const cancelSource = async () => {
    const goalNovelIds = goalNovelIdsOf(sourceTasks);
    const confirmed = await confirm({
      title: t("tasks.cancelGroupConfirm.title", { name: sourceName }),
      message: [
        t("tasks.cancelSourceConfirm.message", { count: cancellableActiveTaskCount(sourceTasks) }),
        stopsGoalsLine(t, goalNovelIds),
      ].filter(Boolean).join(" "),
      confirmLabel: t("tasks.cancelSourceCurrent"),
      cancelLabel: t("common.keep"),
      danger: true,
    });
    if (!confirmed) return;
    cancelChapterDownloadBatches(activeChapterDownloadBatchIds(sourceTasks));
    taskScheduler.cancelActiveTasks({ discardQueued: true, sourceId });
    if (goalNovelIds.length > 0) await stopDownloadGoals(goalNovelIds);
  };
  const items: OverflowMenuItem[] = [
    { label: t("tasks.moveWorkTop"), disabled: !canMove,
      onClick: () => taskScheduler.moveSourceWorkQueue(sourceId, group.workKey, "top") },
    { label: t("tasks.moveWorkBottom"), disabled: !canMove,
      onClick: () => taskScheduler.moveSourceWorkQueue(sourceId, group.workKey, "bottom") },
  ];
  if (!snapshot.sourceQueuesPaused) {
    items.push(sourcePaused
      ? { icon: PlayIcon, label: t("downloads.queue.resumeSource", { source: sourceName }), disabled: queueActionPending,
        onClick: () => onResumeSource(sourceId) }
      : { icon: PauseIcon, label: t("downloads.queue.pauseSource", { source: sourceName }),
        onClick: () => taskScheduler.pauseSourceQueue(sourceId) });
  }
  if (canCancel) {
    items.push({ icon: CloseIcon, label: t("tasks.cancelWorkCurrent"), danger: true, onClick: () => { void cancelWork(); } });
  }
  if (hasCancellableActiveTask(sourceTasks)) {
    items.push({ icon: CloseIcon, label: t("downloads.queue.cancelSource", { source: sourceName }), danger: true,
      onClick: () => { void cancelSource(); } });
  }

  return (
    <div
      className="norea-task-work-group"
      data-collapsed={open ? undefined : "true"}
      data-work-status={status}
    >
      <div className="norea-task-work-header">
        <div className="norea-task-work-copy norea-task-work-copy-stacked">
          <Text className="norea-task-work-title" lineClamp={1}>
            {group.title}
          </Text>
          <div className="norea-task-work-heading norea-task-work-meta">
            <span className="norea-task-group-count">
              {t("vpnDownload.workProgress", { completed: progress.done, total: progress.total })}
            </span>
            <DownloadWorkStatusLabel status={status} />
          </div>
          {nextRetryAt !== null ? <RetryCountdown retryAt={nextRetryAt} /> : null}
          <DownloadGoalWorkLine records={snapshot.records} tasks={group.tasks} />
        </div>
        <div className="norea-task-group-actions">
          <IconButton
            aria-expanded={open}
            className="norea-downloads-disclosure"
            label={toggleLabel}
            onClick={onToggleOpen}
            size="lg"
          >
            <ChevronDownIcon />
          </IconButton>
          <OverflowMenu items={items} label={t("vpnDownload.workOptions", { title: group.title })} />
        </div>
      </div>
      <Progress
        aria-label={t("vpnDownload.workProgressLabel", { title: group.title })}
        className="norea-task-work-progress"
        size="xs"
        value={progress.total ? (progress.done / progress.total) * 100 : 0}
      />
      {open ? (
        <TaskRows
          className="norea-task-work-rows"
          renderTask={(task) => (
            <TaskRow
              blockingSourceTask={hasBlockingSourceTask(task, sourceActiveTaskCounts)}
              key={task.id}
              onSelect={() => onSelectTask(task.id)}
              selected={selectedTaskId === task.id}
              sourcePaused={isSourceQueuePaused(task, snapshot)}
              sourceQueuesPaused={snapshot.sourceQueuesPaused}
              task={task}
              withinWork
            />
          )}
          tasks={group.tasks}
        />
      ) : null}
    </div>
  );
}

/** Whether any Needs attention line has something to show, from the same state each line reads. */
function useHasDownloadAttention(
  hasPersistedFailures: boolean,
  vpn: ReturnType<typeof useVpnDownloadRuntimeSnapshot>,
  ordinaryBlocks: readonly SourceAccessBlock[],
  snapshot: TaskSnapshot,
): boolean {
  const { pause } = useSyncExternalStore(subscribeDownloadGoalPause, getDownloadGoalPauseSnapshot, getDownloadGoalPauseSnapshot);
  const backupFolderUnavailable = useBackupFolderUnavailable();
  const vpnItem = vpn.loading ? null : vpnDownloadAttention(vpn.plans, vpn.run?.status);
  const failureStops = snapshot.downloadFailureStops;
  return ordinaryBlocks.length > 0 || Boolean(failureStops?.globalError) || Object.keys(failureStops?.sourceErrors ?? {}).length > 0 ||
    pause !== null || vpnItem !== null || backupFolderUnavailable || hasPersistedFailures;
}

function NeedsAttentionSection({
  active,
  blocks,
  headerHasWarning,
  sectionRef,
  snapshot,
  vpn,
}: {
  active: boolean;
  blocks: readonly SourceAccessBlock[];
  headerHasWarning: boolean;
  sectionRef: RefObject<HTMLElement | null>;
  snapshot: TaskSnapshot;
  vpn: ReturnType<typeof useVpnDownloadRuntimeSnapshot>;
}) {
  const { t } = useTranslation();
  return (
    <section
      aria-labelledby="norea-downloads-attention-title"
      className="norea-downloads-attention"
      ref={sectionRef}
    >
      {headerHasWarning ? (
        <VisuallyHidden component="h2" id="norea-downloads-attention-title">{t("vpnDownload.attention.title")}</VisuallyHidden>
      ) : (
        <h2 className="norea-queue-attention-band" id="norea-downloads-attention-title">
          <WarningIcon />
          {t("vpnDownload.attention.title")}
        </h2>
      )}
      {groupSourceAccessBanners(blocks).map((group) => (
        <SourceAccessBannerGroup
          entries={group.blocks.map(block => ({ block, sourceNames: sourceAccessBlockSourceNames(block, snapshot) }))}
          key={group.key}
        />
      ))}
      <DownloadFailureStopNotice snapshot={snapshot} />
      {active ? <VpnDownloadAttention snapshot={vpn} /> : null}
      {active ? <ChapterDownloadFailureAttention vpnPlans={vpn.plans} /> : null}
      {active ? <DownloadGoalAttention /> : null}
      {active ? <BackupFolderAttention /> : null}
    </section>
  );
}

function OtherActivity({
  onSelectTask,
  selectedTaskId,
  snapshot,
  sourceActiveTaskCounts,
  tasks,
}: {
  onSelectTask: (taskId: string) => void;
  selectedTaskId: string | null;
  snapshot: TaskSnapshot;
  sourceActiveTaskCounts: Map<string, number>;
  tasks: TaskRecord[];
}) {
  const { t } = useTranslation();
  const running = tasks.filter((task) => task.status === "running").length;
  const active = tasks.some(isActiveTask);
  const failed = tasks.some((task) => task.status === "failed");
  const [openOverride, setOpenOverride] = useState<boolean | null>(null);
  const open = openOverride ?? (active || failed);
  const toggleLabel = open ? t("tasks.collapse") : t("tasks.expand");

  return (
    <section
      aria-labelledby="norea-downloads-other-title"
      className="norea-task-group norea-downloads-other"
      data-collapsed={open ? undefined : "true"}
    >
      <header className="norea-task-group-header">
        <div className="norea-task-group-copy">
          <Text className="norea-task-group-title" component="h2" id="norea-downloads-other-title" lineClamp={1}>
            {t("downloads.queue.otherActivity")}
          </Text>
          <span className="norea-task-group-count">
            {running > 0 ? t("tasks.summary.running", { count: running }) : t("tasks.count", { count: tasks.length })}
          </span>
        </div>
        <div className="norea-task-group-actions">
          <IconButton
            aria-expanded={open}
            className="norea-downloads-disclosure"
            label={toggleLabel}
            onClick={() => setOpenOverride(!open)}
            size="lg"
          >
            <ChevronDownIcon />
          </IconButton>
        </div>
      </header>
      {open ? (
        <TaskRows
          className="norea-task-rows"
          renderTask={(task) => (
            <TaskRow
              blockingSourceTask={hasBlockingSourceTask(task, sourceActiveTaskCounts)}
              key={task.id}
              onSelect={() => onSelectTask(task.id)}
              selected={selectedTaskId === task.id}
              sourcePaused={isSourceQueuePaused(task, snapshot)}
              sourceQueuesPaused={snapshot.sourceQueuesPaused}
              task={task}
            />
          )}
          tasks={tasks}
        />
      ) : null}
    </section>
  );
}

/** Scrolls to Needs attention once when the route asks for it, then drops the request from the URL. */
function useAttentionFocus(active: boolean, hasAttention: boolean, sectionRef: RefObject<HTMLElement | null>): void {
  const navigate = useNavigate();
  const focus = useRouterState({
    select: (state) => state.location.pathname === "/downloads"
      ? parseDownloadsSearch(state.location.search as Record<string, unknown>).focus
      : undefined,
  });
  const requested = active && focus === "attention";

  useEffect(() => {
    if (!requested) return;
    const clear = () => { void navigate({ to: "/downloads", search: { view: "queue" }, replace: true }); };
    if (hasAttention) {
      const frame = window.requestAnimationFrame(() => {
        sectionRef.current?.scrollIntoView({ block: "start" });
        clear();
      });
      return () => window.cancelAnimationFrame(frame);
    }
    const timer = window.setTimeout(clear, ATTENTION_FOCUS_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [hasAttention, navigate, requested, sectionRef]);
}

interface DownloadsQueueViewProps {
  active?: boolean;
  /** Leaves Downloads; the page header's back button. */
  onBack?: () => void;
  /** The shared Queue and Storage navigation in the page header. */
  viewTabs?: ReactNode;
}

function getStagedDevUpdateSnapshot() {
  return useDevUpdatesStore.getState().stagedUpdate;
}

export function DownloadsQueueView({
  active = true,
  onBack,
  viewTabs,
}: DownloadsQueueViewProps = {}) {
  const { locale, t } = useTranslation();
  const navigate = useNavigate();
  const confirm = useConfirm();
  const snapshot = useTaskSnapshot(active);
  const stagedDevUpdate = useSyncExternalStore(
    useDevUpdatesStore.subscribe,
    getStagedDevUpdateSnapshot,
    getStagedDevUpdateSnapshot,
  );
  const vpn = useVpnDownloadRuntimeSnapshot(active);
  const requests = useChapterDownloadRequestSnapshot(active);
  const persistedFailures = useChapterDownloadFailureSnapshot(active);
  const attentionFailureIds = useMemo(
    () => chapterDownloadFailureAttention(persistedFailures).groups.flatMap((group) => group.chapterIds),
    [persistedFailures],
  );
  const { pause: goalPause } = useSyncExternalStore(subscribeDownloadGoalPause, getDownloadGoalPauseSnapshot, getDownloadGoalPauseSnapshot);
  const [queueActionPending, setQueueActionPending] = useState(false);
  const [queueError, setQueueError] = useState<string | null>(null);
  const queueAction = useRef(false);
  const attentionRef = useRef<HTMLElement>(null);
  const [openOverrides, setOpenOverrides] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [vpnLaunchOpened, setVpnLaunchOpened] = useState(false);
  const [sortOpened, setSortOpened] = useState(false);
  const vpnWorks = useMemo(() => vpnDownloadWorks(vpn), [vpn]);
  const tasks = useMemo(
    () => {
      const owned = new Set(vpn.ownedChapterIds ?? []);
      return snapshot.records.filter(task => !task.vpnWorker &&
        !(task.kind === "chapter.download" && task.subject?.chapterId !== undefined && owned.has(task.subject.chapterId)))
        .sort(compareTaskQueueOrder);
    },
    [snapshot.records, vpn.ownedChapterIds],
  );
  useEffect(() => {
    if (selectedTaskId && !tasks.some((task) => task.id === selectedTaskId)) {
      setSelectedTaskId(null);
    }
  }, [selectedTaskId, tasks]);
  const sourceActiveTaskCounts = useMemo(
    () => activeSourceTaskCounts(tasks),
    [tasks],
  );
  const sourceTasks = useMemo(
    () => tasks.filter((task) => task.lane === "source"),
    [tasks],
  );
  const activeDownloadWorkTasks = useMemo(
    () => sourceTasks.filter((task) => isDownloadWorkTask(task) && isActiveTask(task)),
    [sourceTasks],
  );
  const hasVpnRun = Boolean(vpn.run && vpn.run.status !== "completed" && vpn.run.status !== "cancelled");
  const allPaused = hasVpnRun ? (vpn.run?.status === "paused" || vpn.run?.status === "interrupted") &&
    (!activeDownloadWorkTasks.length || snapshot.sourceQueuesPaused) : snapshot.sourceQueuesPaused;
  const ordinaryBlocks = snapshot.sourceAccessBlocks.filter(block => !block.rangeId);
  const hasAttention = useHasDownloadAttention(attentionFailureIds.length > 0, vpn, ordinaryBlocks, snapshot);
  useAttentionFocus(active, hasAttention, attentionRef);
  const taskStats = useMemo(() => {
    const count = (status: TaskRecord["status"]) =>
      tasks.filter((task) => task.status === status).length;
    const retrying = tasks.filter(isRetryWaiting).length;
    return {
      running: count("running"),
      queued: count("queued") - retrying,
      retrying,
      failed: count("failed"),
      succeeded: count("succeeded"),
    };
  }, [tasks]);
  const hasCancellableTasks = useMemo(
    () => hasCancellableActiveTask(tasks) || hasVpnRun || requests.length > 0,
    [tasks, hasVpnRun, requests.length],
  );
  const sourceGroups = useMemo(() => {
    const sourceGroupsById = new Map<string, SourceTaskGroup>();
    for (const task of sourceTasks) {
      const sourceId = task.source?.id;
      if (!sourceId) continue;
      const group = sourceGroupsById.get(sourceId);
      if (group) {
        group.tasks.push(task);
      } else {
        sourceGroupsById.set(sourceId, {
          sourceId,
          sourceName: task.source?.name ?? sourceId,
          tasks: [task],
        });
      }
    }

    const sourceQueueOrderSet = new Set(snapshot.sourceQueueOrder);
    const sourceOrder = [
      ...snapshot.sourceQueueOrder.filter((sourceId) =>
        sourceGroupsById.has(sourceId),
      ),
      ...[...sourceGroupsById.keys()]
        .filter((sourceId) => !sourceQueueOrderSet.has(sourceId))
        .sort((left, right) => {
          const leftGroup = sourceGroupsById.get(left);
          const rightGroup = sourceGroupsById.get(right);
          const sourceName = (leftGroup?.sourceName ?? left).localeCompare(
            rightGroup?.sourceName ?? right,
            undefined,
            { sensitivity: "base" },
          );
          if (sourceName !== 0) return sourceName;
          return left.localeCompare(right);
        }),
    ];

    return sourceOrder
      .map((sourceId) => sourceGroupsById.get(sourceId))
      .filter((group): group is SourceTaskGroup => Boolean(group));
  }, [snapshot.sourceQueueOrder, sourceTasks]);
  const { devUpdateTasks, novelWorks, otherTasks } = useMemo(() => {
    const works: NovelWork[] = [];
    const devUpdates: TaskRecord[] = [];
    const other: TaskRecord[] = [];
    for (const task of tasks) {
      if (task.kind === "app.downloadDevUpdate") {
        if (task.status === "running" || task.status === "queued" || task.status === "failed") {
          devUpdates.push(task);
        }
        continue;
      }
      if (task.lane === "main") {
        other.push(task);
      }
    }
    for (const sourceGroup of sourceGroups) {
      const downloadTasks: TaskRecord[] = [];
      for (const task of sourceGroup.tasks) {
        if (isDownloadWorkTask(task)) {
          downloadTasks.push(task);
        } else {
          other.push(task);
        }
      }
      for (const item of groupSourceTasksByWork(downloadTasks)) {
        if (item.type === "work") {
          works.push({
            group: item.group,
            key: sourceWorkOpenKey(sourceGroup.sourceId, item.group.workKey),
            sourceId: sourceGroup.sourceId,
            sourceName: sourceGroup.sourceName,
            sourceTasks: downloadTasks,
          });
        } else {
          other.push(item.task);
        }
      }
    }
    return {
      devUpdateTasks: devUpdates,
      novelWorks: works,
      otherTasks: other.sort(compareTaskQueueOrder),
    };
  }, [sourceGroups, tasks]);
  const isWorkOpen = (work: NovelWork) =>
    openOverrides.get(work.key) ?? work.group.tasks.some((task) => task.status === "failed");
  const toggleWork = (work: NovelWork) => {
    const open = isWorkOpen(work);
    setOpenOverrides((current) => new Map(current).set(work.key, !open));
  };

  async function runQueueAction(action: () => void | Promise<void>): Promise<void> {
    if (queueAction.current) return;
    queueAction.current = true; setQueueActionPending(true); setQueueError(null);
    try { await action(); }
    catch (error) { setQueueError(describeError(error)); }
    finally { queueAction.current = false; setQueueActionPending(false); }
  }

  const cancelAll = async () => {
    const count = cancellableActiveTaskCount(tasks) + requests.length;
    const goalNovelIds = goalNovelIdsOf(tasks);
    const message = [
      count > 0 ? t("tasks.cancelAllConfirm.message", { count }) : null,
      hasVpnRun ? t("tasks.cancelAllConfirm.vpnRun") : null,
      stopsGoalsLine(t, goalNovelIds),
    ].filter(Boolean).join(" ");
    const confirmed = await confirm({
      title: t("tasks.cancelAllConfirm.title"),
      message,
      confirmLabel: t("tasks.cancelAllCurrent"),
      cancelLabel: t("common.keep"),
      danger: true,
    });
    if (!confirmed) return;
    await runQueueAction(async () => {
      const cancellingVpn = hasVpnRun ? cancelVpnDownloadRun() : Promise.resolve();
      for (const request of requests) cancelChapterDownloadRequest(request.id);
      cancelChapterDownloadBatches(activeChapterDownloadBatchIds(tasks));
      taskScheduler.cancelActiveTasks({ discardQueued: true });
      await cancellingVpn;
      if (goalNovelIds.length > 0) await stopDownloadGoals(goalNovelIds);
    });
  };
  const overflowItems: OverflowMenuItem[] = [
    {
      icon: TrashIcon,
      label: t("tasks.clearErrors"),
      disabled: (taskStats.failed === 0 && attentionFailureIds.length === 0) || queueActionPending,
      onClick: () => {
        void runQueueAction(async () => {
          taskScheduler.clearFailedTasks();
          if (attentionFailureIds.length > 0) {
            await forgetChapterDownloadFailures(attentionFailureIds);
          }
        });
      },
    },
  ];
  if (vpn.capabilities.supported && !hasVpnRun) {
    overflowItems.push({ icon: VpnIcon, label: t("vpnDownload.launchMenu"), onClick: () => setVpnLaunchOpened(true) });
  }
  overflowItems.push({ icon: CloseIcon, label: t("tasks.cancelAllCurrent"), danger: true,
    disabled: !hasCancellableTasks || queueActionPending, onClick: () => { void cancelAll(); } });
  const downloadQueue: DownloadQueueWorkContext = {
    automaticPaused: goalPause !== null,
    onResumeSource: (sourceId) =>
      runQueueAction(async () => {
        await resumeChapterDownloadQueueAfterFailure(sourceId);
      }),
    queueActionPending,
    snapshot,
    sourceActiveTaskCounts,
  };
  const hasDownloads =
    devUpdateTasks.length > 0 ||
    stagedDevUpdate !== null ||
    novelWorks.length > 0 ||
    requests.length > 0 ||
    vpnWorks.length > 0;
  // Omit zero counts so the queue summary stays compact.
  const countParts = [
    taskStats.running > 0 ? t("tasks.summary.running", { count: taskStats.running.toLocaleString(locale) }) : null,
    taskStats.queued > 0 ? t("tasks.summary.queued", { count: taskStats.queued.toLocaleString(locale) }) : null,
    taskStats.retrying > 0 ? t("tasks.summary.retrying", { count: taskStats.retrying.toLocaleString(locale) }) : null,
    taskStats.succeeded > 0 ? t("tasks.summary.done", { count: taskStats.succeeded.toLocaleString(locale) }) : null,
  ].filter((part) => part !== null);
  // A scope count is also a source count only when each ordinary source occurs once.
  const blockedCountKey = snapshot.sourceAccessBlocks.every(block => block.rangeId === undefined) &&
    new Set(snapshot.sourceAccessBlocks.map(block => block.sourceId)).size === snapshot.sourceAccessBlocks.length
    ? "tasks.summary.blockedSources" : "tasks.summary.blocked";
  const warningParts = [
    snapshot.sourceAccessBlocks.length > 0
      ? t(blockedCountKey, { count: snapshot.sourceAccessBlocks.length.toLocaleString(locale) })
      : null,
    taskStats.failed > 0 ? t("tasks.summary.failed", { count: taskStats.failed.toLocaleString(locale) }) : null,
  ].filter((part) => part !== null);
  const metaParts = hasAttention ? countParts : [...countParts, ...warningParts];
  const showWarning = hasAttention && warningParts.length > 0;
  const summaryRow = vpnWorks.length === 0 && (metaParts.length > 0 || showWarning) ? (
    <div className="norea-downloads-queue-summary">
      {metaParts.length > 0 ? (
        <span className="norea-app-bar-meta norea-downloads-summary">{metaParts.join(" · ")}</span>
      ) : null}
      {showWarning ? (
        <div className="norea-queue-attention-band">
          <WarningIcon />
          <span>{t("vpnDownload.attention.title")}</span>
          <button
            aria-label={t("downloads.queue.showAttention", { summary: warningParts.join(" · ") })}
            className="norea-downloads-warning norea-state-layer"
            onClick={() => attentionRef.current?.scrollIntoView({ block: "start" })}
            type="button"
          >
            {warningParts.join(" · ")}
          </button>
        </div>
      ) : null}
    </div>
  ) : undefined;

  return (
    <PageFrame
      className="norea-tasks-page norea-downloads-hub"
      header={
        <PageHeader
          actions={
            <>
              <IconButton
                disabled={queueActionPending || (!activeDownloadWorkTasks.length && !hasVpnRun && !requests.length && !snapshot.sourceQueuesPaused)}
                label={allPaused ? t("downloads.queue.resume") : t("downloads.queue.pause")}
                onClick={() => runQueueAction(async () => {
                  if (allPaused) {
                    if (!await resumeChapterDownloadQueueAfterFailure()) return;
                    if (hasVpnRun) await resumeVpnDownloadRun();
                  } else {
                    taskScheduler.pauseSourceQueue();
                    if (hasVpnRun) await pauseVpnDownloadRun();
                  }
                })}
                size="lg"
              >
                {allPaused ? <PlayIcon /> : <PauseIcon />}
              </IconButton>
              <IconButton label={t("tasks.sort")} onClick={() => setSortOpened(true)} size="lg">
                <SortIcon />
              </IconButton>
              <IconButton
                label={t("downloads.settings")}
                onClick={() => { void navigate({ to: "/settings", search: { section: "downloads" } }); }}
                size="lg"
              >
                <SettingsIcon />
              </IconButton>
              <OverflowMenu items={overflowItems} label={t("common.more")} />
            </>
          }
          below={summaryRow}
          onBack={onBack}
          title={t("downloads.title")}
        >
          {viewTabs}
        </PageHeader>
      }
      size="wide"
    >

      {queueError ? <StatusAlert color="danger" role="alert">{queueError}</StatusAlert> : null}
      {active ? <DownloadRecoveryStatus /> : null}

      {hasAttention ? (
        <NeedsAttentionSection
          active={active}
          blocks={ordinaryBlocks}
          headerHasWarning={vpnWorks.length === 0 && showWarning}
          sectionRef={attentionRef}
          snapshot={snapshot}
          vpn={vpn}
        />
      ) : null}
      {vpnLaunchOpened ? <VpnDownloadLaunchDialog snapshot={vpn} onClose={() => setVpnLaunchOpened(false)} /> : null}
      <TaskSortSheet onClose={() => setSortOpened(false)} opened={active && sortOpened} />

      {!hasDownloads && otherTasks.length === 0 ? (
        <StateView
          icon={DownloadsIcon}
          title={t("tasks.empty.title")}
          message={t("tasks.empty.message")}
        />
      ) : (
        <Stack gap="md">
          {hasDownloads ? (
            <section aria-labelledby="norea-downloads-list-title" className="norea-downloads-work-section">
              <Text className="norea-downloads-section-title" component="h2" id="norea-downloads-list-title">
                {t("downloads.title")}
              </Text>
              {active ? <ChapterDownloadRetryingStatus /> : null}
              <div className="norea-task-shell">
                <DevUpdateDownloadCard tasks={devUpdateTasks} />
                {requests.map(request => (
                  <div className="norea-task-work-group" data-collapsed="true" data-download-request={request.id} key={request.id}>
                    <div className="norea-task-work-header">
                      <div className="norea-task-work-copy norea-task-work-copy-stacked">
                        <div className="norea-task-work-heading">
                          <Text className="norea-task-work-title" lineClamp={1}>{request.title}</Text>
                          <DownloadWorkStatusLabel status={request.phase === "failed" ? "attention" : "preparing"} />
                        </div>
                        <Text c="dimmed" size="xs" role="status">{t(request.phase === "failed" ? "vpnDownload.phase.failed" :
                          request.phase === "publishing" ? "tasks.downloadPublishing" : "vpnDownload.phase.preparing")}</Text>
                      </div>
                      <div className="norea-task-group-actions">
                        <IconButton label={t("tasks.cancelDownloadRequest", { title: request.title })}
                          onClick={() => cancelChapterDownloadRequest(request.id)} size="lg" tone="danger">
                          <CloseIcon />
                        </IconButton>
                      </div>
                    </div>
                    {request.error ? (
                      <div className="norea-task-request-error" role="alert">
                        <TaskErrorLine error={request.error} kind="chapter.download" />
                      </div>
                    ) : null}
                  </div>
                ))}
                {vpnWorks.map((work) => (
                  <VpnDownloadWorkRow key={work.key} snapshot={vpn} work={work} />
                ))}
                {novelWorks.map((work) => (
                  <NovelWorkGroup
                    downloadQueue={downloadQueue}
                    key={work.key}
                    onSelectTask={setSelectedTaskId}
                    onToggleOpen={() => toggleWork(work)}
                    open={isWorkOpen(work)}
                    selectedTaskId={selectedTaskId}
                    work={work}
                  />
                ))}
              </div>
            </section>
          ) : null}
          {otherTasks.length > 0 ? (
            <div className="norea-task-shell">
              <OtherActivity
                onSelectTask={setSelectedTaskId}
                selectedTaskId={selectedTaskId}
                snapshot={snapshot}
                sourceActiveTaskCounts={sourceActiveTaskCounts}
                tasks={otherTasks}
              />
            </div>
          ) : null}
        </Stack>
      )}
    </PageFrame>
  );
}
