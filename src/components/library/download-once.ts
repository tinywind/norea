import type { QueryClient } from "@tanstack/react-query";
import {
  hasStoredChapterContent,
  listLibraryDownloadChaptersByNovels,
  listUnqueuedChapterDownloads,
  type ChapterListRow,
  type LibraryDownloadChapter,
} from "../../db/queries/chapter";
import { listNovelsByIds, type NovelDetailRecord } from "../../db/queries/novel";
import type { TranslationKey } from "../../i18n";
import { throwIfAborted } from "../../lib/abort";
import { isChapterDownloadQueued, type ChapterDownloadJob } from "../../lib/tasks/chapter-download";
import { submitChapterDownloadRequest } from "../../lib/tasks/chapter-download-requests";
import { MAX_ROUTE_QUERY_ROWS } from "../../lib/performance-budgets";
import { goalReadingChapterId, goalTargetChapters } from "../../lib/download-goals/goal-targets";
import { readServerNovelSource } from "../../lib/content-sync/novel-source";
import { useReaderStore } from "../../store/reader";

type Translate = (key: TranslationKey, values?: Record<string, string | number>) => string;

const DOWNLOAD_ONCE_LOOKUP_CONCURRENCY = 4;

export type DownloadOnceSelection =
  | { kind: "afterLastDownloaded"; count: number }
  | { kind: "fromStartMissing"; count: number }
  | { kind: "remaining" }
  | { kind: "all" };

function isDownloadableChapter(chapter: LibraryDownloadChapter): boolean {
  return !hasStoredChapterContent(chapter) && !chapter.isDownloadQueued && !isChapterDownloadQueued(chapter.id);
}

function lastDownloadedChapterIndex(chapters: readonly LibraryDownloadChapter[]): number {
  for (let index = chapters.length - 1; index >= 0; index -= 1) {
    if (hasStoredChapterContent(chapters[index]!)) return index;
  }
  return -1;
}

function normalizeDownloadCount(count: number): number {
  if (!Number.isFinite(count)) return 0;
  return Math.max(0, Math.floor(count));
}

function orderChaptersForDownload(
  chapters: readonly LibraryDownloadChapter[],
): readonly LibraryDownloadChapter[] {
  for (let index = 1; index < chapters.length; index += 1) {
    const previous = chapters[index - 1]!;
    const current = chapters[index]!;
    if (
      previous.position > current.position ||
      (previous.position === current.position && previous.id > current.id)
    ) {
      return [...chapters].sort(
        (left, right) => left.position - right.position || left.id - right.id,
      );
    }
  }
  return chapters;
}

/**
 * Selects the requested reading-order chapters for an immediate download,
 * excluding stored and already queued chapters.
 */
export function selectDownloadChaptersOnce(
  chapters: readonly LibraryDownloadChapter[],
  selection: DownloadOnceSelection,
  rememberedChapterId: number | undefined,
): LibraryDownloadChapter[] {
  const ordered = orderChaptersForDownload(chapters);
  if (selection.kind === "all") {
    return ordered.filter(isDownloadableChapter);
  }
  if (selection.kind === "fromStartMissing") {
    const count = normalizeDownloadCount(selection.count);
    return count === 0 ? [] : ordered.filter(isDownloadableChapter).slice(0, count);
  }
  if (selection.kind === "afterLastDownloaded") {
    const count = normalizeDownloadCount(selection.count);
    if (count === 0) return [];
    const lastIndex = lastDownloadedChapterIndex(ordered);
    return ordered.slice(lastIndex + 1).filter(isDownloadableChapter).slice(0, count);
  }
  const current = goalReadingChapterId(ordered, rememberedChapterId);
  return goalTargetChapters({ kind: "all_remaining" }, ordered, current).filter(isDownloadableChapter);
}

export interface DownloadOnceOutcome {
  queued: number;
  skippedLocal: number;
}

async function runBounded<T>(
  items: readonly T[],
  concurrency: number,
  signal: AbortSignal | undefined,
  task: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let nextIndex = 0;
  let firstError: unknown;
  let hasError = false;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  const worker = async () => {
    while (!hasError && nextIndex < items.length) {
      if (signal?.aborted) return;
      const item = items[nextIndex++]!;
      try {
        await task(item);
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
  throwIfAborted(signal, "Chapter download queueing cancelled.");
  if (hasError) throw firstError;
}

/**
 * Queues the chosen range of each source novel once, skipping stored and queued
 * chapters, one request per novel at user priority. Missing novels and local-only
 * novels without a remembered content server are left alone; local-only ones are counted as skipped.
 */
export async function queueChapterDownloadsOnce(
  novelIds: readonly number[],
  t: Translate,
  queryClient: QueryClient,
  selection: DownloadOnceSelection = { kind: "all" },
  signal?: AbortSignal,
): Promise<DownloadOnceOutcome> {
  throwIfAborted(signal, "Chapter download queueing cancelled.");
  const uniqueIds = [...new Set(novelIds)];
  if (uniqueIds.length === 0) return { queued: 0, skippedLocal: 0 };

  const novels = await listNovelsByIds(uniqueIds);
  throwIfAborted(signal, "Chapter download queueing cancelled.");
  const novelById = new Map(novels.map((novel) => [novel.id, novel]));
  const orderedNovels: NovelDetailRecord[] = [];
  for (const novelId of uniqueIds) {
    const novel = novelById.get(novelId);
    if (novel) orderedNovels.push(novel);
  }
  if (orderedNovels.length === 0) return { queued: 0, skippedLocal: 0 };

  const localNovels = orderedNovels.filter((novel) => novel.isLocal);
  const localHasServer = new Map<number, boolean>();
  await runBounded(localNovels, DOWNLOAD_ONCE_LOOKUP_CONCURRENCY, signal, async (novel) => {
    localHasServer.set(novel.id, Boolean(await readServerNovelSource(novel.id)));
  });

  let skippedLocal = 0;
  const eligibleNovels: NovelDetailRecord[] = [];
  for (const novel of orderedNovels) {
    if (novel.isLocal && !localHasServer.get(novel.id)) {
      skippedLocal += 1;
      continue;
    }
    eligibleNovels.push(novel);
  }
  if (eligibleNovels.length === 0) return { queued: 0, skippedLocal };

  // The paged source query excludes local rows, including works restored from a content server.
  const libraryChapterNovelIds = eligibleNovels
    .filter((novel) => selection.kind !== "all" || novel.isLocal)
    .map((novel) => novel.id);
  const pagedSourceNovels = eligibleNovels.filter(
    (novel) => selection.kind === "all" && !novel.isLocal,
  );

  const pagedChaptersByNovel = new Map<number, ChapterListRow[]>();
  const [libraryChaptersByNovel] = await Promise.all([
    libraryChapterNovelIds.length > 0
      ? listLibraryDownloadChaptersByNovels(libraryChapterNovelIds)
      : Promise.resolve(new Map<number, LibraryDownloadChapter[]>()),
    runBounded(pagedSourceNovels, DOWNLOAD_ONCE_LOOKUP_CONCURRENCY, signal, async (novel) => {
      pagedChaptersByNovel.set(novel.id, await listChaptersToDownloadOnce(novel.id, signal));
    }),
  ]);
  throwIfAborted(signal, "Chapter download queueing cancelled.");

  const lastReadByNovel = useReaderStore.getState().lastReadChapterByNovel;
  let queued = 0;
  for (const novel of eligibleNovels) {
    throwIfAborted(signal, "Chapter download queueing cancelled.");
    const chapters = selection.kind === "all" && !novel.isLocal
      ? (pagedChaptersByNovel.get(novel.id) ?? []).filter((chapter) => !isChapterDownloadQueued(chapter.id))
      : selectDownloadChaptersOnce(
          libraryChaptersByNovel.get(novel.id) ?? [],
          selection,
          lastReadByNovel[novel.id],
        );
    if (chapters.length === 0) continue;
    const jobs: ChapterDownloadJob[] = chapters.map((chapter) => ({
      id: chapter.id,
      pluginId: novel.pluginId,
      chapterPath: chapter.path,
      chapterName: chapter.name,
      chapterNumber: chapter.chapterNumber ?? undefined,
      contentType: chapter.contentType,
      novelId: novel.id,
      novelName: novel.name,
      novelPath: novel.path,
      priority: "user",
      title: t("tasks.task.downloadChapter", { name: chapter.name }),
    }));
    const title = t("tasks.task.downloadChapterBatch", { count: jobs.length });
    const request = submitChapterDownloadRequest({
      key: JSON.stringify(["download-once", novel.id, jobs.map((job) => job.id)]),
      title,
      novelIds: [novel.id],
      total: jobs.length,
      prepare: async () => ({ jobs, materializeAllTasks: true, title, total: jobs.length }),
    });
    void request.promise.finally(() => Promise.all([
      queryClient.invalidateQueries({ queryKey: ["novel", "library"] }),
      queryClient.invalidateQueries({ queryKey: ["novel", "detail", novel.id, "chapters"], exact: true }),
    ])).catch(() => undefined);
    await request.materialized;
    queued += jobs.length;
  }
  return { queued, skippedLocal };
}

export function downloadOnceNotice(t: Translate, { queued, skippedLocal }: DownloadOnceOutcome): { color: "ok" | "warn"; message: string } {
  if (queued === 0) {
    return {
      color: "warn",
      message: skippedLocal > 0
        ? t("library.downloadOnce.nothingSkippedLocal", { skipped: skippedLocal })
        : t("library.downloadOnce.nothing"),
    };
  }
  return {
    color: "ok",
    message: skippedLocal > 0
      ? t("library.downloadOnce.doneSkippedLocal", { count: queued, skipped: skippedLocal })
      : t("library.downloadOnce.done", { count: queued }),
  };
}

/** Every chapter of a source novel with no stored body and no persisted download, in reading order. */
async function listChaptersToDownloadOnce(
  novelId: number,
  signal?: AbortSignal,
): Promise<ChapterListRow[]> {
  const chapters: ChapterListRow[] = [];
  for (let afterChapterId = 0; ;) {
    throwIfAborted(signal, "Chapter download queueing cancelled.");
    const page = await listUnqueuedChapterDownloads(novelId, afterChapterId);
    chapters.push(...page);
    if (page.length < MAX_ROUTE_QUERY_ROWS) break;
    afterChapterId = page.at(-1)!.id;
  }
  return chapters.sort((left, right) => left.position - right.position || left.id - right.id);
}
