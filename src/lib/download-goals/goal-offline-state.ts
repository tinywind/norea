import { listDownloadGoalWindowChapters } from "../../db/queries/chapter";
import {
  listDownloadGoalExcludedChapterIdsByNovels,
  listDownloadGoalNovels,
} from "../../db/queries/novel-download-goal";
import { useDownloadGoalSettingsStore } from "../../store/download-goals";
import { useReaderStore } from "../../store/reader";
import { pluginManager } from "../plugins/manager";
import { isChapterDownloadQueued } from "../tasks/chapter-download";
import { getChapterDownloadFailureSnapshot } from "../tasks/chapter-download-failures";
import {
  automaticDownloadActiveFilter,
  partitionGoalTargets,
  rememberedChaptersForNovels,
} from "./goal-targets";

/**
 * A goal novel's offline state for its library card: every covered chapter on the device,
 * chapters still to download, or something the user must fix (a failure, missing images,
 * or an uninstalled source).
 */
export type DownloadGoalOfflineState = "ready" | "downloading" | "attention";

/** Offline state per novel with a goal in effect; novels without one are absent. */
export async function describeDownloadGoalOfflineStates(nowSeconds = Math.floor(Date.now() / 1000)): Promise<
  Map<number, DownloadGoalOfflineState>
> {
  const { automaticGoal: goal, automaticActiveWindow: activeWindow } = useDownloadGoalSettingsStore.getState();
  const states = new Map<number, DownloadGoalOfflineState>();
  if (goal.kind === "none") return states;
  const activeFilter = automaticDownloadActiveFilter(goal, activeWindow, nowSeconds);
  const novels = await listDownloadGoalNovels(activeFilter);
  if (novels.length === 0) return states;
  await pluginManager.loadInstalledFromDb();
  const failed = new Set(getChapterDownloadFailureSnapshot().map((row) => row.chapterId));
  const installedNovels = [];
  for (const novel of novels) {
    if (!pluginManager.getPlugin(novel.pluginId)) {
      states.set(novel.id, "attention");
    } else {
      installedNovels.push(novel);
    }
  }
  if (installedNovels.length === 0) return states;
  const installedNovelIds = installedNovels.map((novel) => novel.id);
  const remembered = rememberedChaptersForNovels(
    installedNovelIds,
    useReaderStore.getState().lastReadChapterByNovel,
  );
  const [windowsByNovel, excludedIds] = await Promise.all([
    listDownloadGoalWindowChapters(installedNovelIds, goal, remembered),
    listDownloadGoalExcludedChapterIdsByNovels(installedNovelIds),
  ]);
  const excluded = new Set(excludedIds);
  for (const novel of installedNovels) {
    const windowChapters = windowsByNovel.get(novel.id) ?? [];
    let failures = 0;
    const targets = partitionGoalTargets(
      windowChapters,
      (chapter) => chapter.isDownloadQueued || isChapterDownloadQueued(chapter.id),
      (chapter) => {
        if (excluded.has(chapter.id)) return true;
        if (!failed.has(chapter.id)) return false;
        failures += 1;
        return true;
      },
    );
    states.set(
      novel.id,
      failures > 0 || targets.missingMedia.length > 0
        ? "attention"
        : targets.inFlight > 0 || targets.pending.length > 0
          ? "downloading"
          : "ready",
    );
  }
  return states;
}
