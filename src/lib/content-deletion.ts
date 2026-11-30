import { deleteUnshelvedNovelDownloads } from "./tasks/unshelved-novel-download-delete";
import { getChapterById, listChaptersByNovel, type ChapterListRow, type ChapterRow } from "../db/queries/chapter";
import { deleteLocalNovelRecords, findLocalDeletionNovel, listDeletionDownloadedChapterIds, listStoredDeletionNovelIds } from "../db/queries/content-deletion";
import { getNovelById, setNovelInLibrary, type NovelDetailRecord } from "../db/queries/novel";
import { withdrawDownloadGoalWork } from "./download-goals/goal-service";
import { useContentSyncStore } from "../store/content-sync";
import { useReaderStore } from "../store/reader";
import { forgetNovelStorageDirs } from "./chapter-storage-resolution";
import { novelStorageRelativeDir } from "./chapter-storage-path";
import { removeChapterStorageDirectory } from "./chapter-storage-transfer";
import type { ServerChapterSummary } from "./content-sync/chapters";
import { ContentServerError, contentServerRequest } from "./content-sync/client";
import { registerContentDevice } from "./content-sync/device";
import { setServerChapterDeletionExclusion } from "./content-sync/deletion-exclusions";
import { deleteSelectedServerChapters, deleteServerWork, loadServerWorkIdentity, type ExpectedWorkIdentity } from "./content-sync/management";
import type { CatalogEntry } from "./content-sync/native";
import type { ServerNovelSource } from "./content-sync/novel-source";
import { runWorkContentStorageOperation } from "./content-sync/storage-operation";
import { runContentSyncOperation } from "./content-sync/sync";
import { contentWorkId, recordDeletedWorkMetadata, type WorkCatalogEntry } from "./content-sync/works";
import { describeError } from "./errors";
import { clearNovelCoverDisplayCache } from "./novel-cover-storage";
import {
  cancelNovelChapterDownloadWork,
  deleteDownloadCache,
  type DownloadCacheDeleteScope,
} from "./tasks/download-cache-delete";

const DEVICE_CHAPTER_CHUNK_SIZE = 200;

export interface ServerWorkDeletionTarget {
  source: ServerNovelSource;
  name: string;
  identity?: ExpectedWorkIdentity;
}

export type ContentDeletionRequest = (
  | {
    kind: "library";
    ids: readonly number[];
    serverUrl: string;
    /** Downloaded chapters the optional device deletion would remove, when the caller knows. */
    downloadedCount?: number;
    /** False when the content server is known to hold none of these works. */
    serverWork?: boolean;
  }
  | { kind: "downloads"; scope: "chapter" | "novel" | "all"; ids?: readonly number[]; serverUrl: string }
  | { kind: "server-work"; source: ServerNovelSource }
  | { kind: "server-works"; works: readonly ServerWorkDeletionTarget[] }
  | { kind: "server-chapters"; source: ServerNovelSource; chapters: readonly ServerChapterSummary[] }
) & { title: string };
export interface ContentDeletionOptions { local: boolean; server: boolean }
export interface ContentDeletionAction {
  id: string;
  side: "library" | "device" | "server";
  name: string;
  requires?: string;
  waitForSync?: boolean;
  source?: ServerNovelSource;
  /** Chapters whose device downloads this action deletes, captured before it deletes them. */
  downloadedChapterIds?: readonly number[];
  run: () => Promise<WorkCatalogEntry | void>;
}
export type ContentDeletionFailureReason = "waiting-for-server-deletion";

export interface ContentDeletionResult {
  id: string;
  status: "succeeded" | "failed";
  reason?: ContentDeletionFailureReason;
  error?: string;
  deletedWork?: WorkCatalogEntry;
}

const DECIMAL_CHAPTER_NUMBER_PATTERN = /^\d+(?:\.\d+)?$/;

export function matchDeletionChapter<T extends Pick<ChapterListRow, "path" | "chapterNumber">>(rows: readonly T[], target: Pick<ServerChapterSummary, "chapterPath" | "chapterNumber">): T | null {
  const exact = rows.filter(row => row.path === target.chapterPath);
  const number = target.chapterNumber;
  const matches = exact.length ? exact : number != null && DECIMAL_CHAPTER_NUMBER_PATTERN.test(number)
    ? rows.filter(row => row.chapterNumber != null && DECIMAL_CHAPTER_NUMBER_PATTERN.test(row.chapterNumber) && Number(row.chapterNumber) === Number(number)) : [];
  if (matches.length > 1) throw new Error("Chapter identity is ambiguous; no chapter was deleted.");
  return matches[0] ?? null;
}

async function deleteLocalDownloads(scope: DownloadCacheDeleteScope, ids: readonly number[], title: string): Promise<void> {
  if (scope !== "all" && !ids.length) return;
  const result = await deleteDownloadCache({ scope, targetIds: ids, title });
  if (result.failed || result.cancelled) throw new Error(`Download deletion did not finish: ${result.deleted}/${result.total} deleted, ${result.failed} failed${result.cancelled ? ", cancelled" : ""}.`);
}

/** Chapters whose device downloads the succeeded actions deleted. */
export function deletedDownloadChapterIds(actions: readonly ContentDeletionAction[], results: readonly ContentDeletionResult[]): number[] {
  const succeeded = new Set(results.filter(result => result.status === "succeeded").map(result => result.id));
  const ids = new Set<number>();
  for (const action of actions) if (succeeded.has(action.id)) for (const id of action.downloadedChapterIds ?? []) ids.add(id);
  return [...ids];
}

/** Deletes the device downloads of these works, or of every work, after recording which chapters were stored. */
function deviceDownloadsAction(id: string, name: string, title: string, novelIds?: readonly number[]): ContentDeletionAction {
  // Targeted deletion drains its own local writes; remote sync must not block device removal.
  const action: ContentDeletionAction = { id, side: "device", name, run: async () => {
    // A retry keeps the chapters an earlier failed attempt already removed.
    const stored = await (novelIds ? listDeletionDownloadedChapterIds(novelIds) : listDeletionDownloadedChapterIds());
    action.downloadedChapterIds = [...new Set([...action.downloadedChapterIds ?? [], ...stored])];
    await deleteLocalDownloads(novelIds ? "novel" : "all", novelIds ?? [], title);
  } };
  return action;
}

async function deleteMatchingServerChapter(serverUrl: string, novel: NovelDetailRecord, chapter: ChapterListRow): Promise<void> {
  const token = await registerContentDevice(serverUrl, useContentSyncStore.getState().deviceName);
  const query = new URLSearchParams({ pluginId: novel.pluginId, novelPath: novel.path, chapterPath: chapter.path, includeUnavailable: "true" });
  if (chapter.chapterNumber != null) query.set("chapterNumber", chapter.chapterNumber);
  let entry: CatalogEntry;
  try { entry = await contentServerRequest<CatalogEntry>(serverUrl, `/catalog/chapter?${query}`, { token }); }
  catch (error) {
    if (!(error instanceof ContentServerError && error.status === 404)) throw error;
    if (novel.sourceNovelId !== null) await setServerChapterDeletionExclusion(serverUrl, {
      pluginId: novel.pluginId, novelId: novel.sourceNovelId, novelPath: novel.path, chapterPath: chapter.path,
    }, chapter.chapterNumber, true);
    return;
  }
  const identity = entry.manifest.identity;
  if (identity.pluginId !== novel.pluginId || identity.novelId !== novel.sourceNovelId || identity.novelPath !== novel.path
    || !matchDeletionChapter([{ path: identity.chapterPath, chapterNumber: entry.manifest.chapter.chapterNumber ?? null }], { chapterPath: chapter.path, chapterNumber: chapter.chapterNumber })) {
    throw new Error("Server chapter identity does not match the selected chapter.");
  }
  if (!entry.deleted) await deleteSelectedServerChapters({ serverUrl }, [entry.id]);
  await setServerChapterDeletionExclusion(serverUrl, identity, entry.manifest.chapter.chapterNumber, true);
}

function pushServerWorkDeletionActions(
  actions: ContentDeletionAction[],
  target: ServerWorkDeletionTarget,
  options: ContentDeletionOptions,
  idSuffix = "",
): void {
  let deleted: WorkCatalogEntry | undefined;
  let local: { novel: NovelDetailRecord; directory: string; chapterIds: number[] } | null | undefined;
  const serverActionId = `server-work${idSuffix}`;
  const localActionId = `local-work${idSuffix}`;
  actions.push({ id: serverActionId, side: "server", name: target.name, source: target.source, run: async () => {
    if (deleted) await recordDeletedWorkMetadata(target.source.serverUrl, deleted);
    else deleted = await (target.identity
      ? deleteServerWork(target.source, entry => { deleted = entry; }, target.identity)
      : deleteServerWork(target.source, entry => { deleted = entry; })) ?? undefined;
    return deleted;
  } });
  if (options.local) actions.push({ id: localActionId, side: "device", name: target.name, requires: serverActionId, run: async () => {
    if (local === undefined) {
      const identity = deleted?.metadata.identity
        ?? (target.identity && target.identity.novelId != null
          ? { pluginId: target.identity.pluginId, novelId: target.identity.novelId, novelPath: target.identity.novelPath }
          : undefined);
      const novel = identity ? await findLocalDeletionNovel(identity) : null;
      local = novel ? { novel, directory: novelStorageRelativeDir(novel), chapterIds: (await listChaptersByNovel(novel.id)).map(chapter => chapter.id) } : null;
    }
    if (!local) return;
    const { novel, directory, chapterIds } = local;
    await cancelNovelChapterDownloadWork([novel.id]);
    await runWorkContentStorageOperation(novel.pluginId, novel.path, async () => {
      await deleteLocalNovelRecords(novel, { recordUserStateRemoval: true });
      useReaderStore.getState().removeNovelReaderState(novel.id);
      forgetNovelStorageDirs(novel.id, chapterIds);
      clearNovelCoverDisplayCache(novel.id, { pluginId: novel.pluginId, path: novel.path });
      await removeChapterStorageDirectory(directory);
    });
  } });
}

export async function prepareContentDeletion(request: ContentDeletionRequest, options: ContentDeletionOptions): Promise<ContentDeletionAction[]> {
  const actions: ContentDeletionAction[] = [];
  if (request.kind === "server-work") {
    pushServerWorkDeletionActions(actions, { name: request.title, source: request.source }, options);
    return actions;
  }
  if (request.kind === "server-works") {
    const uniqueWorks = new Map(request.works.map(work => [work.source.workId, work]));
    for (const work of uniqueWorks.values()) {
      pushServerWorkDeletionActions(actions, work, options, `:${work.source.workId}`);
    }
    return actions;
  }
  if (request.kind === "server-chapters") {
    // Capture work identity before chapter deletion; a chapter ID is not a local database ID.
    let identity: WorkCatalogEntry["metadata"]["identity"] | undefined;
    const getIdentity = async () => {
      if (identity) return identity;
      const token = await registerContentDevice(request.source.serverUrl, useContentSyncStore.getState().deviceName);
      const loaded = await loadServerWorkIdentity(request.source, token);
      if (!loaded) throw new Error("Server work no longer exists.");
      identity = loaded;
      return identity;
    };
    for (const chapter of new Map(request.chapters.map(row => [row.id, row])).values()) {
      const id = `server:${chapter.id}`;
      actions.push({ id, side: "server", name: chapter.name, waitForSync: true, run: async () => {
        const identity = await getIdentity();
        await deleteSelectedServerChapters(request.source, [chapter.id]);
        await setServerChapterDeletionExclusion(request.source.serverUrl, { ...identity, chapterPath: chapter.chapterPath }, chapter.chapterNumber, true);
      } });
      if (options.local) actions.push({ id: `device:${chapter.id}`, side: "device", name: chapter.name, requires: id, run: async () => {
        const novel = await findLocalDeletionNovel(await getIdentity());
        if (!novel) return;
        const localChapter = matchDeletionChapter(await listChaptersByNovel(novel.id), chapter);
        if (localChapter) await deleteLocalDownloads("chapter", [localChapter.id], request.title);
      } });
    }
    return actions;
  }
  if (options.server && !request.serverUrl) throw new Error("No content server is configured.");
  const addServerChapter = (novel: NovelDetailRecord, chapter: ChapterListRow) => {
    actions.push({ id: `server:${chapter.id}`, side: "server", name: `${novel.name} · ${chapter.name}`, waitForSync: true, run: () => deleteMatchingServerChapter(request.serverUrl, novel, chapter) });
  };
  if (request.kind === "downloads" && request.scope === "chapter") {
    const chapters: ChapterRow[] = [];
    for (const id of new Set(request.ids)) {
      const chapter = await getChapterById(id);
      if (chapter) chapters.push(chapter);
    }
    chapters.sort((left, right) => left.novelId - right.novelId || left.position - right.position || left.id - right.id);
    // One native deletion per chunk instead of per chapter; a failed chunk is retried whole.
    for (let index = 0; index < chapters.length; index += DEVICE_CHAPTER_CHUNK_SIZE) {
      const chunk = chapters.slice(index, index + DEVICE_CHAPTER_CHUNK_SIZE);
      const ids = chunk.map(chapter => chapter.id);
      const name = chunk.length === 1 ? chunk[0]!.name : `${chunk[0]!.name} – ${chunk.at(-1)!.name}`;
      actions.push({ id: `device:chapters:${index / DEVICE_CHAPTER_CHUNK_SIZE}`, side: "device", name, downloadedChapterIds: ids, run: () => deleteLocalDownloads("chapter", ids, request.title) });
    }
    if (options.server) {
      const novels = new Map<number, NovelDetailRecord>();
      for (const chapter of chapters) {
        const novel = novels.get(chapter.novelId) ?? await getNovelById(chapter.novelId);
        if (!novel) throw new Error("Selected chapter's work no longer exists.");
        novels.set(novel.id, novel);
        addServerChapter(novel, chapter);
      }
    }
    return actions;
  }
  const allDownloads = request.kind === "downloads" && request.scope === "all";
  const ids = allDownloads && options.server ? await listStoredDeletionNovelIds() : request.ids;
  if (allDownloads) actions.push(deviceDownloadsAction("device:all", request.title, request.title));
  for (const id of new Set(ids)) {
    const novel = await getNovelById(id);
    if (!novel) continue;
    if (request.kind === "library") actions.push({ id: `library:${id}`, side: "library", name: novel.name, run: async () => { await setNovelInLibrary(id, false); await withdrawDownloadGoalWork([id]); } });
    if (request.kind === "library" && options.local) {
      actions.push({ id: `device:${id}`, side: "device", name: novel.name, run: () => deleteUnshelvedNovelDownloads(novel) });
    } else if (!allDownloads && request.kind === "downloads") {
      actions.push(deviceDownloadsAction(`device:${id}`, novel.name, request.title, [id]));
    }
    if (options.server && request.kind === "library") {
      let deleted: WorkCatalogEntry | undefined;
      const action: ContentDeletionAction = { id: `server:${id}`, side: "server", name: novel.name, run: async () => {
        if (deleted) {
          await recordDeletedWorkMetadata(request.serverUrl, deleted);
          return deleted;
        }
        const identity = { pluginId: novel.pluginId, novelId: novel.sourceNovelId, novelPath: novel.path };
        const source = { serverUrl: request.serverUrl, workId: await contentWorkId(identity) };
        action.source = source;
        deleted = await deleteServerWork(source, entry => { deleted = entry; }, identity) ?? undefined;
        return deleted;
      } };
      actions.push(action);
    } else if (options.server) {
      for (const chapter of await listChaptersByNovel(id)) if (chapter.isDownloaded || chapter.mediaRepairNeeded) addServerChapter(novel, chapter);
    }
  }
  return actions;
}

export async function runContentDeletion(actions: readonly ContentDeletionAction[], previous: readonly ContentDeletionResult[] = [], onResult?: (results: ContentDeletionResult[]) => void): Promise<ContentDeletionResult[]> {
  const results = new Map(previous.map(result => [result.id, result]));
  let reportedAt = 0;
  for (const action of actions) {
    if (results.get(action.id)?.status === "succeeded") continue;
    if (action.requires && results.get(action.requires)?.status !== "succeeded") {
      results.set(action.id, { id: action.id, status: "failed", reason: "waiting-for-server-deletion" });
    } else {
      const startedAt = Date.now();
      try {
        const deletedWork = await (action.waitForSync ? runContentSyncOperation(action.run) : action.run());
        results.set(action.id, { id: action.id, status: "succeeded", ...(deletedWork ? { deletedWork } : {}) });
      } catch (error) {
        console.warn("[content-deletion] action failed", { id: action.id, side: action.side, elapsedMs: Date.now() - startedAt, error });
        results.set(action.id, { id: action.id, status: "failed", error: describeError(error) });
      }
    }
    if (Date.now() - reportedAt >= 100) { onResult?.([...results.values()]); reportedAt = Date.now(); }
  }
  const completed = [...results.values()];
  onResult?.(completed);
  return completed;
}
