import { notifications } from "@mantine/notifications";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  restoreChapterReadStates,
  setChaptersReadState,
  setRelativeChaptersReadState,
  type ChapterListRow,
  type ChapterReadState,
} from "../../db/queries/chapter";
import { type NovelDetailRecord } from "../../db/queries/novel";
import { useTranslation } from "../../i18n";
import { prepareContentDeletion, runContentDeletion } from "../../lib/content-deletion";
import {
  chapterQueryKey,
  downloadCacheQueryKey,
  invalidateChapterReadStateQueries,
  novelLibraryQueryKey,
} from "../../lib/reader-query-invalidation";
import { showErrorToast } from "../../lib/runtime/error-toast";
import {
  enqueueChapterMediaRepair,
  resumeChapterDownloadQueueAfterFailure,
} from "../../lib/tasks/chapter-download";
import { submitChapterDownloadRequest } from "../../lib/tasks/chapter-download-requests";
import { confirmContentDeletion } from "../../store/content-deletion";
import { useContentSyncStore } from "../../store/content-sync";
import { markUpdatesIndexDirty } from "../../lib/updates/update-index-events";
import { showReadStateUndoToast } from "../read-state-undo-toast";
import { BRIEF_TOAST_AUTO_CLOSE_MS } from "../ui/AppToasts";
import { useStopDownloadGoalsOffer } from "../use-stop-download-goals-offer";
import { chaptersKey } from "./novel-detail-model";

type NovelDownloadSource = Pick<
  NovelDetailRecord,
  "id" | "name" | "path" | "pluginId" | "isLocal"
>;

export function useNovelChapterActions(
  id: number,
  novel: NovelDownloadSource | null | undefined,
  chapters: readonly Pick<ChapterListRow, "id" | "name">[],
) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const offerToStopDownloadGoals = useStopDownloadGoalsOffer();
  const invalidateDeletedChapters = () => {
    void queryClient.invalidateQueries({ queryKey: chaptersKey(id) });
    void queryClient.invalidateQueries({ queryKey: chapterQueryKey });
    void queryClient.invalidateQueries({ queryKey: downloadCacheQueryKey });
    void queryClient.invalidateQueries({ queryKey: novelLibraryQueryKey });
  };
  const showDeleteError = (error: Error) => {
    showErrorToast(
      t("tasks.task.deleteDownloadCache"),
      error,
      `downloads:novel:${id}`,
    );
  };
  /** Deletes one chapter's stored files; the caller confirms first. */
  const clearDownload = useMutation({
    mutationFn: async (chapterId: number) => {
      const chapter = chapters.find((row) => row.id === chapterId);
      const actions = await prepareContentDeletion({
        kind: "downloads", scope: "chapter",
        ids: [chapterId],
        serverUrl: useContentSyncStore.getState().serverUrl,
        title: t("tasks.task.deleteDownloadCacheChapter", {
          name: chapter?.name ?? String(chapterId),
        }),
      }, { local: false, server: false });
      const failure = (await runContentDeletion(actions))
        .find((result) => result.status === "failed");
      if (failure) throw new Error(failure.error);
      markUpdatesIndexDirty("library-membership");
      return chapter?.name ?? String(chapterId);
    },
    onSuccess: (name, chapterId) => {
      notifications.show({
        autoClose: BRIEF_TOAST_AUTO_CLOSE_MS,
        color: "ok",
        message: t("novel.downloadDeleted", { name }),
      });
      void offerToStopDownloadGoals([chapterId]);
    },
    onSettled: invalidateDeletedChapters,
    onError: showDeleteError,
  });

  const clearSelectedDownloads = useMutation({
    mutationFn: async (chapterIds: readonly number[]) => {
      const uniqueChapterIds = Array.from(new Set(chapterIds)).filter(
        (chapterId) => Number.isInteger(chapterId) && chapterId > 0,
      );
      return confirmContentDeletion({
        kind: "downloads", scope: "chapter",
        ids: uniqueChapterIds,
        title: t("tasks.task.deleteDownloadCache"),
      });
    },
    onSettled: invalidateDeletedChapters,
    onError: showDeleteError,
  });

  const refreshReadState = () => {
    markUpdatesIndexDirty("read-progress");
    void invalidateChapterReadStateQueries(queryClient, { novelId: id });
  };

  const setSelectedChapterReadState = useMutation({
    mutationFn: ({
      chapterIds,
      unread,
    }: {
      chapterIds: readonly number[];
      unread: boolean;
    }) => setChaptersReadState(chapterIds, unread),
    onSuccess: ({ previous }, { unread }) => {
      refreshReadState();
      offerReadStateUndo(previous, unread);
    },
  });

  const setRelativeChapterReadState = useMutation({
    mutationFn: ({
      anchorChapterId,
      direction,
      unread,
    }: {
      anchorChapterId: number;
      direction: "before" | "after";
      unread: boolean;
    }) => setRelativeChaptersReadState(anchorChapterId, direction, unread),
    onSuccess: ({ previous }, { unread }) => {
      refreshReadState();
      offerReadStateUndo(previous, unread);
    },
  });

  const repairMedia = useMutation({
    mutationFn: async (chapter: ChapterListRow) => {
      if (!novel || novel.isLocal) return;
      await enqueueChapterMediaRepair({
        id: chapter.id,
        novelId: novel.id,
        novelName: novel.name,
        pluginId: novel.pluginId,
        priority: "user",
        title: t("tasks.task.repairChapterMedia", { name: chapter.name }),
      }).promise;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: chaptersKey(id),
      });
      void queryClient.invalidateQueries({ queryKey: chapterQueryKey });
      void queryClient.invalidateQueries({ queryKey: downloadCacheQueryKey });
      void queryClient.invalidateQueries({ queryKey: novelLibraryQueryKey });
    },
  });

  const undoReadState = useMutation({
    mutationFn: (previous: readonly ChapterReadState[]) => restoreChapterReadStates(previous),
    onSuccess: refreshReadState,
    onError: (error) => {
      showErrorToast(t("novel.readState.undoFailed"), error);
    },
  });

  /** Shows how many chapters changed with an Undo that puts back each one's read flag and progress. */
  function offerReadStateUndo(previous: readonly ChapterReadState[], unread: boolean): void {
    if (previous.length === 0) return;
    showReadStateUndoToast({
      message: t(unread ? "novel.readState.markedUnread" : "novel.readState.markedRead", { count: previous.length }),
      onUndo: () => undoReadState.mutate(previous),
      undoLabel: t("common.undo"),
    });
  }

  function downloadChapter(chapter: ChapterListRow, retryAfterFailure = false, sourceFallback = false): void {
    queueChapterDownloads([chapter], retryAfterFailure, sourceFallback);
  }

  /** Downloads several chapters the user chose and confirms how many were queued. */
  function downloadChapters(chaptersToDownload: ChapterListRow[]): void {
    if (!queueChapterDownloads(chaptersToDownload)) return;
    notifications.show({
      autoClose: BRIEF_TOAST_AUTO_CLOSE_MS,
      color: "ok",
      message: t("novel.downloadsQueued", { count: chaptersToDownload.length }),
    });
  }

  /** Queues chapters the user chose, ahead of automatic goal work; false when there was nothing to queue. */
  function queueChapterDownloads(chaptersToDownload: ChapterListRow[], retryAfterFailure = false, sourceFallback = false): boolean {
    if (!novel || chaptersToDownload.length === 0) return false;
    const batchNovel = novel;
    const chapterDownloadJobs = chaptersToDownload.map((chapter) => ({
      id: chapter.id,
      pluginId: batchNovel.pluginId,
      chapterPath: chapter.path,
      chapterName: chapter.name,
      chapterNumber: chapter.chapterNumber ?? undefined,
      contentType: chapter.contentType,
      novelId: batchNovel.id,
      novelName: batchNovel.name,
      novelPath: batchNovel.path,
      priority: "user" as const,
      ...(sourceFallback ? { sourceFallback: true as const } : {}),
      title: t("tasks.task.downloadChapter", { name: chapter.name }),
    }));
    const title = t("tasks.task.downloadChapterBatch", { count: chaptersToDownload.length });
    const request = submitChapterDownloadRequest({
      key: JSON.stringify([batchNovel.pluginId, batchNovel.id, chapterDownloadJobs.map(job => job.id).sort((left, right) => left - right)]),
      title,
      novelIds: [batchNovel.id],
      total: chaptersToDownload.length,
      prepare: async () => ({ jobs: chapterDownloadJobs, materializeAllTasks: true, title, total: chaptersToDownload.length }),
    });
    // A chapter the server lacked never reached its source, so its retry acknowledges no source failure stop.
    if (retryAfterFailure && !sourceFallback) {
      // Publish the current chapter path before acknowledging its source's failure stop.
      void request.materialized.then(() => resumeChapterDownloadQueueAfterFailure(batchNovel.pluginId)).catch(() => undefined);
    }
    void request.promise.finally(() => queryClient.invalidateQueries({ queryKey: chaptersKey(id), exact: true })).catch(() => undefined);
    return true;
  }

  return {
    clearDownload,
    clearSelectedDownloads,
    setSelectedChapterReadState,
    setRelativeChapterReadState,
    repairMedia,
    downloadChapter,
    downloadChapters,
  };
}
