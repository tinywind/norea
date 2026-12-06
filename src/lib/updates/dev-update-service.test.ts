import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  BuildInfo,
  StagedDevUpdate,
  UpdateCandidate,
} from "../update";

const updateMocks = vi.hoisted(() => ({
  checkDevUpdate: vi.fn(),
  clearStagedDevUpdate: vi.fn(),
  getBuildInfo: vi.fn(),
  getStagedDevUpdate: vi.fn(),
  installStagedDevUpdate: vi.fn(),
  stageDevUpdate: vi.fn(),
}));

vi.mock("../update", async () => {
  const actual = await vi.importActual<typeof import("../update")>("../update");
  return {
    ...actual,
    checkDevUpdate: updateMocks.checkDevUpdate,
    clearStagedDevUpdate: updateMocks.clearStagedDevUpdate,
    getBuildInfo: updateMocks.getBuildInfo,
    getStagedDevUpdate: updateMocks.getStagedDevUpdate,
    installStagedDevUpdate: updateMocks.installStagedDevUpdate,
    stageDevUpdate: updateMocks.stageDevUpdate,
  };
});

import { useDevUpdatesStore } from "../../store/dev-updates";
import { useNetworkStore } from "../network";
import { taskScheduler } from "../tasks/scheduler";
import {
  checkForDevUpdate,
  DEV_UPDATE_CHECK_INTERVAL_MS,
  discardStagedDevUpdate,
  downloadDevUpdate,
  initializeDevUpdates,
  installReadyDevUpdate,
  isDevUpdateCheckDue,
  resetDevUpdateServiceForTests,
} from "./dev-update-service";

const ANDROID_BUILD: BuildInfo = {
  appVersion: "0.2.0",
  buildChannel: "dev",
  buildTime: "2026-12-03T12:00:00Z",
  buildVersion: null,
  gitSha: "1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  githubRunAttempt: "1",
  githubRunId: "100",
  platform: "android-arm64",
  targetArch: "aarch64",
  targetFamily: "unix",
  targetOs: "android",
};

function makeCandidate(runId: string, sha256: string, status: UpdateCandidate["status"] = "newer"): UpdateCandidate {
  return {
    assetName: "norea-arm64.apk",
    channel: "dev",
    devRun: {
      artifactName: "norea-arm64.apk",
      headSha: `head-${runId}`,
      runAttempt: "1",
      runId,
      workflow: "android.yml",
    },
    displayName: `#${runId}`,
    downloadFileName: "norea-arm64.apk",
    downloadSize: 2048,
    downloadUrl: `https://github.com/tinywind/norea/releases/download/dev-0.2/norea-arm64.apk`,
    integrity: {
      sha256,
      signature: null,
      signingKeyId: null,
      size: 2048,
    },
    remoteTime: "2026-12-06T12:00:00Z",
    remoteVersion: null,
    sourceUrl: "https://github.com/tinywind/norea/releases/tag/dev-0.2",
    status,
  };
}

function makeStaged(runId: string, sha256: string): StagedDevUpdate {
  return {
    assetName: "norea-arm64.apk",
    displayName: `#${runId}`,
    downloadFileName: "norea-arm64.apk",
    downloadedAt: 1_796_500_000_000,
    headSha: `head-${runId}`,
    installerPath: `/data/cache/Norea Updates/staged-dev/${sha256.slice(0, 12)}-norea-arm64.apk`,
    remoteTime: "2026-12-06T12:00:00Z",
    runAttempt: "1",
    runId,
    sha256,
    size: 2048,
  };
}

function clearSchedulerTasks(): void {
  taskScheduler.cancelActiveTasks({ discardQueued: true });
  for (const record of taskScheduler.getSnapshot().records) {
    taskScheduler.forgetSettledTask(record.id);
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  resetDevUpdateServiceForTests();
  clearSchedulerTasks();
  useNetworkStore.setState({ connectivity: "online", revision: 0 });
  useDevUpdatesStore.setState({
    autoTrackAndDownload: false,
    buildInfo: null,
    checking: false,
    installing: false,
    lastCheckError: null,
    lastCheckedAt: null,
    latestCandidate: null,
    readyNotificationClearedSerial: 0,
    readyNotificationSerial: 0,
    stagedUpdate: null,
  });
  updateMocks.getBuildInfo.mockResolvedValue(ANDROID_BUILD);
  updateMocks.getStagedDevUpdate.mockResolvedValue(null);
  updateMocks.clearStagedDevUpdate.mockResolvedValue(undefined);
  updateMocks.installStagedDevUpdate.mockResolvedValue(
    "/data/cache/Norea Updates/staged-dev/norea-arm64.apk",
  );
});

afterEach(() => {
  resetDevUpdateServiceForTests();
  clearSchedulerTasks();
});

describe("dev update service", () => {
  it("evaluates the hourly automatic check cadence", () => {
    const now = 10 * DEV_UPDATE_CHECK_INTERVAL_MS;
    expect(isDevUpdateCheckDue({ autoTrackAndDownload: false, lastCheckedAt: null }, now)).toBe(false);
    expect(isDevUpdateCheckDue({ autoTrackAndDownload: true, lastCheckedAt: null }, now)).toBe(true);
    expect(
      isDevUpdateCheckDue(
        { autoTrackAndDownload: true, lastCheckedAt: now - DEV_UPDATE_CHECK_INTERVAL_MS + 1 },
        now,
      ),
    ).toBe(false);
    expect(
      isDevUpdateCheckDue(
        { autoTrackAndDownload: true, lastCheckedAt: now - DEV_UPDATE_CHECK_INTERVAL_MS },
        now,
      ),
    ).toBe(true);
  });

  it("clears an obsolete staged dev build once the running app already matches it", async () => {
    updateMocks.getStagedDevUpdate.mockResolvedValue(
      makeStaged("100", "a".repeat(64)),
    );

    await initializeDevUpdates();

    expect(updateMocks.clearStagedDevUpdate).toHaveBeenCalledOnce();
    expect(useDevUpdatesStore.getState().stagedUpdate).toBeNull();
  });

  it("auto-downloads a newer dev build into the queue without auto-installing it", async () => {
    const sha = "b".repeat(64);
    const candidate = makeCandidate("101", sha);
    const staged = makeStaged("101", sha);
    useDevUpdatesStore.getState().setAutoTrackAndDownload(true);
    updateMocks.checkDevUpdate.mockResolvedValue(candidate);
    updateMocks.stageDevUpdate.mockImplementation(async (_cand, _info, options) => {
      options?.onProgress?.({ receivedBytes: 1024, totalBytes: 2048 });
      return staged;
    });

    await checkForDevUpdate({ manual: false });
    await vi.waitFor(() => {
      expect(useDevUpdatesStore.getState().stagedUpdate).toEqual(staged);
    });

    expect(updateMocks.installStagedDevUpdate).not.toHaveBeenCalled();
    expect(useDevUpdatesStore.getState().readyNotificationSerial).toBe(1);
    const taskRecord = taskScheduler
      .getSnapshot()
      .records.find((record) => record.kind === "app.downloadDevUpdate");
    expect(taskRecord?.status).toBe("succeeded");
    expect(taskRecord?.progress).toEqual({ current: 100, total: 100 });
  });

  it("cancels an older in-flight download and replaces the staged build when a newer release arrives", async () => {
    const shaOld = "c".repeat(64);
    const shaNew = "d".repeat(64);
    const oldCandidate = makeCandidate("101", shaOld);
    const newCandidate = makeCandidate("102", shaNew);
    const newStaged = makeStaged("102", shaNew);

    let abortObserved = false;
    updateMocks.stageDevUpdate.mockImplementation((candidate, _info, options) => {
      if (candidate.integrity.sha256 === shaOld) {
        return new Promise((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => {
            abortObserved = true;
            reject(new DOMException("Download was cancelled.", "AbortError"));
          });
        });
      }
      return Promise.resolve(newStaged);
    });

    const first = downloadDevUpdate(oldCandidate, { automatic: true });
    await vi.waitFor(() => {
      expect(updateMocks.stageDevUpdate).toHaveBeenCalledTimes(1);
    });

    const second = downloadDevUpdate(newCandidate, { automatic: true });
    await expect(first.promise).rejects.toThrow();
    expect(abortObserved).toBe(true);
    await expect(second.promise).resolves.toEqual(newStaged);
    expect(useDevUpdatesStore.getState().stagedUpdate).toEqual(newStaged);
    expect(useDevUpdatesStore.getState().readyNotificationSerial).toBe(1);
  });

  it("installs explicitly on user action and clears notification state on discard", async () => {
    const staged = makeStaged("103", "e".repeat(64));
    useDevUpdatesStore.getState().recordStagedUpdateReady(staged);

    const openedPath = await installReadyDevUpdate();
    expect(openedPath).toContain("norea-arm64.apk");
    expect(updateMocks.installStagedDevUpdate).toHaveBeenCalledOnce();
    // Staged file stays available in case the user cancels the OS installer dialog.
    expect(useDevUpdatesStore.getState().stagedUpdate).toEqual(staged);

    await discardStagedDevUpdate();
    expect(updateMocks.clearStagedDevUpdate).toHaveBeenCalledOnce();
    expect(useDevUpdatesStore.getState().stagedUpdate).toBeNull();
    expect(useDevUpdatesStore.getState().readyNotificationClearedSerial).toBe(1);
  });
});
