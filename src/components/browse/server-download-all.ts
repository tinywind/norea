import { notifications } from "@mantine/notifications";
import type { QueryClient } from "@tanstack/react-query";
import { listNovelsBySources } from "../../db/queries/novel";
import type { TranslationKey } from "../../i18n";
import { isAbortError, throwIfAborted } from "../../lib/abort";
import { openServerNovel, type ServerWorkSummary } from "../../lib/content-sync/browse";
import { useContentSyncStore } from "../../store/content-sync";
import { showErrorToast } from "../../lib/runtime/error-toast";
import { downloadOnceNotice, queueChapterDownloadsOnce } from "../library/download-once";

type Translate = (key: TranslationKey, values?: Record<string, string | number>) => string;

export const SERVER_DOWNLOAD_OPEN_CONCURRENCY = 3;

const sourceKey = (pluginId: string, path: string) => JSON.stringify([pluginId, path]);

/**
 * Waits for `libraryAdd`, the add of the works not in the library yet, to
 * settle, then queues every chapter not downloaded yet of each work now in the
 * library, through the library's download-once path. Works the add failed or
 * did not reach are skipped and counted in the toast. A cancelled add queues
 * nothing.
 */
export async function downloadServerWorksOnce(
  works: readonly ServerWorkSummary[],
  libraryAdd: Promise<unknown> | null,
  t: Translate,
  queryClient: QueryClient,
  server = useContentSyncStore.getState().serverUrl,
  signal?: AbortSignal,
): Promise<void> {
  try {
    if (signal?.aborted) return;
    if (libraryAdd) {
      try {
        await libraryAdd;
      } catch (error) {
        if (isAbortError(error)) return;
      }
    }
    if (signal?.aborted) return;
    const uniqueWorks = [...new Map(works.map(work => [work.id, work])).values()];
    const existingNovels = await listNovelsBySources(
      uniqueWorks.map(work => ({
        pluginId: work.identity.pluginId,
        path: work.identity.novelPath,
      })),
    );
    if (signal?.aborted) return;
    const novelBySource = new Map(
      existingNovels.map(novel => [sourceKey(novel.pluginId, novel.path), novel]),
    );
    const inLibraryWorks: { work: ServerWorkSummary; novelId: number }[] = [];
    let notAdded = 0;
    for (const work of uniqueWorks) {
      const novel = novelBySource.get(sourceKey(work.identity.pluginId, work.identity.novelPath));
      if (novel?.inLibrary) inLibraryWorks.push({ work, novelId: novel.id });
      else notAdded += 1;
    }

    const novelIds = new Array<number>(inLibraryWorks.length);
    let nextIndex = 0;
    let firstError: unknown;
    let hasError = false;
    const workerCount = Math.min(SERVER_DOWNLOAD_OPEN_CONCURRENCY, inLibraryWorks.length);
    const worker = async () => {
      while (!hasError && nextIndex < inLibraryWorks.length) {
        if (signal?.aborted) return;
        const index = nextIndex++;
        const entry = inLibraryWorks[index]!;
        try {
          await openServerNovel(server, entry.work);
          novelIds[index] = entry.novelId;
        } catch (error) {
          if (!hasError) {
            hasError = true;
            firstError = error;
          }
          return;
        }
      }
    };
    await Promise.all(Array.from({ length: workerCount }, worker));
    if (signal?.aborted) return;
    if (hasError) throw firstError;
    throwIfAborted(signal, "Server download cancelled.");

    const outcome = signal
      ? await queueChapterDownloadsOnce(novelIds, t, queryClient, { kind: "all" }, signal)
      : await queueChapterDownloadsOnce(novelIds, t, queryClient, { kind: "all" });
    if (signal?.aborted) return;
    const notice = downloadOnceNotice(t, outcome);
    notifications.show(notAdded > 0
      ? { color: "warn", message: notice.message, title: t("serverLibraryAdd.downloadAllNotAdded", { count: notAdded }) }
      : notice);
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) return;
    showErrorToast(t("serverLibraryAdd.downloadAll"), error);
  }
}
