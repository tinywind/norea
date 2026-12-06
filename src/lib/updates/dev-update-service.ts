import { translate } from "../../i18n";
import { useAppearanceStore } from "../../store/appearance";
import { useDevUpdatesStore } from "../../store/dev-updates";
import { isAbortError } from "../abort";
import { describeError } from "../errors";
import { isNetworkOnline } from "../network";
import { taskScheduler, type TaskHandle } from "../tasks/scheduler";
import {
  checkDevUpdate,
  clearStagedDevUpdate,
  getBuildInfo,
  getStagedDevUpdate,
  installStagedDevUpdate,
  isStagedDevUpdateCurrent,
  isSupportedUpdatePlatform,
  stageDevUpdate,
  type BuildInfo,
  type StagedDevUpdate,
  type UpdateCandidate,
} from "../update";

export const DEV_UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;

interface ActiveDevUpdateDownload {
  handle: TaskHandle<StagedDevUpdate>;
  sha256: string;
  taskId: string;
}

let initializePromise: Promise<BuildInfo | null> | null = null;
let checkingPromise: Promise<UpdateCandidate | null> | null = null;
let activeDownload: ActiveDevUpdateDownload | null = null;

export function formatUpdateBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"] as const;
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const formatted = unitIndex === 0 ? String(Math.round(value)) : value.toFixed(1);
  return `${formatted} ${units[unitIndex]}`;
}

function formatByteProgress(receivedBytes: number, totalBytes: number): string {
  const clamped = Math.min(Math.max(0, receivedBytes), Math.max(0, totalBytes));
  if (totalBytes > 0) {
    return `${formatUpdateBytes(clamped)} / ${formatUpdateBytes(totalBytes)}`;
  }
  return formatUpdateBytes(clamped);
}

export function isDevUpdateCheckDue(
  state: { autoTrackAndDownload: boolean; lastCheckedAt: number | null },
  now: number = Date.now(),
): boolean {
  if (!state.autoTrackAndDownload) return false;
  return (
    state.lastCheckedAt === null ||
    now - state.lastCheckedAt >= DEV_UPDATE_CHECK_INTERVAL_MS
  );
}

/** Loads build metadata and hydrates (or clears obsolete) staged dev build state from disk. */
export async function initializeDevUpdates(): Promise<BuildInfo | null> {
  if (initializePromise) return initializePromise;
  initializePromise = (async () => {
    const store = useDevUpdatesStore.getState();
    let buildInfo = store.buildInfo;
    if (!buildInfo) {
      buildInfo = await getBuildInfo();
      useDevUpdatesStore.getState().setBuildInfo(buildInfo);
    }
    try {
      const staged = await getStagedDevUpdate();
      if (staged && isStagedDevUpdateCurrent(buildInfo, staged)) {
        await clearStagedDevUpdate().catch(() => undefined);
        useDevUpdatesStore.getState().clearStagedUpdateState();
      } else {
        useDevUpdatesStore.getState().hydrateStagedUpdate(staged);
      }
    } catch (error) {
      console.warn("[dev-updates] failed to inspect staged dev build", error);
    }
    return buildInfo;
  })().finally(() => {
    initializePromise = null;
  });
  return initializePromise;
}

export interface CheckDevUpdateOptions {
  autoDownload?: boolean;
  manual?: boolean;
}

/** Checks GitHub for the latest dev build and queues an automatic download when enabled. */
export async function checkForDevUpdate(
  options: CheckDevUpdateOptions = {},
): Promise<UpdateCandidate | null> {
  if (checkingPromise) return checkingPromise;

  const manual = options.manual === true;
  checkingPromise = (async () => {
    const buildInfo = await initializeDevUpdates();
    if (!buildInfo || !isSupportedUpdatePlatform(buildInfo.platform)) {
      if (manual) {
        throw new Error(
          `Updates are unavailable on ${buildInfo?.platform ?? "this platform"}.`,
        );
      }
      return null;
    }
    if (!manual && !isNetworkOnline()) {
      return null;
    }

    const store = useDevUpdatesStore.getState();
    store.setChecking(true);
    try {
      const candidate = await checkDevUpdate(buildInfo);
      const now = Date.now();
      const latestStore = useDevUpdatesStore.getState();
      latestStore.setLatestCandidate(candidate);
      latestStore.setLastCheckedAt(now);
      latestStore.setLastCheckError(null);

      if (
        latestStore.stagedUpdate &&
        isStagedDevUpdateCurrent(buildInfo, latestStore.stagedUpdate)
      ) {
        await clearStagedDevUpdate().catch(() => undefined);
        useDevUpdatesStore.getState().clearStagedUpdateState();
      }

      const shouldAutoDownload =
        options.autoDownload ?? useDevUpdatesStore.getState().autoTrackAndDownload;
      if (shouldAutoDownload && candidate.status === "newer") {
        const handle = downloadDevUpdate(candidate, { automatic: !manual });
        void handle.promise.catch((error: unknown) => {
          if (!isAbortError(error)) {
            console.warn("[dev-updates] automatic dev build download failed", error);
          }
        });
      }

      return candidate;
    } catch (error) {
      const message = describeError(error);
      const latestStore = useDevUpdatesStore.getState();
      latestStore.setLastCheckedAt(Date.now());
      latestStore.setLastCheckError(message);
      if (manual) throw error;
      return null;
    } finally {
      useDevUpdatesStore.getState().setChecking(false);
    }
  })().finally(() => {
    checkingPromise = null;
  });

  return checkingPromise;
}

/** Runs an automatic hourly dev build check when due. */
export async function runAutomaticDevUpdateCheckIfDue(
  now: number = Date.now(),
): Promise<void> {
  const { autoTrackAndDownload, lastCheckedAt } = useDevUpdatesStore.getState();
  if (!isDevUpdateCheckDue({ autoTrackAndDownload, lastCheckedAt }, now)) {
    return;
  }
  await checkForDevUpdate({ autoDownload: true, manual: false });
}

/**
 * Queues a dev build download in the task scheduler so it appears in the Downloads
 * queue and system notification bar. Completing a newer build atomically replaces
 * any previously staged build on disk without auto-installing it.
 */
export function downloadDevUpdate(
  candidate: UpdateCandidate,
  options: { automatic?: boolean } = {},
): TaskHandle<StagedDevUpdate> {
  const targetSha = candidate.integrity.sha256.toLowerCase();
  const currentStaged = useDevUpdatesStore.getState().stagedUpdate;
  if (currentStaged && currentStaged.sha256.toLowerCase() === targetSha) {
    return {
      id: `staged:${targetSha}`,
      promise: Promise.resolve(currentStaged),
    };
  }

  if (activeDownload) {
    if (activeDownload.sha256 === targetSha) {
      return activeDownload.handle;
    }
    taskScheduler.cancel(activeDownload.taskId);
    activeDownload = null;
  }

  const locale = useAppearanceStore.getState().appLocale;
  const title = translate(locale, "downloads.devUpdate.taskTitle", {
    name: candidate.displayName,
  });
  const handle = taskScheduler.enqueueMain<StagedDevUpdate>({
    automatic: options.automatic === true,
    canCancel: true,
    canRetry: true,
    kind: "app.downloadDevUpdate",
    priority: options.automatic ? "background" : "normal",
    retryManually: () => downloadDevUpdate(candidate, { automatic: false }),
    subject: {
      path: candidate.downloadFileName,
      url: candidate.downloadUrl,
    },
    title,
    run: async (context) => {
      const buildInfo =
        useDevUpdatesStore.getState().buildInfo ?? (await initializeDevUpdates());
      if (!buildInfo) {
        throw new Error("Build metadata is unavailable.");
      }
      context.setProgress({ current: 0, total: 100 });
      context.setDetail(formatByteProgress(0, candidate.integrity.size));

      const staged = await stageDevUpdate(candidate, buildInfo, {
        onProgress: ({ receivedBytes, totalBytes }) => {
          const percent =
            totalBytes > 0
              ? Math.min(100, Math.round((receivedBytes / totalBytes) * 100))
              : 0;
          context.setProgress({ current: percent, total: 100 });
          context.setDetail(formatByteProgress(receivedBytes, totalBytes));
        },
        signal: context.signal,
        taskId: context.taskId,
      });

      context.setProgress({ current: 100, total: 100 });
      context.setDetail(formatByteProgress(staged.size, staged.size));
      useDevUpdatesStore.getState().recordStagedUpdateReady(staged);
      return staged;
    },
  });

  const tracked: ActiveDevUpdateDownload = {
    handle,
    sha256: targetSha,
    taskId: handle.id,
  };
  activeDownload = tracked;
  const clearActive = () => {
    if (activeDownload?.taskId === tracked.taskId) {
      activeDownload = null;
    }
  };
  void handle.promise.then(clearActive, clearActive);

  return handle;
}

/** Explicitly opens the OS installer for the currently staged dev build. */
export async function installReadyDevUpdate(): Promise<string> {
  const store = useDevUpdatesStore.getState();
  if (store.installing) {
    throw new Error("An update installation is already in progress.");
  }
  store.setInstalling(true);
  try {
    let staged = useDevUpdatesStore.getState().stagedUpdate;
    if (!staged) {
      staged = await getStagedDevUpdate();
      useDevUpdatesStore.getState().hydrateStagedUpdate(staged);
    }
    if (!staged) {
      throw new Error("No downloaded dev update is ready to install.");
    }
    return await installStagedDevUpdate();
  } catch (error) {
    const refreshed = await getStagedDevUpdate().catch(() => null);
    if (!refreshed) {
      useDevUpdatesStore.getState().clearStagedUpdateState();
    }
    throw error;
  } finally {
    useDevUpdatesStore.getState().setInstalling(false);
  }
}

/** Discards the staged dev build file on disk and clears its ready notification. */
export async function discardStagedDevUpdate(): Promise<void> {
  await clearStagedDevUpdate();
  useDevUpdatesStore.getState().clearStagedUpdateState();
}

export function resetDevUpdateServiceForTests(): void {
  initializePromise = null;
  checkingPromise = null;
  activeDownload = null;
}
