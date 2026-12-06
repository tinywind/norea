import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useDevUpdatesStore } from "../../store/dev-updates";
import type { TaskNotificationMode } from "../../store/notifications";
import { isWindowsRuntime } from "../tauri-runtime";
import { subscribeChapterDownloadBatchProgress } from "./chapter-download";
import {
  parseTaskNotificationAction,
  type TaskNotificationAction,
} from "./native-notification-actions";
import { taskScheduler, type TaskProgress } from "./scheduler";
import {
  SourceAccessNotificationTracker,
  type SourceAccessNotification,
} from "./source-access-notifications";
import {
  buildContentSyncNotificationGroup,
  buildSyncFailureNotification,
  getLastEmittedSyncFailureId,
  getSyncRuntimeSnapshot,
  markSyncFailureNotificationEmitted,
  markSyncFailureNotificationOpened,
  subscribeSyncRuntime,
} from "./sync-runtime";
import {
  buildDevUpdateReadyNotification,
  TaskNotificationTracker,
  type ActiveTaskNotificationGroup,
  type TaskNotificationCompletion,
  type TaskNotificationGroupKey,
  type TaskNotificationTranslate,
} from "./task-notification-model";

export interface TaskNotificationGroupPayload {
  key: TaskNotificationGroupKey;
  title: string;
  body: string;
  paused: boolean;
  pausable: boolean;
  progress?: TaskProgress;
  pauseLabel: string;
  resumeLabel: string;
}

export interface TaskNotificationCompletionPayload {
  action: TaskNotificationCompletion["action"];
  actionButton?: TaskNotificationAction;
  actionLabel?: string;
  key: TaskNotificationGroupKey;
  title: string;
  body: string;
}

export interface TaskNotificationPayload {
  groups: TaskNotificationGroupPayload[];
  challenges: SourceAccessNotification[];
  completions: TaskNotificationCompletionPayload[];
  cancelledCompletions?: TaskNotificationGroupKey[];
}

export function reconcileWindowsTaskNotifications(
  payload: TaskNotificationPayload,
): Promise<void> {
  return invoke<void>("task_notification_reconcile", { payload });
}

interface SentGroupState {
  group: ActiveTaskNotificationGroup;
  lastPercent?: number;
  lastSentAt: number;
  serialized: string;
}

export interface StartWindowsTaskNotificationsOptions {
  t: TaskNotificationTranslate;
  taskProgressMode: TaskNotificationMode;
  onAction?: (action: TaskNotificationAction) => void;
  onOpenTasksFallback?: () => void;
}

const PUBLISH_DELAY_MS = 250;
const MIN_PROGRESS_INTERVAL_MS = 2_500;
const MIN_PROGRESS_PERCENT_DELTA = 10;

function progressPercent(progress: TaskProgress | undefined): number | undefined {
  if (!progress?.total || progress.total <= 0) return undefined;
  return Math.max(0, Math.min(100, Math.round((progress.current / progress.total) * 100)));
}

export function startWindowsTaskNotifications({
  t,
  taskProgressMode,
  onAction,
  onOpenTasksFallback,
}: StartWindowsTaskNotificationsOptions): () => void {
  if (!isWindowsRuntime()) return () => undefined;

  let snapshot = taskScheduler.getSnapshot();
  const tracker = new TaskNotificationTracker(snapshot);
  const sourceTracker = new SourceAccessNotificationTracker(snapshot);
  const sentByGroup = new Map<TaskNotificationGroupKey, SentGroupState>();
  const pendingCompletions = new Map<TaskNotificationGroupKey, TaskNotificationCompletion>();
  const pendingCancelledCompletions = new Set<TaskNotificationGroupKey>();
  let sending = false;
  let publishRequested = false;
  let disposed = false;
  let ready = false;
  let actionUnlisten: UnlistenFn | undefined;
  let publishTimer: ReturnType<typeof setTimeout> | undefined;
  let publishAt = 0;
  let lastPayload = "";
  let lastEmittedSyncFailureId = getLastEmittedSyncFailureId("windows");
  let lastClearedSyncFailureSerial = getSyncRuntimeSnapshot().failureClearedSerial;
  let lastEmittedDevUpdateReadySerial = useDevUpdatesStore.getState().readyNotificationSerial;
  let lastClearedDevUpdateSerial = useDevUpdatesStore.getState().readyNotificationClearedSerial;
  let challengeRevision: string | undefined;
  let challenges: SourceAccessNotification[] = [];

  const schedulePublish = (delay = PUBLISH_DELAY_MS) => {
    if (disposed) return;
    const nextPublishAt = Date.now() + delay;
    if (publishTimer !== undefined && publishAt <= nextPublishAt) return;
    if (publishTimer !== undefined) clearTimeout(publishTimer);
    publishAt = nextPublishAt;
    publishTimer = setTimeout(publish, delay);
  };

  function publish(): void {
    if (publishTimer !== undefined) clearTimeout(publishTimer);
    publishTimer = undefined;
    if (disposed || !ready) return;

    const syncState = getSyncRuntimeSnapshot();
    const syncGroup = buildContentSyncNotificationGroup(t, syncState);
    const groups = [...tracker.groups(t, snapshot), ...(syncGroup ? [syncGroup] : [])];
    const completed = tracker.takeCompletions(t);
    if (taskProgressMode !== "off") {
      for (const completion of completed) pendingCompletions.set(completion.key, completion);
    }
    if (syncState.latestFailure !== null && syncState.latestFailure.id > lastEmittedSyncFailureId) {
      lastEmittedSyncFailureId = syncState.latestFailure.id;
      markSyncFailureNotificationEmitted("windows", syncState.latestFailure.id);
      if (taskProgressMode !== "off") {
        const failure = buildSyncFailureNotification(syncState.latestFailure, t);
        pendingCompletions.set("contentSync", {
          ...failure,
          succeeded: 0,
          failed: 1,
          cancelled: 0,
          total: 1,
          route: "/settings?section=backup",
        });
        pendingCancelledCompletions.delete("contentSync");
      }
    }
    if (syncState.failureClearedSerial > lastClearedSyncFailureSerial) {
      lastClearedSyncFailureSerial = syncState.failureClearedSerial;
      if (syncState.latestFailure === null) {
        pendingCompletions.delete("contentSync");
        pendingCancelledCompletions.add("contentSync");
      }
    }
    const devUpdateState = useDevUpdatesStore.getState();
    if (devUpdateState.readyNotificationSerial > lastEmittedDevUpdateReadySerial) {
      lastEmittedDevUpdateReadySerial = devUpdateState.readyNotificationSerial;
      if (taskProgressMode !== "off" && devUpdateState.stagedUpdate) {
        const ready = buildDevUpdateReadyNotification(
          devUpdateState.stagedUpdate.displayName,
          t,
        );
        pendingCompletions.set("appUpdate", {
          ...ready,
          succeeded: 1,
          failed: 0,
          cancelled: 0,
          total: 1,
          route: "/downloads?view=queue",
        });
        pendingCancelledCompletions.delete("appUpdate");
      }
    }
    if (devUpdateState.readyNotificationClearedSerial > lastClearedDevUpdateSerial) {
      lastClearedDevUpdateSerial = devUpdateState.readyNotificationClearedSerial;
      if (devUpdateState.stagedUpdate === null) {
        pendingCompletions.delete("appUpdate");
        pendingCancelledCompletions.add("appUpdate");
      }
    }
    const revision = sourceTracker.revision(snapshot.sourceAccessBlocks);
    if (revision !== challengeRevision) {
      challengeRevision = revision;
      challenges = sourceTracker.notifications(snapshot.sourceAccessBlocks, t);
    }

    if (sending) {
      publishRequested = true;
      return;
    }

    const activeKeys = new Set(groups.map((group) => group.key));
    for (const key of sentByGroup.keys()) {
      if (!activeKeys.has(key)) sentByGroup.delete(key);
    }

    const now = Date.now();
    let retryDelay: number | undefined;
    const presentedGroups =
      taskProgressMode !== "progress"
        ? []
        : groups.map((group) => {
            const previous = sentByGroup.get(group.key);
            const serialized = JSON.stringify(group);
            const percent = progressPercent(group.progress);
            if (previous && serialized === previous.serialized) return previous.group;

            const elapsed = previous ? now - previous.lastSentAt : MIN_PROGRESS_INTERVAL_MS;
            const meaningfulProgress =
              percent !== undefined &&
              previous?.lastPercent !== undefined &&
              percent - previous.lastPercent >= MIN_PROGRESS_PERCENT_DELTA;
            if (
              previous &&
              previous.group.paused === group.paused &&
              elapsed < MIN_PROGRESS_INTERVAL_MS &&
              !meaningfulProgress
            ) {
              const remaining = MIN_PROGRESS_INTERVAL_MS - elapsed;
              retryDelay = Math.min(retryDelay ?? remaining, remaining);
              return previous.group;
            }

            sentByGroup.set(group.key, {
              group,
              lastPercent: percent,
              lastSentAt: now,
              serialized,
            });
            return group;
          });
    if (retryDelay !== undefined) schedulePublish(retryDelay);

    const cancelledCompletions = [...pendingCancelledCompletions];
    const payload: TaskNotificationPayload = {
      groups: presentedGroups.map((group) => ({
        key: group.key,
        title: group.title,
        body: group.paused ? `${t("tasks.notification.paused")} · ${group.body}` : group.body,
        paused: group.paused,
        pausable: group.pausable ?? true,
        progress: group.progress,
        pauseLabel: t("tasks.notification.pause"),
        resumeLabel: t("tasks.notification.resume"),
      })),
      challenges,
      completions: [...pendingCompletions.values()].map(
        ({ action, actionButton, actionLabel, key, title, body }) => ({
          action,
          ...(actionLabel && actionButton ? { actionButton, actionLabel } : {}),
          key,
          title,
          body,
        }),
      ),
      ...(cancelledCompletions.length > 0 ? { cancelledCompletions } : {}),
    };
    const serialized = JSON.stringify({
      ...payload,
      completions: [],
      cancelledCompletions: undefined,
    });
    if (
      serialized === lastPayload &&
      payload.completions.length === 0 &&
      cancelledCompletions.length === 0
    ) {
      return;
    }
    sending = true;
    publishRequested = false;
    const sentCompletions = new Map(pendingCompletions);
    const sentCancellations = new Set(cancelledCompletions);
    let failed = false;
    void reconcileWindowsTaskNotifications(payload)
      .then(() => {
        for (const [key, completion] of sentCompletions) {
          if (pendingCompletions.get(key) === completion) pendingCompletions.delete(key);
        }
        for (const key of sentCancellations) {
          pendingCancelledCompletions.delete(key);
        }
        lastPayload = serialized;
      })
      .catch((error) => {
        failed = true;
        lastPayload = "";
        console.warn("[task-notifications] native reconciliation failed", error);
      })
      .finally(() => {
        sending = false;
        if (
          failed ||
          publishRequested ||
          pendingCompletions.size > 0 ||
          pendingCancelledCompletions.size > 0
        ) {
          schedulePublish(failed ? MIN_PROGRESS_INTERVAL_MS : 0);
        }
      });
  }

  const receiveAction = (value: unknown) => {
    const action = parseTaskNotificationAction(value);
    if (!action || disposed) return;
    if (action.type === "pause" || action.type === "resume") {
      onAction?.(action);
      return;
    }
    if (action.type === "openBackupSettings") {
      markSyncFailureNotificationOpened();
    }
    void (async () => {
      try {
        const currentWindow = getCurrentWindow();
        await currentWindow.show();
        await currentWindow.unminimize();
        await currentWindow.setFocus();
      } catch (error) {
        console.warn("[task-notifications] window focus failed", error);
      }
      if (disposed) return;
      if (onAction) onAction(action);
      else if (action.type === "openTasks") onOpenTasksFallback?.();
    })();
  };

  const unsubscribeSnapshots = taskScheduler.subscribe(() => {
    snapshot = taskScheduler.getSnapshot();
    schedulePublish();
  });
  const unsubscribeEvents = taskScheduler.subscribeEvents((event) => {
    tracker.update(event);
    sourceTracker.update(event);
    schedulePublish();
  });
  const unsubscribeBatches = subscribeChapterDownloadBatchProgress((event) => {
    tracker.updateBatch(event);
    schedulePublish();
  });
  const unsubscribeSync = subscribeSyncRuntime(() => {
    const syncState = getSyncRuntimeSnapshot();
    const urgent =
      (syncState.latestFailure !== null && syncState.latestFailure.id > lastEmittedSyncFailureId) ||
      syncState.failureClearedSerial > lastClearedSyncFailureSerial;
    schedulePublish(urgent ? 0 : PUBLISH_DELAY_MS);
  });
  const unsubscribeDevUpdates = useDevUpdatesStore.subscribe((state, previous) => {
    if (
      state.readyNotificationSerial !== previous.readyNotificationSerial ||
      state.readyNotificationClearedSerial !== previous.readyNotificationClearedSerial
    ) {
      schedulePublish(0);
    }
  });
  void listen<unknown>("task-notification-action", (event) => receiveAction(event.payload))
    .then((unlisten) => {
      if (disposed) {
        unlisten();
        return;
      }
      actionUnlisten = unlisten;
      ready = true;
      publish();
    })
    .catch((error) => console.warn("[task-notifications] action listener failed", error));

  return () => {
    disposed = true;
    if (publishTimer !== undefined) clearTimeout(publishTimer);
    unsubscribeSnapshots();
    unsubscribeEvents();
    unsubscribeBatches();
    unsubscribeSync();
    unsubscribeDevUpdates();
    actionUnlisten?.();
    void reconcileWindowsTaskNotifications({
      groups: [],
      challenges: [],
      completions: [],
    }).catch((error) => console.warn("[task-notifications] cleanup failed", error));
  };
}
