import {
  CONTENT_SYNC_CHAPTER_PAGE_SIZE, contentIdentity, importContentMetadata, listContentSyncChapters,
  listContentSyncChaptersPage, listContentSyncWorkChapters, listUntrackedContentSyncChaptersPage,
  markContentInstalled, readContentCatalogCache, writeContentCatalogCache,
  type ContentCatalogCache, type ContentSyncChapter, type ContentSyncChapterCursor,
  contentJournalHead, readContentJournal, canUploadContentChapter, clearServerChapterDownloadProof, rememberServerChapterDownload,
} from "../../db/queries/content-sync";
import { hasStoredChapterContent } from "../../db/queries/chapter";
import { useContentSyncStore } from "../../store/content-sync";
import { finalizePendingNovelMigrations } from "./novel-migration";
import { reconcileCompletedNovelMigrations } from "./completed-novel-migration";
import { syncIncomingNovelMigrations, PendingIncomingMigrationError, type IncomingMigrationSyncResult } from "./migration-feed";
import { reconcilePendingChapterNumbers } from "./chapter-number-reconciliation";
import { chapterStorageRelativeDir } from "../chapter-storage-path";
import { inspectChapterPayloadInventory } from "../chapter-content/storage-platform";
import { resolvedChapterStorageDir } from "../chapter-storage-resolution";
import { LOCAL_PLUGIN_ID } from "../plugins/types";
import {
  contentServerRequest, normalizeContentServerUrl, ContentServerError,
} from "./client";
import { withDownloadedContentChapter, fingerprintContentChapter, uploadContentChapter, withContentChapterStage, type CatalogEntry, type ContentIdentity, type UploadConflictPolicy } from "./native";
import { currentChapterDownloadRevision, withChapterDownloadWrite } from "../chapter-download-writes";
import { withChapterStorageOperation } from "../chapter-storage-error";
import { isAbortError, requestAbortedError } from "../abort";
import { isAppActive } from "../app-lifecycle";
import {
  beginContentSyncRun,
  clearBackgroundSyncFailure,
  markDeferredContentUploadDueToDownload,
  recordBackgroundSyncFailure,
  setContentSyncRuntimeProgress,
} from "../tasks/sync-runtime";
import { watchChapterDownloadActivity } from "../tasks/chapter-download-activity";
import { isOtherServerChapterUnderNumber, isSameServerChapter } from "./chapter-identity";
import { registerContentDevice } from "./device";
import { runWorkContentStorageOperation } from "./storage-operation";
import { contentWorkId, getWorkSyncCursor, syncWorkMetadata, WorkMetadataChangedOutsideCacheError } from "./works";
import {
  getWorkOverrideSyncCursor,
  serverSupportsOverrideChangeCursor,
  syncWorkOverrides,
} from "./work-overrides";
import { readServerChapterDeletionExclusions, serverChapterDeletionKey, serverWorkDeletionKey, setServerChapterDeletionExclusion, withServerWorkDeletionExclusions, waitForServerWorkDeletion } from "./deletion-exclusions";

const LOCAL_CONTENT_DISCOVERY_VERSION = 1;
/** Journal key prefix written by `recordContentSourceDownload`. */
const SOURCE_DOWNLOAD_JOURNAL_PREFIX = "source-download:";

type CatalogCache = ContentCatalogCache;
interface CatalogChangesPage { items: { identity: ContentIdentity; deleted: boolean; complete: boolean; sequence: number }[]; cursor: number; hasMore: boolean }
const UPLOAD_CONFLICT_POLICIES = new Set<UploadConflictPolicy>(["prefer-complete", "keep-server", "replace-server"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseBooleanRecord(value: unknown, field: string): Record<string, boolean> {
  if (!isPlainObject(value)) throw new Error(`Stored content catalog cache ${field} is invalid.`);
  const out: Record<string, boolean> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== "boolean") throw new Error(`Stored content catalog cache ${field} is invalid.`);
    out[key] = entry;
  }
  return out;
}

function parseStringRecord(value: unknown, field: string): Record<string, string> {
  if (!isPlainObject(value)) throw new Error(`Stored content catalog cache ${field} is invalid.`);
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== "string") throw new Error(`Stored content catalog cache ${field} is invalid.`);
    out[key] = entry;
  }
  return out;
}

function parseStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some(entry => typeof entry !== "string")) {
    throw new Error(`Stored content catalog cache ${field} is invalid.`);
  }
  return [...value];
}

export function parseContentCatalogCache(value: unknown): CatalogCache {
  if (!isPlainObject(value) || typeof value.cursor !== "number" || !Number.isInteger(value.cursor)) {
    throw new Error("Stored content catalog cache is invalid.");
  }
  const cache: CatalogCache = {
    cursor: value.cursor,
    tombstones: parseBooleanRecord(value.tombstones, "tombstones"),
    uploaded: parseStringRecord(value.uploaded, "uploaded"),
    downloads: value.downloads === undefined ? {} : parseBooleanRecord(value.downloads, "downloads"),
    excluded: value.excluded === undefined ? [] : parseStringArray(value.excluded, "excluded"),
    pendingUploads: parseStringArray(value.pendingUploads, "pendingUploads"),
  };
  if (value.localCursor !== undefined) {
    if (typeof value.localCursor !== "number" || !Number.isInteger(value.localCursor)) {
      throw new Error("Stored content catalog cache localCursor is invalid.");
    }
    cache.localCursor = value.localCursor;
  }
  if (value.uploadConflictPolicy !== undefined) {
    if (typeof value.uploadConflictPolicy !== "string" || !UPLOAD_CONFLICT_POLICIES.has(value.uploadConflictPolicy as UploadConflictPolicy)) {
      throw new Error("Stored content catalog cache uploadConflictPolicy is invalid.");
    }
    cache.uploadConflictPolicy = value.uploadConflictPolicy as UploadConflictPolicy;
  }
  if (value.includesIncompleteChapters !== undefined) {
    if (typeof value.includesIncompleteChapters !== "boolean") {
      throw new Error("Stored content catalog cache includesIncompleteChapters is invalid.");
    }
    cache.includesIncompleteChapters = value.includesIncompleteChapters;
  }
  if (value.localDiscoveryVersion !== undefined) {
    if (typeof value.localDiscoveryVersion !== "number" || !Number.isInteger(value.localDiscoveryVersion)) {
      throw new Error("Stored content catalog cache localDiscoveryVersion is invalid.");
    }
    cache.localDiscoveryVersion = value.localDiscoveryVersion;
  }
  return cache;
}

async function catalogCache(server: string): Promise<CatalogCache> {
  const saved = await readContentCatalogCache(server);
  return saved ? parseContentCatalogCache(saved) : { cursor: 0, tombstones: {}, uploaded: {}, downloads: {}, excluded: [], pendingUploads: [] };
}
function saveCatalog(server: string, cache: CatalogCache): Promise<void> { return writeContentCatalogCache(server, cache); }
const UPLOADED_FINGERPRINT_DIGEST = /^[0-9a-f]{64}$/;
async function digestHex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}
/**
 * The catalog is parsed and rewritten whole several times per synchronization pass. A stored
 * package fingerprint lists every chapter file and repeats the novel summary, so keep its digest.
 */
async function compactUploadedFingerprints(cache: CatalogCache): Promise<boolean> {
  const expanded = Object.entries(cache.uploaded).filter(([, fingerprint]) => !UPLOADED_FINGERPRINT_DIGEST.test(fingerprint));
  await Promise.all(expanded.map(async ([id, fingerprint]) => { cache.uploaded[id] = await digestHex(fingerprint); }));
  return expanded.length > 0;
}
function identity(row: ContentSyncChapter): string { return contentIdentity(row.pluginId, row.novelPath, row.chapterPath); }
function storageDir(row: ContentSyncChapter): string {
  return resolvedChapterStorageDir(row.chapterId) ?? chapterStorageRelativeDir(
    { id: row.novelId, pluginId: row.pluginId, path: row.novelPath, sourceNovelId: row.sourceNovelId, name: row.novelName },
    { id: row.chapterId, name: row.chapterName, chapterNumber: row.chapterNumber, position: row.position },
  );
}
async function contentFingerprint(row: ContentSyncChapter, stagePath: string): Promise<string> {
  return digestHex(JSON.stringify([await fingerprintContentChapter({ storageDir: storageDir(row), stagePath }),
    row.novelName, row.author, row.summary, row.chapterName, row.chapterNumber, row.position, row.page, row.contentType]));
}
interface UploadChapterLookup {
  entry: CatalogEntry;
  available: boolean;
}
async function findUploadedChapter(server: string, token: string, row: Pick<ContentSyncChapter, "pluginId" | "novelPath" | "chapterPath" | "chapterNumber" | "sourceNovelId">, signal?: AbortSignal): Promise<UploadChapterLookup | null> {
  const local = { pluginId: row.pluginId, novelPath: row.novelPath, chapterPath: row.chapterPath };
  const recovered = /^norea-folder:(\d+(?:\.\d+)?)$/.exec(row.chapterPath);
  const chapterNumber = row.chapterNumber ?? recovered?.[1];
  const query = new URLSearchParams({ ...local, ...(chapterNumber && /^\d+(?:\.\d+)?$/.test(chapterNumber) ? { chapterNumber } : {}) });
  let entry: CatalogEntry;
  let available = true;
  try {
    entry = await contentServerRequest<CatalogEntry>(server, `/catalog/chapter?${query}`, { token, ...(signal ? { signal } : {}) });
  } catch (error) {
    if (!(error instanceof ContentServerError) || error.status !== 404) throw error;
    query.set("includeUnavailable", "true");
    try {
      entry = await contentServerRequest<CatalogEntry>(server, `/catalog/chapter?${query}`, { token, ...(signal ? { signal } : {}) });
    } catch (lookupError) {
      if (lookupError instanceof ContentServerError && lookupError.status === 404) return null;
      throw lookupError;
    }
    available = false;
  }
  const remote = entry.manifest.identity;
  const remoteChapter = { chapterPath: remote.chapterPath, chapterNumber: entry.manifest.chapter?.chapterNumber };
  const localChapter = { chapterPath: row.chapterPath, chapterNumber };
  if (isOtherServerChapterUnderNumber(remoteChapter, localChapter)) return null;
  const sameChapter = isSameServerChapter(remoteChapter, localChapter);
  // Unavailable lookups exclude explicit deletions but may retain a missing-file catalog marker.
  if ((available && entry.deleted) || remote.pluginId !== row.pluginId || remote.novelPath !== row.novelPath || remote.novelId !== row.sourceNovelId ||
    !remote.chapterPath || !sameChapter) {
    throw new Error("Content server upload identity does not match the requested chapter.");
  }
  return { entry, available };
}
/**
 * An API deletion hides the chapter even from an exact lookup that includes unavailable copies;
 * a chapter whose server folder vanished outside the API is still listed there. Stored copies of
 * API deletions stay off the server, so every device keeps the deletion until a new source fetch.
 */
async function excludeServerDeletedChapters(server: string, token: string, rows: readonly ContentSyncChapter[], deletions: Set<string>, signal?: AbortSignal): Promise<void> {
  for (const row of rows) {
    if (row.sourceNovelId == null || !hasStoredChapterContent(row)) continue;
    const chapter = { pluginId: row.pluginId, novelId: row.sourceNovelId, novelPath: row.novelPath, chapterPath: row.chapterPath };
    const key = serverChapterDeletionKey(chapter, row.chapterNumber);
    if (deletions.has(key)) continue;
    const query = new URLSearchParams({ pluginId: row.pluginId, novelPath: row.novelPath, chapterPath: row.chapterPath, includeUnavailable: "true" });
    try {
      await contentServerRequest<CatalogEntry>(server, `/catalog/chapter?${query}`, { token, ...(signal ? { signal } : {}) });
      continue;
    } catch (error) {
      if (!(error instanceof ContentServerError && error.status === 404)) throw error;
    }
    await setServerChapterDeletionExclusion(server, chapter, row.chapterNumber, true);
    deletions.add(key);
  }
}
function isUnreadyPartialChapterSnapshotError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /^content sync: partial chapter media (?:has not been archived|archive is missing)$/.test(message);
}

function assertDevice(server: string, token: string | null): void {
  const current = useContentSyncStore.getState();
  if (current.serverUrl !== server || current.deviceKey !== token) throw new Error("Content server changed during synchronization.");
}
async function pullCatalog(server: string, token: string | null, cache: CatalogCache, signal?: AbortSignal): Promise<void> {
  let more = true;
  let pending = 0;
  let changed = false;
  try {
    while (more) {
      signal?.throwIfAborted();
      const page = await contentServerRequest<CatalogChangesPage>(server, `/catalog/changes?after=${cache.cursor}&limit=100`, {
        ...(token ? { token } : {}),
        ...(signal ? { signal } : {}),
      });
      signal?.throwIfAborted();
      assertDevice(server, token);
      if (page.hasMore && page.cursor <= cache.cursor) throw new Error("Content catalog cursor did not advance.");
      changed ||= page.items.length > 0 || cache.cursor !== page.cursor;
      for (const entry of page.items) {
        const id = contentIdentity(entry.identity.pluginId, entry.identity.novelPath, entry.identity.chapterPath);
        if (entry.deleted) cache.tombstones[id] = true;
        else delete cache.tombstones[id];
      }
      cache.cursor = page.cursor;
      pending += page.items.length;
      if (pending >= 5000) { await saveCatalog(server, cache); pending = 0; }
      more = page.hasMore;
    }
  } finally {
    if (changed) await saveCatalog(server, cache);
  }
}

interface UploadLocalContentRequest {
  server: string;
  token: string;
  cache: CatalogCache;
  rescan: boolean;
  deletedWorks: ReadonlySet<string>;
  conflictPolicy: UploadConflictPolicy;
  signal?: AbortSignal;
}

async function uploadLocalContent({
  server,
  token,
  cache,
  rescan,
  deletedWorks,
  conflictPolicy,
  signal,
}: UploadLocalContentRequest): Promise<void> {
  return withServerWorkDeletionExclusions(server, async deletedDirectories => {
    signal?.throwIfAborted();
    const isDeletedWork = (row: ContentSyncChapter) => row.sourceNovelId != null && deletedDirectories.has(serverWorkDeletionKey({ pluginId: row.pluginId, novelId: row.sourceNovelId }));
    const deletions = await readServerChapterDeletionExclusions(server);
    const head = await contentJournalHead();
    // Delta journaling can only see mutations that happened after the journal existed
    // and while its triggers were enabled. Older installs, recovered storage, and past
    // remote-origin repairs may therefore contain durable chapter files with no journal
    // row at all. Each discovery-version bump performs one full, byte-independent local
    // reconciliation, then returns to journal-only discovery on subsequent syncs.
    const needsLocalDiscovery = cache.localDiscoveryVersion !== LOCAL_CONTENT_DISCOVERY_VERSION;
    const canUseJournal = cache.includesIncompleteChapters && cache.localCursor !== undefined &&
      !rescan && cache.uploadConflictPolicy === conflictPolicy;
    const changes = canUseJournal ? await readContentJournal(cache.localCursor!, head) : null;
    const changedIds = changes?.filter((entry) => entry.key.startsWith("content:")).map((entry) => entry.key.slice(8));
    const requested = changedIds ? [...new Set([...changedIds, ...cache.pendingUploads])] : undefined;
    // A local discovery-version upgrade only needs chapters absent from this
    // server's durable download cache. Resolve that set in SQLite in bounded
    // keyset pages so large libraries never materialize all rows across IPC.
    const discoveryOnly = needsLocalDiscovery && canUseJournal;
    const streamingScan = requested === undefined || discoveryOnly;
    const isLocalIdentity = (id: string) => {
      try {
        const parsed = JSON.parse(id) as unknown;
        return Array.isArray(parsed) && parsed[0] === LOCAL_PLUGIN_ID;
      } catch {
        return false;
      }
    };
    const isLocalRow = (row: ContentSyncChapter) => row.pluginId === LOCAL_PLUGIN_ID || row.isLocal;

    const workIdCache = new Map<string, string>();
    const workIdFor = async (pluginId: string, novelPath: string): Promise<string> => {
      const workKey = JSON.stringify([pluginId, novelPath]);
      const cached = workIdCache.get(workKey);
      if (cached !== undefined) return cached;
      const computed = await contentWorkId({ pluginId, novelPath });
      workIdCache.set(workKey, computed);
      return computed;
    };
    const deletedLocalWorks = new Set<string>();
    const checkedLocalWorks = new Set<string>();
    const isDeletedLocalWork = async (row: ContentSyncChapter): Promise<boolean> => {
      if (!deletedWorks.size) return false;
      const workKey = JSON.stringify([row.pluginId, row.novelPath]);
      if (deletedLocalWorks.has(workKey)) return true;
      if (checkedLocalWorks.has(workKey)) return false;
      checkedLocalWorks.add(workKey);
      if (deletedWorks.has(await workIdFor(row.pluginId, row.novelPath))) {
        deletedLocalWorks.add(workKey);
        return true;
      }
      return false;
    };

    const deletedIds = Object.keys(cache.tombstones);
    // Deletion deltas omit chapter numbers, so recheck the work to resolve folder aliases.
    const recheckWorks = [...new Set(deletedIds.flatMap(id => {
      try {
        const parsed = JSON.parse(id) as unknown;
        return Array.isArray(parsed) && parsed.length >= 2 && typeof parsed[0] === "string" && typeof parsed[1] === "string"
          ? [JSON.stringify(parsed.slice(0, 2))]
          : [];
      } catch {
        return [];
      }
    }))];
    const recheckRows = (recheckWorks.length ? await listContentSyncWorkChapters(recheckWorks) : []).filter(row => !isLocalRow(row));
    const recheckByIdentity = new Map(recheckRows.map(row => [identity(row), row]));
    const sourceDownloads = new Set(changes?.filter(entry => entry.key.startsWith(SOURCE_DOWNLOAD_JOURNAL_PREFIX))
      .map(entry => entry.key.slice(SOURCE_DOWNLOAD_JOURNAL_PREFIX.length)));

    const missingDeletedIds = deletedIds.filter(id => !recheckByIdentity.has(id) && !isLocalIdentity(id));
    const missingDeletedRows = missingDeletedIds.length
      ? (await listContentSyncChapters(missingDeletedIds)).filter(row => !isLocalRow(row))
      : [];
    const deletedRowByIdentity = new Map<string, ContentSyncChapter>(recheckByIdentity);
    for (const row of missingDeletedRows) deletedRowByIdentity.set(identity(row), row);

    const deletedRowsToCheck: ContentSyncChapter[] = [];
    for (const id of deletedIds) {
      const row = deletedRowByIdentity.get(id);
      if (row && !sourceDownloads.has(id) && !isDeletedWork(row) && !(await isDeletedLocalWork(row))) {
        deletedRowsToCheck.push(row);
      }
    }
    // Settle deletion signals before consuming them; a failed lookup keeps them for the next pass.
    await excludeServerDeletedChapters(server, token, deletedRowsToCheck, deletions, signal);

    let catalogDirty = false;
    let processed = 0;
    let uploaded = 0;
    let total = 0;
    const failures: string[] = [];
    const reportProgress = () => {
      const next = { completed: processed, total, uploaded, failed: failures.length };
      useContentSyncStore.setState({ progress: next });
      setContentSyncRuntimeProgress(next);
    };

    const pending = new Set<string>();
    const processChapter = async (id: string, row: ContentSyncChapter | undefined): Promise<void> => {
      signal?.throwIfAborted();
      assertDevice(server, token);
      const workId = row ? await workIdFor(row.pluginId, row.novelPath) : null;
      if (workId) await waitForServerWorkDeletion(server, workId);
      if (row?.isDownloadQueued && !isDeletedWork(row)) {
        markDeferredContentUploadDueToDownload();
        if (!pending.has(id)) {
          pending.add(id);
          catalogDirty = true;
        }
        processed++;
        if (processed > total) total = processed;
        reportProgress();
        return;
      }
      if (!row || !hasStoredChapterContent(row) || isDeletedWork(row) || (await isDeletedLocalWork(row))
        || (row.sourceNovelId != null && deletions.has(serverChapterDeletionKey({ pluginId: row.pluginId, novelId: row.sourceNovelId, chapterPath: row.chapterPath }, row.chapterNumber)))) {
        if (cache.downloads[id] && (!row || !hasStoredChapterContent(row)) && !cache.excluded.includes(id)) {
          cache.excluded.push(id);
          catalogDirty = true;
        }
        if (id in cache.downloads) {
          delete cache.downloads[id];
          catalogDirty = true;
        }
        if (row && isDeletedWork(row) && id in cache.uploaded) {
          delete cache.uploaded[id];
          catalogDirty = true;
        }
        if (pending.delete(id)) catalogDirty = true;
        processed++;
        if (processed > total) total = processed;
        reportProgress();
        return;
      }
      const activity = watchChapterDownloadActivity(row.chapterId);
      const chapterSignal = signal ? AbortSignal.any([signal, activity.signal]) : activity.signal;
      let settled = false;
      try {
        chapterSignal.throwIfAborted();
        if (!await canUploadContentChapter(row.chapterId)) return;
        chapterSignal.throwIfAborted();
        const lookup = await findUploadedChapter(server, token, row, chapterSignal);
        const existing = lookup?.entry;
        chapterSignal.throwIfAborted();
        assertDevice(server, token);
        await waitForServerWorkDeletion(server, workId!);
        if (isDeletedWork(row)) {
          settled = true;
          return;
        }
        if (lookup?.available && existing && (conflictPolicy === "keep-server" || (conflictPolicy === "prefer-complete" && existing.complete))) {
          if (cache.downloads[id] !== true) {
            cache.downloads[id] = true;
            catalogDirty = true;
          }
          if (pending.delete(id)) catalogDirty = true;
          settled = true;
          return;
        }
        if (!lookup && !sourceDownloads.has(id)) {
          // A deletion made while this pass runs shows only in the change feed; leave the
          // chapter pending so the pass that consumes the deletion can exclude it.
          await pullCatalog(server, token, cache, chapterSignal);
          if (cache.tombstones[id]) return;
        }
        await withContentChapterStage({ storageDir: storageDir(row), identity: { pluginId: row.pluginId, novelPath: row.novelPath }, signal: chapterSignal }, async stagePath => {
          chapterSignal.throwIfAborted();
          const fingerprint = await contentFingerprint(row, stagePath);
          assertDevice(server, token);
          await waitForServerWorkDeletion(server, workId!);
          if (!await canUploadContentChapter(row.chapterId) || isDeletedWork(row)) return;
          chapterSignal.throwIfAborted();
          await uploadContentChapter({
            serverUrl: server, token, chapterId: row.chapterId, storageDir: storageDir(row), stagePath, signal: chapterSignal, conflictPolicy,
            manifest: { packageVersion: 1, identity: { pluginId: row.pluginId, novelId: row.sourceNovelId!, novelPath: row.novelPath,
                chapterPath: existing ? existing.manifest.identity.chapterPath : row.chapterPath },
              novel: { name: row.novelName, author: row.author, summary: row.summary, isLocal: row.isLocal },
              chapter: { name: row.chapterName, position: row.position, chapterNumber: row.chapterNumber, page: row.page, contentType: row.contentType } },
          });
          chapterSignal.throwIfAborted();
          assertDevice(server, token);
          await waitForServerWorkDeletion(server, workId!);
          if (isDeletedWork(row)) return;
          cache.uploaded[id] = fingerprint;
          uploaded++;
          cache.downloads[id] = true;
          pending.delete(id);
          catalogDirty = true;
          settled = true;
        });
      } catch (error) {
        if (signal?.aborted) {
          if (!pending.has(id)) {
            pending.add(id);
            catalogDirty = true;
          }
          throw error;
        }
        if (error instanceof ContentServerError && (error.status === 401 || error.status === 403)) {
          if (!pending.has(id)) {
            pending.add(id);
            catalogDirty = true;
          }
          throw error;
        }
        await waitForServerWorkDeletion(server, workId!);
        if (activity.signal.aborted || isDeletedWork(row)) {
          if (isDeletedWork(row)) settled = true;
          return;
        }
        assertDevice(server, token);
        if (isUnreadyPartialChapterSnapshotError(error)) {
          if (pending.delete(id)) catalogDirty = true;
          settled = true;
          return;
        }
        failures.push(`${row.novelName} / ${row.chapterName}: ${error instanceof Error ? error.message : String(error)}`);
        useContentSyncStore.setState({ error: failures.at(-1) });
      } finally {
        activity.dispose();
        if (isDeletedWork(row)) {
          if (pending.delete(id)) catalogDirty = true;
          if (id in cache.downloads) {
            delete cache.downloads[id];
            catalogDirty = true;
          }
          if (id in cache.uploaded) {
            delete cache.uploaded[id];
            catalogDirty = true;
          }
        } else if (!settled && !pending.has(id)) {
          pending.add(id);
          catalogDirty = true;
        }
        processed++;
        if (processed > total) total = processed;
        reportProgress();
        if (catalogDirty && processed % 25 === 0) {
          cache.pendingUploads = [...pending];
          await saveCatalog(server, cache);
          catalogDirty = false;
        }
      }
    };

    if (!streamingScan) {
      const targetedIds = [...new Set([...(requested ?? []), ...recheckRows.map(identity)])].filter(id => !isLocalIdentity(id));
      for (const id of targetedIds) pending.add(id);
      if (
        !pending.size &&
        cache.includesIncompleteChapters &&
        cache.localCursor === head &&
        cache.uploadConflictPolicy === conflictPolicy &&
        !deletedIds.length
      ) {
        return;
      }
      cache.pendingUploads = [...pending];
      cache.localCursor = head;
      cache.uploadConflictPolicy = conflictPolicy;
      cache.includesIncompleteChapters = true;
      cache.localDiscoveryVersion = LOCAL_CONTENT_DISCOVERY_VERSION;
      for (const id of deletedIds) delete cache.tombstones[id];
      await saveCatalog(server, cache);
      total = pending.size;
      reportProgress();
      try {
        for (let offset = 0; offset < targetedIds.length; offset += CONTENT_SYNC_CHAPTER_PAGE_SIZE) {
          signal?.throwIfAborted();
          const batchIds = targetedIds.slice(offset, offset + CONTENT_SYNC_CHAPTER_PAGE_SIZE);
          const lookupIds = batchIds.filter(id => !recheckByIdentity.has(id));
          const fetchedRows = lookupIds.length ? (await listContentSyncChapters(lookupIds, false)).filter(row => !isLocalRow(row)) : [];
          const rowsByIdentity = new Map<string, ContentSyncChapter>();
          for (const id of batchIds) {
            const rechecked = recheckByIdentity.get(id);
            if (rechecked) rowsByIdentity.set(id, rechecked);
          }
          for (const row of fetchedRows) rowsByIdentity.set(identity(row), row);
          for (const id of batchIds) {
            await processChapter(id, rowsByIdentity.get(id));
          }
        }
      } finally {
        if (catalogDirty) {
          cache.pendingUploads = [...pending];
          await saveCatalog(server, cache);
        }
      }
      if (failures.length) throw new Error(failures.join("\n"));
      return;
    }

    // Streaming scan mode (full initial sync, manual rescan, conflict-policy change,
    // incomplete-chapter upgrade, or local discovery-version upgrade): process bounded
    // keyset pages one at a time and only advance localCursor/discovery metadata once
    // every page completes.
    const targetedIds = [
      ...new Set([
        ...cache.pendingUploads,
        ...(discoveryOnly ? (requested ?? []) : []),
        ...recheckRows.map(identity),
      ]),
    ].filter(id => !isLocalIdentity(id));
    for (const id of targetedIds) pending.add(id);
    const handledTargetedIds = new Set<string>();
    const initialDeletedCleared = deletedIds.length > 0;
    if (initialDeletedCleared) {
      for (const id of deletedIds) delete cache.tombstones[id];
      cache.pendingUploads = [...pending];
      await saveCatalog(server, cache);
    }

    total = targetedIds.length;
    let firstScanPage = discoveryOnly
      ? await listUntrackedContentSyncChaptersPage(server, { after: null, limit: CONTENT_SYNC_CHAPTER_PAGE_SIZE })
      : await listContentSyncChaptersPage({ downloadedOnly: true, excludeLocal: true, after: null, limit: CONTENT_SYNC_CHAPTER_PAGE_SIZE });
    if (firstScanPage.totalCount !== null) {
      total = Math.max(total, firstScanPage.totalCount);
    }
    if (total > 0) {
      reportProgress();
    }

    let scanCompleted = false;
    try {
      for (let offset = 0; offset < targetedIds.length; offset += CONTENT_SYNC_CHAPTER_PAGE_SIZE) {
        signal?.throwIfAborted();
        const batchIds = targetedIds.slice(offset, offset + CONTENT_SYNC_CHAPTER_PAGE_SIZE);
        const lookupIds = batchIds.filter(id => !recheckByIdentity.has(id));
        const fetchedRows = lookupIds.length ? (await listContentSyncChapters(lookupIds)).filter(row => !isLocalRow(row)) : [];
        const rowsByIdentity = new Map<string, ContentSyncChapter>();
        for (const id of batchIds) {
          const rechecked = recheckByIdentity.get(id);
          if (rechecked) rowsByIdentity.set(id, rechecked);
        }
        for (const row of fetchedRows) rowsByIdentity.set(identity(row), row);
        for (const id of batchIds) {
          handledTargetedIds.add(id);
          await processChapter(id, rowsByIdentity.get(id));
        }
      }

      let page = firstScanPage;
      firstScanPage = { rows: [], nextCursor: null, hasMore: false, totalCount: null };
      let pageIndex = 0;
      for (;;) {
        signal?.throwIfAborted();
        if (pageIndex > 0) {
          // Yield to the event loop between pages so UI interactions stay responsive.
          await new Promise<void>(resolve => setTimeout(resolve, 0));
          signal?.throwIfAborted();
        }
        for (const row of page.rows) {
          if (isLocalRow(row)) continue;
          const id = identity(row);
          if (handledTargetedIds.has(id)) continue;
          await processChapter(id, row);
        }
        if (!page.hasMore || !page.nextCursor) break;
        const nextCursor: ContentSyncChapterCursor = page.nextCursor;
        pageIndex += 1;
        page = discoveryOnly
          ? await listUntrackedContentSyncChaptersPage(server, { after: nextCursor, limit: CONTENT_SYNC_CHAPTER_PAGE_SIZE })
          : await listContentSyncChaptersPage({ downloadedOnly: true, excludeLocal: true, after: nextCursor, limit: CONTENT_SYNC_CHAPTER_PAGE_SIZE });
      }
      scanCompleted = true;
    } finally {
      if (scanCompleted) {
        const metadataChanged =
          cache.localCursor !== head ||
          cache.uploadConflictPolicy !== conflictPolicy ||
          !cache.includesIncompleteChapters ||
          cache.localDiscoveryVersion !== LOCAL_CONTENT_DISCOVERY_VERSION;
        if (catalogDirty || metadataChanged || initialDeletedCleared) {
          cache.pendingUploads = [...pending];
          cache.localCursor = head;
          cache.uploadConflictPolicy = conflictPolicy;
          cache.includesIncompleteChapters = true;
          cache.localDiscoveryVersion = LOCAL_CONTENT_DISCOVERY_VERSION;
          await saveCatalog(server, cache);
        }
      } else if (catalogDirty) {
        cache.pendingUploads = [...pending];
        await saveCatalog(server, cache);
      }
    }
    if (failures.length) throw new Error(failures.join("\n"));
  });
}

const uploadSettledListeners = new Set<() => void>();

export function subscribeContentSyncUploadSettled(listener: () => void): () => void {
  uploadSettledListeners.add(listener);
  return () => {
    uploadSettledListeners.delete(listener);
  };
}

function emitContentSyncUploadSettled(): void {
  for (const listener of uploadSettledListeners) {
    listener();
  }
}

/**
 * Under `replace-server`, local modifications on this device are authoritative over the server's
 * current copy. Defer automatic cleanup until the local catalog cursor is established under
 * `replace-server`, the chapter is no longer queued in `pendingUploads`, and no newer
 * `content_sync_journal` entry exists for the chapter.
 */
export async function hasPendingReplaceServerUpload(
  serverUrl: string,
  chapter: { pluginId: string; novelPath: string; chapterPath: string },
): Promise<boolean> {
  if (useContentSyncStore.getState().uploadConflictPolicy !== "replace-server") {
    return false;
  }
  const normalizedServer = normalizeContentServerUrl(serverUrl);
  let cache: CatalogCache;
  try {
    const saved = await readContentCatalogCache(normalizedServer);
    if (!saved) return true;
    cache = parseContentCatalogCache(saved);
  } catch {
    return true;
  }
  if (
    cache.localCursor === undefined ||
    cache.uploadConflictPolicy !== "replace-server"
  ) {
    return true;
  }
  const id = contentIdentity(chapter.pluginId, chapter.novelPath, chapter.chapterPath);
  if (Array.isArray(cache.pendingUploads) && cache.pendingUploads.includes(id)) {
    return true;
  }
  const head = await contentJournalHead();
  if (head <= cache.localCursor) {
    return false;
  }
  const journalKey = `content:${id}`;
  const entries = await readContentJournal(cache.localCursor, head);
  return entries.some((entry) => entry.key === journalKey);
}

let running: Promise<void> | null = null;
let activeSyncController: AbortController | null = null;
let pendingSync: {
  uploadContent: boolean;
  rescan: boolean;
  retryBlockedMigrations: boolean;
  aborted: boolean;
  promise: Promise<void>;
} | null = null;

/** Aborts any in-flight or queued content server synchronization, preserving upload checkpoints. */
export function abortActiveContentSync(): void {
  if (pendingSync) pendingSync.aborted = true;
  activeSyncController?.abort(requestAbortedError());
}

export function runContentSyncOperation<T>(operation: () => Promise<T>): Promise<T> {
  const waiting = new AbortController();
  const timer = setTimeout(() => waiting.abort(new Error("Timed out waiting for content synchronization. Retry after synchronization finishes.")), 30_000);
  let rejectWait: () => void;
  const interrupted = new Promise<never>((_, reject) => {
    rejectWait = () => reject(waiting.signal.reason);
    waiting.signal.addEventListener("abort", rejectWait, { once: true });
  });
  const result = (running ?? Promise.resolve()).catch(() => undefined).then(() => {
    clearTimeout(timer);
    waiting.signal.removeEventListener("abort", rejectWait);
    waiting.signal.throwIfAborted();
    return operation();
  });
  const reserved = result.then(() => undefined, () => undefined).finally(() => {
    if (running === reserved) running = null;
  });
  running = reserved;
  return Promise.race([result, interrupted]);
}

async function initializeDevice(serverUrl: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const deviceKey = await registerContentDevice(serverUrl, useContentSyncStore.getState().deviceName, signal);
  signal?.throwIfAborted();
  if (useContentSyncStore.getState().serverUrl !== serverUrl) throw new Error("Content server changed during device registration.");
  useContentSyncStore.setState({ deviceKey });
  return deviceKey;
}

async function performSync(uploadContent = true, rescan = false, retryBlockedMigrations = true, externalSignal?: AbortSignal): Promise<void> {
  const { serverUrl, uploadConflictPolicy } = useContentSyncStore.getState();
  if (!serverUrl) return;
  const runController = new AbortController();
  activeSyncController = runController;
  const onExternalAbort = () => runController.abort(externalSignal?.reason ?? requestAbortedError());
  if (externalSignal) {
    if (externalSignal.aborted) onExternalAbort();
    else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const signal = runController.signal;
  const endSyncRun = beginContentSyncRun();
  useContentSyncStore.setState({ status: "syncing", error: null, blocked: false, progress: null });
  try {
    signal.throwIfAborted();
    normalizeContentServerUrl(serverUrl);
    const token = await initializeDevice(serverUrl, signal);
    const assertCurrent = () => {
      signal.throwIfAborted();
      assertDevice(serverUrl, token);
    };
    await reconcileCompletedNovelMigrations(serverUrl, token, assertCurrent, signal);
    let incoming = await syncIncomingNovelMigrations(serverUrl, token, assertCurrent, retryBlockedMigrations, signal);
    await reconcilePendingChapterNumbers(serverUrl, token, assertCurrent, uploadContent, signal);
    const cache = await catalogCache(serverUrl);
    assertCurrent();
    if (await compactUploadedFingerprints(cache)) await saveCatalog(serverUrl, cache);
    const { deletedWorks, changedOutsideCache } = await syncWorkMetadata(serverUrl, token, {
      upload: uploadContent,
      assertCurrent,
      rescan,
      signal,
    });
    await syncWorkOverrides(serverUrl, token, uploadContent, assertCurrent, signal);
    await pullCatalog(serverUrl, token, cache, signal);
    if (uploadContent) {
      try {
        await uploadLocalContent({
          server: serverUrl,
          token,
          cache,
          rescan,
          deletedWorks,
          conflictPolicy: uploadConflictPolicy,
          signal,
        });
        await pullCatalog(serverUrl, token, cache, signal);
        if (Object.keys(cache.tombstones).length) {
          // Handle deletions consumed after the first upload phase without another catalog loop.
          await uploadLocalContent({
            server: serverUrl,
            token,
            cache,
            rescan: false,
            deletedWorks,
            conflictPolicy: uploadConflictPolicy,
            signal,
          });
        }
      } finally {
        emitContentSyncUploadSettled();
      }
    }
    assertCurrent();
    if (changedOutsideCache.length) throw new WorkMetadataChangedOutsideCacheError(changedOutsideCache);
    if (uploadContent && await finalizePendingNovelMigrations(serverUrl, token, assertCurrent, retryBlockedMigrations, signal)) {
      incoming = await syncIncomingNovelMigrations(serverUrl, token, assertCurrent, retryBlockedMigrations, signal);
      await pullCatalog(serverUrl, token, cache, signal);
    }
    if (incoming.pending) throw new PendingIncomingMigrationError(incoming.pending, incoming.error, incoming.retryable);
    useContentSyncStore.setState({ status: "idle" });
    clearBackgroundSyncFailure("content", serverUrl);
  } catch (error) {
    const aborted = signal.aborted && isAbortError(error);
    if (aborted) {
      if (useContentSyncStore.getState().serverUrl === serverUrl) {
        useContentSyncStore.setState({ status: "idle" });
      }
    } else {
      const message = error instanceof Error ? error.message : String(error);
      const blocked = error instanceof ContentServerError && error.status === 403;
      if (useContentSyncStore.getState().serverUrl === serverUrl) {
        useContentSyncStore.setState({ status: "error", error: message, blocked });
        if (!isAppActive()) {
          recordBackgroundSyncFailure({ kind: "content", serverUrl, rawError: message, blocked });
        }
      }
    }
    throw error;
  } finally {
    externalSignal?.removeEventListener("abort", onExternalAbort);
    if (activeSyncController === runController) activeSyncController = null;
    endSyncRun();
  }
}

/** Receive server-approved work moves while ordinary manual content synchronization stays manual. */
export function syncReceivedWorkMigrations(signal = new AbortController().signal): Promise<IncomingMigrationSyncResult> {
  const { serverUrl } = useContentSyncStore.getState();
  if (!serverUrl) return Promise.resolve({ applied: 0, pending: 0 });
  return runContentSyncOperation(async () => {
    signal.throwIfAborted();
    if (useContentSyncStore.getState().serverUrl !== serverUrl) throw new Error("Content server changed before receiving work migrations.");
    const token = await initializeDevice(serverUrl, signal);
    await reconcileCompletedNovelMigrations(serverUrl, token, () => {
      signal.throwIfAborted(); assertDevice(serverUrl, token);
    }, signal);
    const result = await syncIncomingNovelMigrations(serverUrl, token, () => {
      signal.throwIfAborted(); assertDevice(serverUrl, token);
    }, false, signal);
    signal.throwIfAborted(); assertDevice(serverUrl, token);
    return result;
  });
}

export function syncContentServer(uploadContent = true, rescan = false, retryBlockedMigrations = true): Promise<void> {
  if (pendingSync && !pendingSync.aborted) {
    pendingSync.uploadContent ||= uploadContent;
    pendingSync.rescan ||= rescan;
    pendingSync.retryBlockedMigrations ||= retryBlockedMigrations;
    return pendingSync.promise;
  }
  const previous = running ?? Promise.resolve();
  const requested = {
    uploadContent,
    rescan,
    retryBlockedMigrations,
    aborted: false,
    promise: Promise.resolve(),
  };
  const promise = previous.catch(() => undefined).then(() => {
    if (pendingSync === requested) pendingSync = null;
    if (requested.aborted) throw requestAbortedError();
    return performSync(requested.uploadContent, requested.rescan, requested.retryBlockedMigrations);
  });
  requested.promise = promise;
  pendingSync = requested;
  const reserved = promise.then(() => undefined, () => undefined).finally(() => {
    if (running === reserved) running = null;
  });
  running = reserved;
  return promise;
}

export async function downloadServerChapter(entry: CatalogEntry): Promise<{ novelId: number; chapterId: number }> {
  return downloadServerChapterFromServer(entry, useContentSyncStore.getState().serverUrl);
}

export async function downloadServerChapterFromServer(entry: CatalogEntry, serverUrl: string, options?: { token: string; target: ContentIdentity; signal?: AbortSignal; expectedLocalFingerprint?: string }): Promise<{ novelId: number; chapterId: number }> {
  options?.signal?.throwIfAborted();
  const downloadRevision = currentChapterDownloadRevision();
  if (entry.deleted) throw new Error("Deleted server chapters cannot be downloaded.");
  const token = options?.token ?? await registerContentDevice(serverUrl, useContentSyncStore.getState().deviceName);
  const target = options?.target ?? entry.manifest.identity;
  const imported = options ? undefined : await importContentMetadata(entry.manifest, normalizeContentServerUrl(serverUrl));
  const findTarget = async () => {
    const rows = await withChapterStorageOperation("Read downloaded chapter metadata", () =>
      listContentSyncChapters([contentIdentity(target.pluginId, target.novelPath, target.chapterPath)]),
    );
    const row = rows.find((item) => !imported || item.chapterId === imported.chapterId);
    if (!row) throw new Error("Downloaded chapter metadata is missing.");
    if (entry.manifest.identity.novelId !== row.sourceNovelId) throw new Error("Server chapter novel ID does not match the local work.");
    return row;
  };
  const row = await findTarget();
  return withDownloadedContentChapter({ serverUrl, token, entry, storageDir: storageDir(row), chapterId: row.chapterId, ...(options?.signal ? { signal: options.signal } : {}) }, (result, install) => {
    options?.signal?.throwIfAborted();
    return withChapterDownloadWrite(row.chapterId, options?.signal, () =>
      runWorkContentStorageOperation(target.pluginId, target.novelPath, async () => {
        options?.signal?.throwIfAborted();
        const current = await findTarget();
        if (current.chapterId !== row.chapterId) throw new Error("Downloaded chapter identity changed during transfer.");
        if (options?.expectedLocalFingerprint !== undefined) {
          const snapshot = await withChapterStorageOperation("Inspect downloaded chapter payload", () => inspectChapterPayloadInventory({
            novel: { id: current.novelId, pluginId: current.pluginId, sourceNovelId: current.sourceNovelId, path: current.novelPath, name: current.novelName },
            chapter: { id: current.chapterId, chapterNumber: current.chapterNumber, position: current.position, name: current.chapterName, contentType: current.contentType },
          }));
          if (snapshot.fingerprint !== options.expectedLocalFingerprint) throw new Error("Device chapter changed during transfer. Compare again.");
        }
        options?.signal?.throwIfAborted();
        if (current.isLocal) {
          await withChapterStorageOperation("Clear server chapter download proof", () => clearServerChapterDownloadProof(current.chapterId));
        }
        options?.signal?.throwIfAborted();
        await install(storageDir(current));
        await withChapterStorageOperation("Mark downloaded chapter installed", () =>
          markContentInstalled(current.chapterId, entry.manifest.chapter.contentType, result.contentBytes, result.mediaBytes, result.mediaComplete),
        );
        if (current.isLocal) {
          const snapshot = await withChapterStorageOperation("Inspect installed chapter payload", () => inspectChapterPayloadInventory({
            novel: { id: current.novelId, pluginId: current.pluginId, sourceNovelId: current.sourceNovelId, path: current.novelPath, name: current.novelName },
            chapter: { id: current.chapterId, chapterNumber: current.chapterNumber, position: current.position, name: current.chapterName, contentType: current.contentType },
          }));
          await withChapterStorageOperation("Record server chapter download proof", () =>
            rememberServerChapterDownload(current, normalizeContentServerUrl(serverUrl), snapshot.fingerprint),
          );
        }
        return { novelId: current.novelId, chapterId: current.chapterId };
      }), { expectedRevision: downloadRevision, wrapStorageError: false });
  });
}

async function mutateServerChapter(serverUrl: string, entry: CatalogEntry, restore: boolean): Promise<void> {
  const token = await registerContentDevice(serverUrl, useContentSyncStore.getState().deviceName);
  await contentServerRequest(serverUrl, `/chapters/${encodeURIComponent(entry.id)}${restore ? "/restore" : ""}`, { token, method: restore ? "POST" : "DELETE" });
}
export function deleteServerChapter(entry: CatalogEntry): Promise<void> {
  const server = useContentSyncStore.getState().serverUrl;
  return runContentSyncOperation(async () => {
    await mutateServerChapter(server, entry, false);
    await setServerChapterDeletionExclusion(server, entry.manifest.identity, entry.manifest.chapter.chapterNumber, true);
  });
}
export function restoreServerChapter(entry: CatalogEntry): Promise<void> {
  const server = useContentSyncStore.getState().serverUrl;
  return runContentSyncOperation(async () => {
    await mutateServerChapter(server, entry, true);
    await setServerChapterDeletionExclusion(server, entry.manifest.identity, entry.manifest.chapter.chapterNumber, false);
  });
}

export async function getContentSyncCursors(): Promise<{
  catalogCursor: number;
  workCursor: number;
  overrideCursor?: number;
}> {
  const { serverUrl } = useContentSyncStore.getState();
  const [catalog, workCursor, supportsOverrideCursor] = await Promise.all([
    catalogCache(serverUrl),
    getWorkSyncCursor(serverUrl),
    serverSupportsOverrideChangeCursor(serverUrl).catch(() => false),
  ]);
  return {
    catalogCursor: catalog.cursor,
    workCursor,
    ...(supportsOverrideCursor
      ? { overrideCursor: await getWorkOverrideSyncCursor(serverUrl) }
      : {}),
  };
}
