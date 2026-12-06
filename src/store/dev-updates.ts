import { create } from "zustand";
import { persist } from "zustand/middleware";
import type {
  BuildInfo,
  StagedDevUpdate,
  UpdateCandidate,
} from "../lib/update";

export const DEV_UPDATES_STORAGE_KEY = "dev-updates";

interface DevUpdatesState {
  /** Persisted toggle on Settings > Developer & diagnostics. */
  autoTrackAndDownload: boolean;
  /** Unix ms of the last dev update check attempt. */
  lastCheckedAt: number | null;
  /** Runtime metadata loaded from the host. */
  buildInfo: BuildInfo | null;
  latestCandidate: UpdateCandidate | null;
  stagedUpdate: StagedDevUpdate | null;
  checking: boolean;
  installing: boolean;
  lastCheckError: string | null;
  /** Bumped each time a verified dev build is staged (or replaced) so notifications update. */
  readyNotificationSerial: number;
  /** Bumped when a staged dev build is cleared so ready notifications are dismissed. */
  readyNotificationClearedSerial: number;
  setAutoTrackAndDownload: (enabled: boolean) => void;
  setBuildInfo: (buildInfo: BuildInfo | null) => void;
  setChecking: (checking: boolean) => void;
  setInstalling: (installing: boolean) => void;
  setLatestCandidate: (candidate: UpdateCandidate | null) => void;
  setLastCheckedAt: (timestamp: number | null) => void;
  setLastCheckError: (error: string | null) => void;
  hydrateStagedUpdate: (staged: StagedDevUpdate | null) => void;
  recordStagedUpdateReady: (staged: StagedDevUpdate) => void;
  clearStagedUpdateState: () => void;
}

function timestampOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

export const useDevUpdatesStore = create<DevUpdatesState>()(
  persist(
    (set) => ({
      autoTrackAndDownload: false,
      lastCheckedAt: null,
      buildInfo: null,
      latestCandidate: null,
      stagedUpdate: null,
      checking: false,
      installing: false,
      lastCheckError: null,
      readyNotificationSerial: 0,
      readyNotificationClearedSerial: 0,
      setAutoTrackAndDownload: (enabled) =>
        set({ autoTrackAndDownload: Boolean(enabled) }),
      setBuildInfo: (buildInfo) => set({ buildInfo }),
      setChecking: (checking) => set({ checking }),
      setInstalling: (installing) => set({ installing }),
      setLatestCandidate: (latestCandidate) => set({ latestCandidate }),
      setLastCheckedAt: (lastCheckedAt) => set({ lastCheckedAt }),
      setLastCheckError: (lastCheckError) => set({ lastCheckError }),
      hydrateStagedUpdate: (stagedUpdate) => set({ stagedUpdate }),
      recordStagedUpdateReady: (stagedUpdate) =>
        set((state) => ({
          stagedUpdate,
          readyNotificationSerial: state.readyNotificationSerial + 1,
        })),
      clearStagedUpdateState: () =>
        set((state) => ({
          stagedUpdate: null,
          readyNotificationClearedSerial: state.readyNotificationClearedSerial + 1,
        })),
    }),
    {
      name: DEV_UPDATES_STORAGE_KEY,
      partialize: ({ autoTrackAndDownload, lastCheckedAt }) => ({
        autoTrackAndDownload,
        lastCheckedAt,
      }),
      merge: (persistedState, currentState) => {
        if (persistedState === null || typeof persistedState !== "object") {
          return currentState;
        }
        const persisted = persistedState as Record<string, unknown>;
        return {
          ...currentState,
          autoTrackAndDownload: persisted.autoTrackAndDownload === true,
          lastCheckedAt: timestampOrNull(persisted.lastCheckedAt),
        };
      },
    },
  ),
);
