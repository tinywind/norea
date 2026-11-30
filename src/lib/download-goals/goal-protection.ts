import {
  isChapterProtectedByDownloadGoal,
  listDownloadGoalProtectedChapterIds,
} from "../../db/queries/novel-download-goal";
import { useDownloadGoalSettingsStore } from "../../store/download-goals";
import { useReaderStore } from "../../store/reader";
import { automaticDownloadActiveFilter, rememberedChaptersForNovels } from "./goal-targets";

/**
 * Chapters of these novels that a download goal in effect keeps downloaded: the
 * keep-ahead window or every remaining chapter after the reading position, or the
 * whole novel. Deleting one of them is something a goal would undo.
 */
export async function listGoalProtectedChapterIds(novelIds: readonly number[]): Promise<Set<number>> {
  if (novelIds.length === 0) return new Set();
  const { automaticGoal: goal, automaticActiveWindow: activeWindow } = useDownloadGoalSettingsStore.getState();
  if (goal.kind === "none") return new Set();
  const activeFilter = automaticDownloadActiveFilter(goal, activeWindow);
  const remembered = rememberedChaptersForNovels(
    novelIds,
    useReaderStore.getState().lastReadChapterByNovel,
  );
  return new Set(
    await listDownloadGoalProtectedChapterIds(activeFilter, goal, novelIds, remembered),
  );
}

/**
 * Targeted single-chapter protection check used for pre-delete TOCTOU validation
 * without transferring a novel's full chapter list across IPC.
 */
export async function isChapterGoalProtected(
  novelId: number,
  chapterId: number,
): Promise<boolean> {
  const { automaticGoal: goal, automaticActiveWindow: activeWindow } = useDownloadGoalSettingsStore.getState();
  if (goal.kind === "none") return false;
  const activeFilter = automaticDownloadActiveFilter(goal, activeWindow);
  const rememberedChapterId = useReaderStore.getState().lastReadChapterByNovel[novelId];
  return isChapterProtectedByDownloadGoal(
    activeFilter,
    goal,
    novelId,
    chapterId,
    rememberedChapterId,
  );
}
