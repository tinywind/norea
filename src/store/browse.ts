import { create } from "zustand";
import { persist } from "zustand/middleware";
import {
  DEFAULT_SOURCE_REQUEST_TIMEOUT_SECONDS,
  normalizeSourceRequestTimeoutSeconds,
  setConfiguredSourceRequestTimeoutSeconds,
} from "../lib/http/request-timeout";
import { taskScheduler } from "../lib/tasks/scheduler";
import type { LibraryDisplayMode } from "./library";

export { DEFAULT_SOURCE_REQUEST_TIMEOUT_SECONDS };
export const DEFAULT_SOURCE_WORK_CONCURRENCY = 3;
export const DEFAULT_CHAPTER_DOWNLOAD_COOLDOWN_SECONDS = 1;
export const DEFAULT_SOURCE_DISPLAY_MODE: LibraryDisplayMode = "comfortable";
export const DEFAULT_SOURCE_NOVELS_PER_ROW = 3;
export const MIN_SOURCE_NOVELS_PER_ROW = 1;
export const MAX_SOURCE_NOVELS_PER_ROW = 5;

function normalizeStringArray(
  value: unknown,
  fallback: string[],
): string[] {
  if (!Array.isArray(value)) return fallback;
  return value.filter((item): item is string => typeof item === "string");
}

function normalizeConcurrency(
  value: unknown,
  fallback = DEFAULT_SOURCE_WORK_CONCURRENCY,
): number {
  const numeric = typeof value === "number" ? value : fallback;
  if (!Number.isFinite(numeric)) return fallback;
  return Math.max(1, Math.min(10, Math.round(numeric)));
}

function normalizeChapterDownloadCooldownSeconds(value: unknown): number {
  const numeric =
    typeof value === "number"
      ? value
      : DEFAULT_CHAPTER_DOWNLOAD_COOLDOWN_SECONDS;
  if (!Number.isFinite(numeric)) {
    return DEFAULT_CHAPTER_DOWNLOAD_COOLDOWN_SECONDS;
  }
  return Math.max(0, Math.min(60, Math.round(numeric)));
}

function normalizeSourceDisplayMode(value: unknown): LibraryDisplayMode {
  return value === "compact" ||
    value === "comfortable" ||
    value === "cover-only" ||
    value === "list"
    ? value
    : DEFAULT_SOURCE_DISPLAY_MODE;
}

function normalizeSourceNovelsPerRow(value: unknown): number {
  const numeric =
    typeof value === "number" ? value : DEFAULT_SOURCE_NOVELS_PER_ROW;
  if (!Number.isFinite(numeric)) return DEFAULT_SOURCE_NOVELS_PER_ROW;
  return Math.max(
    MIN_SOURCE_NOVELS_PER_ROW,
    Math.min(MAX_SOURCE_NOVELS_PER_ROW, Math.round(numeric)),
  );
}

export type GlobalSearchSort = "pinned" | "name";

function normalizeGlobalSearchSort(value: unknown): GlobalSearchSort {
  return value === "name" ? "name" : "pinned";
}

interface BrowseState {
  /**
   * URL pending insertion via the Add Repository modal, set by
   * a `norea://repo/add?url=...` deep-link or other intent.
   * The Browse route consumes and clears it on render.
   */
  pendingRepoUrl: string | null;
  pluginLanguageFilter: string[];
  sourceWorkConcurrency: number;
  sourceRequestTimeoutSeconds: number;
  chapterDownloadCooldownSeconds: number;
  pinnedPluginIds: string[];
  lastUsedPluginId: string | null;
  /** Order of global search result sections; the last choice is kept. */
  globalSearchSort: GlobalSearchSort;
  /** Display layout for browsing a source catalog. */
  sourceDisplayMode: LibraryDisplayMode;
  /** Grid columns per row for browsing a source catalog. */
  sourceNovelsPerRow: number;
  /** Display layout for browsing the content server catalog. */
  serverDisplayMode: LibraryDisplayMode;
  /** Grid columns per row for browsing the content server catalog. */
  serverNovelsPerRow: number;
  /** Install newer versions from each plugin's publisher without asking. */
  autoUpdateExtensions: boolean;
  /** Unpersisted last submitted global search text restored across Browse tab switches. */
  lastGlobalSearchQuery: string;
  setPendingRepoUrl: (url: string | null) => void;
  clearPendingRepoUrl: () => void;
  setPluginLanguageFilter: (languages: string[]) => void;
  setSourceWorkConcurrency: (concurrency: number) => void;
  setSourceRequestTimeoutSeconds: (seconds: number) => void;
  setChapterDownloadCooldownSeconds: (seconds: number) => void;
  togglePinnedPlugin: (pluginId: string) => void;
  setLastUsedPluginId: (pluginId: string | null) => void;
  setGlobalSearchSort: (sort: GlobalSearchSort) => void;
  setSourceDisplayMode: (mode: LibraryDisplayMode) => void;
  setSourceNovelsPerRow: (novelsPerRow: number) => void;
  setServerDisplayMode: (mode: LibraryDisplayMode) => void;
  setServerNovelsPerRow: (novelsPerRow: number) => void;
  setAutoUpdateExtensions: (enabled: boolean) => void;
  setLastGlobalSearchQuery: (query: string) => void;
}

export const useBrowseStore = create<BrowseState>()(
  persist(
    (set) => ({
      pendingRepoUrl: null,
      pluginLanguageFilter: [],
      sourceWorkConcurrency: DEFAULT_SOURCE_WORK_CONCURRENCY,
      sourceRequestTimeoutSeconds: DEFAULT_SOURCE_REQUEST_TIMEOUT_SECONDS,
      chapterDownloadCooldownSeconds:
        DEFAULT_CHAPTER_DOWNLOAD_COOLDOWN_SECONDS,
      pinnedPluginIds: [],
      lastUsedPluginId: null,
      globalSearchSort: "pinned",
      sourceDisplayMode: DEFAULT_SOURCE_DISPLAY_MODE,
      sourceNovelsPerRow: DEFAULT_SOURCE_NOVELS_PER_ROW,
      serverDisplayMode: DEFAULT_SOURCE_DISPLAY_MODE,
      serverNovelsPerRow: DEFAULT_SOURCE_NOVELS_PER_ROW,
      autoUpdateExtensions: false,
      lastGlobalSearchQuery: "",
      setPendingRepoUrl: (pendingRepoUrl) => set({ pendingRepoUrl }),
      clearPendingRepoUrl: () => set({ pendingRepoUrl: null }),
      setPluginLanguageFilter: (pluginLanguageFilter) =>
        set({
          pluginLanguageFilter: normalizeStringArray(
            pluginLanguageFilter,
            [],
          ),
        }),
      setSourceWorkConcurrency: (sourceWorkConcurrency) => {
        const concurrency = normalizeConcurrency(sourceWorkConcurrency);
        taskScheduler.setSourceForegroundConcurrency(concurrency);
        set({
          sourceWorkConcurrency: concurrency,
        });
      },
      setSourceRequestTimeoutSeconds: (sourceRequestTimeoutSeconds) => {
        const timeoutSeconds = setConfiguredSourceRequestTimeoutSeconds(
          sourceRequestTimeoutSeconds,
        );
        set({
          sourceRequestTimeoutSeconds: timeoutSeconds,
        });
      },
      setChapterDownloadCooldownSeconds: (chapterDownloadCooldownSeconds) =>
        set({
          chapterDownloadCooldownSeconds:
            normalizeChapterDownloadCooldownSeconds(
              chapterDownloadCooldownSeconds,
            ),
        }),
      togglePinnedPlugin: (pluginId) =>
        set((state) => ({
          pinnedPluginIds: state.pinnedPluginIds.includes(pluginId)
            ? state.pinnedPluginIds.filter((id) => id !== pluginId)
            : [...state.pinnedPluginIds, pluginId],
        })),
      setLastUsedPluginId: (lastUsedPluginId) => set({ lastUsedPluginId }),
      setGlobalSearchSort: (globalSearchSort) =>
        set({ globalSearchSort: normalizeGlobalSearchSort(globalSearchSort) }),
      setSourceDisplayMode: (sourceDisplayMode) =>
        set({ sourceDisplayMode: normalizeSourceDisplayMode(sourceDisplayMode) }),
      setSourceNovelsPerRow: (sourceNovelsPerRow) =>
        set({
          sourceNovelsPerRow: normalizeSourceNovelsPerRow(sourceNovelsPerRow),
        }),
      setServerDisplayMode: (serverDisplayMode) =>
        set({ serverDisplayMode: normalizeSourceDisplayMode(serverDisplayMode) }),
      setServerNovelsPerRow: (serverNovelsPerRow) =>
        set({
          serverNovelsPerRow: normalizeSourceNovelsPerRow(serverNovelsPerRow),
        }),
      setAutoUpdateExtensions: (autoUpdateExtensions) => set({ autoUpdateExtensions }),
      setLastGlobalSearchQuery: (lastGlobalSearchQuery) =>
        set({ lastGlobalSearchQuery }),
    }),
    {
      name: "browse-plugin-settings",
      merge: (persistedState, currentState) => {
        if (persistedState === null || typeof persistedState !== "object") {
          return currentState;
        }
        const persisted = persistedState as Partial<BrowseState>;
        const sourceWorkConcurrency = normalizeConcurrency(
          persisted.sourceWorkConcurrency,
        );
        taskScheduler.setSourceForegroundConcurrency(sourceWorkConcurrency);
        const sourceRequestTimeoutSeconds =
          setConfiguredSourceRequestTimeoutSeconds(
            persisted.sourceRequestTimeoutSeconds,
          );
        return {
          ...currentState,
          pluginLanguageFilter: normalizeStringArray(
            persisted.pluginLanguageFilter,
            currentState.pluginLanguageFilter,
          ),
          sourceWorkConcurrency,
          sourceRequestTimeoutSeconds,
          chapterDownloadCooldownSeconds:
            normalizeChapterDownloadCooldownSeconds(
              persisted.chapterDownloadCooldownSeconds,
            ),
          pinnedPluginIds: normalizeStringArray(
            persisted.pinnedPluginIds,
            currentState.pinnedPluginIds,
          ),
          lastUsedPluginId:
            typeof persisted.lastUsedPluginId === "string"
              ? persisted.lastUsedPluginId
              : null,
          globalSearchSort: normalizeGlobalSearchSort(persisted.globalSearchSort),
          sourceDisplayMode: normalizeSourceDisplayMode(
            persisted.sourceDisplayMode,
          ),
          sourceNovelsPerRow: normalizeSourceNovelsPerRow(
            persisted.sourceNovelsPerRow,
          ),
          serverDisplayMode: normalizeSourceDisplayMode(
            persisted.serverDisplayMode,
          ),
          serverNovelsPerRow: normalizeSourceNovelsPerRow(
            persisted.serverNovelsPerRow,
          ),
          autoUpdateExtensions: persisted.autoUpdateExtensions === true,
        };
      },
      partialize: (state) => ({
        pluginLanguageFilter: normalizeStringArray(
          state.pluginLanguageFilter,
          [],
        ),
        sourceWorkConcurrency: normalizeConcurrency(
          state.sourceWorkConcurrency,
        ),
        sourceRequestTimeoutSeconds: normalizeSourceRequestTimeoutSeconds(
          state.sourceRequestTimeoutSeconds,
        ),
        chapterDownloadCooldownSeconds:
          normalizeChapterDownloadCooldownSeconds(
            state.chapterDownloadCooldownSeconds,
          ),
        pinnedPluginIds: normalizeStringArray(state.pinnedPluginIds, []),
        lastUsedPluginId: state.lastUsedPluginId,
        globalSearchSort: normalizeGlobalSearchSort(state.globalSearchSort),
        sourceDisplayMode: normalizeSourceDisplayMode(state.sourceDisplayMode),
        sourceNovelsPerRow: normalizeSourceNovelsPerRow(
          state.sourceNovelsPerRow,
        ),
        serverDisplayMode: normalizeSourceDisplayMode(state.serverDisplayMode),
        serverNovelsPerRow: normalizeSourceNovelsPerRow(
          state.serverNovelsPerRow,
        ),
        autoUpdateExtensions: state.autoUpdateExtensions,
      }),
    },
  ),
);

export function getSourceRequestTimeoutSeconds(): number {
  return normalizeSourceRequestTimeoutSeconds(
    useBrowseStore.getState().sourceRequestTimeoutSeconds,
  );
}

export function getSourceRequestTimeoutMs(): number {
  return getSourceRequestTimeoutSeconds() * 1000;
}
