import { useMemo } from "react";
import { useQuery, type QueryClient } from "@tanstack/react-query";
import {
  listRepositories,
  type PluginRepository,
} from "../../db/queries/repository";
import { translate, useTranslation } from "../../i18n";
import {
  fetchAllAvailable,
  findPluginUpdates,
  installedPluginPublisher,
  listCachedAvailableEntries,
  type PluginUpdateOutcome,
} from "../../lib/plugins/catalog";
import { pluginManager } from "../../lib/plugins/manager";
import { enqueueMainTask } from "../../lib/tasks/main-tasks";
import { isTauriRuntime } from "../../lib/tauri-runtime";
import { useAppearanceStore } from "../../store/appearance";
import { showSettingsToast } from "../settings/settings-toast";

export const REPO_QUERY_KEY = ["repository", "list"] as const;
export const AVAILABLE_QUERY_KEY = ["plugin", "available"] as const;
export const INSTALLED_QUERY_KEY = ["plugin", "installed"] as const;

/** `true` refetches every repository; a URL refetches only that one. */
let forceRefreshNext: boolean | string = false;

export function useInstalledPlugins(enabled: boolean) {
  return useQuery({
    meta: { errorPresentation: "inline" },
    queryKey: INSTALLED_QUERY_KEY,
    queryFn: async () => {
      if (isTauriRuntime()) {
        await pluginManager.loadInstalledFromDb();
      }
      return pluginManager.list();
    },
    staleTime: 0,
    enabled,
  });
}

export function useRepositories(enabled: boolean) {
  return useQuery({
    meta: { errorPresentation: "inline" },
    queryKey: REPO_QUERY_KEY,
    queryFn: listRepositories,
    enabled,
  });
}

/**
 * The enabled repositories' indexes in priority order, read cache-first
 * unless a refresh was requested. The repository list is read when the query
 * runs, so a list change and its invalidation never race.
 */
export function useAvailablePlugins(
  repos: readonly PluginRepository[] | undefined,
  enabled: boolean,
) {
  const { t } = useTranslation();
  return useQuery({
    meta: { errorPresentation: "inline" },
    queryKey: AVAILABLE_QUERY_KEY,
    queryFn: async ({ signal }) => {
      const force = forceRefreshNext;
      forceRefreshNext = false;
      const current = await listRepositories();
      if (force === false) return fetchAllAvailable(current, false, signal);
      return enqueueMainTask({
        kind: "repository.refreshIndex",
        title: t("browse.repositoryIndex"),
        run: (context) => fetchAllAvailable(current, force, context.signal),
      }).promise;
    },
    enabled: enabled && !!repos && repos.length > 0,
  });
}

/**
 * Repository entries already in the local index cache, without any network
 * request, for surfaces that only hint at updates.
 */
export function useCachedAvailablePlugins(enabled: boolean) {
  return useQuery({
    queryKey: [...AVAILABLE_QUERY_KEY, "cached"] as const,
    queryFn: listCachedAvailableEntries,
    enabled,
  });
}

/**
 * Refetches every repository index, or only `repoUrl`'s, from the network on
 * the next load.
 */
export function refreshAvailablePlugins(queryClient: QueryClient, repoUrl?: string): void {
  forceRefreshNext = repoUrl ?? true;
  void queryClient.invalidateQueries({ queryKey: AVAILABLE_QUERY_KEY });
}

/** Update count from the cached index, for the Extensions entry badges. */
export function usePluginUpdateCount(active: boolean): number {
  const installed = useInstalledPlugins(active);
  const cachedAvailable = useCachedAvailablePlugins(active);
  return useMemo(
    () =>
      findPluginUpdates(installed.data ?? [], cachedAvailable.data ?? [], installedPluginPublisher)
        .length,
    [cachedAvailable.data, installed.data],
  );
}

/** Toasts how many automatic updates applied and how many failed. */
export function reportAutomaticExtensionUpdates(outcomes: readonly PluginUpdateOutcome[]): void {
  const locale = useAppearanceStore.getState().appLocale;
  const failed = outcomes.filter((outcome) => outcome.error !== undefined).length;
  const updated = outcomes.length - failed;
  if (updated > 0) {
    showSettingsToast("ok", translate(locale, "extensions.autoUpdate.updated", { count: updated }));
  }
  if (failed > 0) {
    showSettingsToast(
      "danger",
      translate(locale, "extensions.updateFailedTitle", { count: failed }),
      translate(locale, "extensions.updateFailedMessage"),
    );
  }
}
