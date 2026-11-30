import {
  getAdjacentChapter,
  hasStoredChapterContent,
  type ChapterListRow,
} from "../../db/queries/chapter";
import { getNovelById, type NovelDetailRecord } from "../../db/queries/novel";
import {
  cancelChapterDownloadBatches,
  enqueueChapterDownload,
} from "../tasks/chapter-download";
import {
  isServerChapterMissingFailure,
  isServerChapterMissingWithoutSourceFailure,
} from "../tasks/download-failure";
import { taskScheduler, type TaskHandle } from "../tasks/scheduler";

export type ReaderNavigationChapter = Pick<
  ChapterListRow,
  | "id"
  | "novelId"
  | "position"
  | "isDownloaded"
  | "contentBytes"
  | "path"
  | "name"
  | "chapterNumber"
  | "contentType"
>;

export type ReaderChapterUnavailable =
  | { reason: "failed"; message: string }
  | { reason: "not-found" }
  | { reason: "offline" };

export interface ReaderChapterDownloadFailure {
  chapterId: number;
  message: string;
}

export type ReaderChapterNovelInfo = Pick<
  NovelDetailRecord,
  "id" | "pluginId" | "name" | "path"
>;

export function hasReaderStoredChapterContent(
  chapter: Pick<ReaderNavigationChapter, "isDownloaded" | "contentBytes">,
): boolean {
  return hasStoredChapterContent(chapter);
}

export function fetchReaderChapterNovel(
  novelId: number,
): Promise<NovelDetailRecord | null> {
  return getNovelById(novelId);
}

export function shouldUseSourceFallbackOnChapterRetry(
  chapterId: number,
  downloadFailure: ReaderChapterDownloadFailure | null,
): boolean {
  return Boolean(
    downloadFailure?.chapterId === chapterId &&
      isServerChapterMissingFailure(downloadFailure.message) &&
      !isServerChapterMissingWithoutSourceFailure(downloadFailure.message),
  );
}

export function deriveReaderChapterAvailability({
  chapter,
  missingNovelChapterId,
  downloadFailure,
  connectivity,
}: {
  chapter: ReaderNavigationChapter | undefined;
  missingNovelChapterId: number | null;
  downloadFailure: ReaderChapterDownloadFailure | null;
  connectivity: string;
}): {
  chapterMissingContent: boolean;
  chapterUnavailable: ReaderChapterUnavailable | null;
} {
  const chapterMissingContent = Boolean(
    chapter && !hasStoredChapterContent(chapter),
  );
  const chapterUnavailable: ReaderChapterUnavailable | null =
    !chapterMissingContent
      ? null
      : missingNovelChapterId === chapter?.id
        ? { reason: "not-found" }
        : downloadFailure && downloadFailure.chapterId === chapter?.id
          ? { reason: "failed", message: downloadFailure.message }
          : connectivity === "offline" || connectivity === "limited"
            ? { reason: "offline" }
            : null;
  return { chapterMissingContent, chapterUnavailable };
}

export async function resolveAdjacentReaderChapter(
  chapter: Pick<ReaderNavigationChapter, "novelId" | "position">,
  direction: 1 | -1,
  listedAdjacent: ReaderNavigationChapter | undefined,
): Promise<ReaderNavigationChapter | null> {
  if (listedAdjacent) return listedAdjacent;
  return getAdjacentChapter(chapter.novelId, chapter.position, direction);
}

export function cancelReaderChapterDownloadTask(taskId: string): void {
  if (!cancelChapterDownloadBatches([taskId])) {
    taskScheduler.cancel(taskId);
  }
}

export interface ReaderChapterDownloadHandlers {
  sourceFallback?: boolean;
  title: string;
  loadNovel: (novelId: number) => Promise<ReaderChapterNovelInfo | null>;
  onNovelMissing: (chapterId: number) => void;
  onDownloaded: (targetChapter: ReaderNavigationChapter) => Promise<void>;
  onFailed: (chapterId: number, message: string) => void;
  onFinished: (chapterId: number) => void;
}

export interface ReaderChapterOpenController {
  isAutoDownloading: (chapterId: number) => boolean;
  isAutoDownloadSuppressed: (chapterId: number) => boolean;
  shouldSkipSameChapterOpen: (
    targetChapter: ReaderNavigationChapter,
    currentChapterId: number,
  ) => boolean;
  beginRequest: () => number;
  cancelPending: (
    fallbackChapterId: number,
    contentReady: boolean,
    onAutoDownloadingCleared: () => void,
  ) => void;
  startDownload: (
    targetChapter: ReaderNavigationChapter,
    requestId: number,
    handlers: ReaderChapterDownloadHandlers,
  ) => void;
}

export function createReaderChapterOpenController(): ReaderChapterOpenController {
  let openRequestId = 0;
  let autoDownloadingChapterId: number | null = null;
  let activeTask: { chapterId: number; handle: TaskHandle<void> } | null = null;
  let suppressedAutoDownloadChapterId: number | null = null;

  return {
    isAutoDownloading(chapterId) {
      return autoDownloadingChapterId === chapterId;
    },
    isAutoDownloadSuppressed(chapterId) {
      return suppressedAutoDownloadChapterId === chapterId;
    },
    shouldSkipSameChapterOpen(targetChapter, currentChapterId) {
      return (
        targetChapter.id === currentChapterId &&
        (hasStoredChapterContent(targetChapter) ||
          autoDownloadingChapterId === targetChapter.id)
      );
    },
    beginRequest() {
      openRequestId += 1;
      suppressedAutoDownloadChapterId = null;
      return openRequestId;
    },
    cancelPending(fallbackChapterId, contentReady, onAutoDownloadingCleared) {
      if (contentReady) return;
      const pendingChapterId =
        activeTask?.chapterId ?? autoDownloadingChapterId ?? fallbackChapterId;
      openRequestId += 1;
      suppressedAutoDownloadChapterId =
        pendingChapterId > 0 ? pendingChapterId : null;
      if (activeTask) {
        cancelReaderChapterDownloadTask(activeTask.handle.id);
        activeTask = null;
      }
      autoDownloadingChapterId = null;
      onAutoDownloadingCleared();
    },
    startDownload(targetChapter, requestId, handlers) {
      autoDownloadingChapterId = targetChapter.id;
      void (async () => {
        try {
          const novel = await handlers.loadNovel(targetChapter.novelId);
          if (openRequestId !== requestId) return;
          if (!novel) {
            handlers.onNovelMissing(targetChapter.id);
            return;
          }

          const handle = enqueueChapterDownload({
            id: targetChapter.id,
            pluginId: novel.pluginId,
            chapterPath: targetChapter.path,
            chapterName: targetChapter.name,
            chapterNumber: targetChapter.chapterNumber ?? undefined,
            contentType: targetChapter.contentType,
            novelId: novel.id,
            novelName: novel.name,
            novelPath: novel.path,
            priority: "interactive",
            ...(handlers.sourceFallback ? { sourceFallback: true as const } : {}),
            title: handlers.title,
          });
          activeTask = {
            chapterId: targetChapter.id,
            handle,
          };
          await handle.promise;
          if (openRequestId !== requestId) return;
          await handlers.onDownloaded(targetChapter);
        } catch (error) {
          if (openRequestId === requestId) {
            handlers.onFailed(
              targetChapter.id,
              error instanceof Error ? error.message : String(error),
            );
          }
        } finally {
          if (
            activeTask?.chapterId === targetChapter.id &&
            openRequestId === requestId
          ) {
            activeTask = null;
          }
          if (
            autoDownloadingChapterId === targetChapter.id &&
            openRequestId === requestId
          ) {
            autoDownloadingChapterId = null;
          }
          if (openRequestId === requestId) {
            handlers.onFinished(targetChapter.id);
          }
        }
      })();
    },
  };
}
