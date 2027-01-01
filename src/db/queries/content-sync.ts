import { invokeDbMutation, invokeDbQuery, type DbReadMode } from "../ipc";
import type { ChapterContentType } from "../../lib/chapter-content";
import { isChapterPayloadInventory, type ChapterPayloadInventory } from "../../lib/chapter-content/inventory";
import {
  PENDING_NOVEL_MIGRATION_STATUSES,
  type CompletedNovelMigrationReconciliation,
  type ExplicitSourceContentDiscard,
  type MigrationWorkIdentity,
  type NovelMigrationTargetMetadata,
  type PendingNovelMigration,
  type WorkMigrationSnapshot,
} from "../../lib/content-sync/novel-migration-types";
import { normalizeContentServerUrl } from "../../lib/content-sync/client";
import type { PackageManifest, UploadConflictPolicy } from "../../lib/content-sync/native";
import type { ServerChapterSummary } from "../../lib/content-sync/chapters";
import type { ServerChapterRenumberJob } from "../../lib/source-chapter-renumber";

export interface ContentCatalogCache {
  cursor: number;
  tombstones: Record<string, boolean>;
  uploaded: Record<string, string>;
  downloads: Record<string, boolean>;
  excluded: string[];
  pendingUploads: string[];
  localCursor?: number;
  uploadConflictPolicy?: UploadConflictPolicy;
  includesIncompleteChapters?: boolean;
  localDiscoveryVersion?: number;
}

export interface WorkSyncCache {
  cursor: number;
  fingerprints: Record<string, string>;
  fileVersions: Record<string, string>;
  deleted: Record<string, boolean>;
}

export interface WorkOverrideSyncCache {
  cursor: number;
  synced: Record<string, string>;
}

export interface ServerNovelSourceCache {
  serverUrl: string;
  workId: string;
}

export interface IncomingCoverRepairCache {
  checked: string[];
}

export async function cacheServerChapters(
  novelId: number,
  chapters: readonly ServerChapterSummary[],
  signal?: AbortSignal,
): Promise<number> {
  signal?.throwIfAborted();
  if (chapters.length === 0) return 0;
  let rowsAffected = 0;
  for (let offset = 0; offset < chapters.length; offset += 100) {
    if (signal?.aborted) break;
    const batch = chapters.slice(offset, offset + 100);
    const batchRowsAffected = await invokeDbMutation<number>(
      "db_content_sync_cache_server_chapters",
      { novelId, chapters: batch },
    );
    rowsAffected += batchRowsAffected;
  }
  // Report navigation cancellation after committing already cached chapters.
  signal?.throwIfAborted();
  return rowsAffected;
}

export async function readContentCatalogCache(
  serverUrl: string,
  readMode: DbReadMode = "committed",
): Promise<ContentCatalogCache | null> {
  return invokeDbQuery<ContentCatalogCache | null>(
    "db_content_sync_read_catalog_cache",
    { serverUrl, readMode },
  );
}

export async function writeContentCatalogCache(
  serverUrl: string,
  cache: ContentCatalogCache,
): Promise<void> {
  await invokeDbMutation("db_content_sync_write_catalog_cache", {
    serverUrl,
    cache,
  });
}

export async function readWorkSyncCache(
  serverUrl: string,
  readMode: DbReadMode = "committed",
): Promise<WorkSyncCache | null> {
  return invokeDbQuery<WorkSyncCache | null>(
    "db_content_sync_read_work_cache",
    { serverUrl, readMode },
  );
}

export async function writeWorkSyncCache(
  serverUrl: string,
  cache: WorkSyncCache,
): Promise<void> {
  await invokeDbMutation("db_content_sync_write_work_cache", {
    serverUrl,
    cache,
  });
}

export async function readWorkOverrideSyncCache(
  serverUrl: string,
  readMode: DbReadMode = "committed",
): Promise<WorkOverrideSyncCache | null> {
  return invokeDbQuery<WorkOverrideSyncCache | null>(
    "db_content_sync_read_override_cache",
    { serverUrl, readMode },
  );
}

export async function writeWorkOverrideSyncCache(
  serverUrl: string,
  cache: WorkOverrideSyncCache,
): Promise<void> {
  await invokeDbMutation("db_content_sync_write_override_cache", {
    serverUrl,
    cache,
  });
}

export async function readWorkDeletionExclusionsCache(
  serverUrl: string,
  readMode: DbReadMode = "committed",
): Promise<Record<string, number | null> | null> {
  return invokeDbQuery<Record<string, number | null> | null>(
    "db_content_sync_read_work_deletion_exclusions",
    { serverUrl, readMode },
  );
}

export async function writeWorkDeletionExclusionsCache(
  serverUrl: string,
  exclusions: Readonly<Record<string, number | null>>,
): Promise<void> {
  await invokeDbMutation("db_content_sync_write_work_deletion_exclusions", {
    serverUrl,
    exclusions,
  });
}

export async function readChapterDeletionExclusionsCache(
  serverUrl: string,
  readMode: DbReadMode = "committed",
): Promise<string[] | null> {
  return invokeDbQuery<string[] | null>(
    "db_content_sync_read_chapter_deletion_exclusions",
    { serverUrl, readMode },
  );
}

export async function writeChapterDeletionExclusionsCache(
  serverUrl: string,
  exclusions: readonly string[],
): Promise<void> {
  await invokeDbMutation("db_content_sync_write_chapter_deletion_exclusions", {
    serverUrl,
    exclusions,
  });
}

export async function readServerNovelSourceCache(
  novelId: number,
  readMode: DbReadMode = "committed",
): Promise<ServerNovelSourceCache | null> {
  return invokeDbQuery<ServerNovelSourceCache | null>(
    "db_content_sync_read_novel_source",
    { novelId, readMode },
  );
}

export async function writeServerNovelSourceCache(
  novelId: number,
  source: ServerNovelSourceCache,
): Promise<void> {
  await invokeDbMutation("db_content_sync_write_novel_source", {
    novelId,
    source,
  });
}

export async function readCompletedMigrationReconciliationCache(
  serverUrl: string,
  operationId: string,
  readMode: DbReadMode = "committed",
): Promise<CompletedNovelMigrationReconciliation | null> {
  return invokeDbQuery<CompletedNovelMigrationReconciliation | null>(
    "db_content_sync_read_completed_migration_reconciliation",
    { serverUrl, operationId, readMode },
  );
}

export async function writeCompletedMigrationReconciliationCache(
  serverUrl: string,
  operationId: string,
  record: CompletedNovelMigrationReconciliation,
): Promise<void> {
  await invokeDbMutation(
    "db_content_sync_write_completed_migration_reconciliation",
    { serverUrl, operationId, record },
  );
}

export async function readIncomingCoverRepairCache(
  serverUrl: string,
  readMode: DbReadMode = "committed",
): Promise<IncomingCoverRepairCache | null> {
  return invokeDbQuery<IncomingCoverRepairCache | null>(
    "db_content_sync_read_incoming_cover_repair_cache",
    { serverUrl, readMode },
  );
}

export async function writeIncomingCoverRepairCache(
  serverUrl: string,
  cache: IncomingCoverRepairCache,
): Promise<void> {
  await invokeDbMutation("db_content_sync_write_incoming_cover_repair_cache", {
    serverUrl,
    cache,
  });
}

export async function listPendingServerChapterRenumberJobs(
  readMode: DbReadMode = "committed",
): Promise<
  ServerChapterRenumberJob[]
> {
  return invokeDbQuery<ServerChapterRenumberJob[]>(
    "db_content_sync_list_pending_renumber_reconciliations",
    { readMode },
  );
}

export async function saveServerChapterRenumberJob(
  job: ServerChapterRenumberJob,
): Promise<void> {
  await invokeDbMutation("db_content_sync_save_renumber_reconciliation", {
    job,
  });
}

export async function clearServerChapterDownloadProof(chapterId: number): Promise<void> {
  await invokeDbMutation("db_content_sync_clear_download_proof", { chapterId });
}

export async function rememberServerChapterDownload(
  row: ContentSyncChapter,
  serverUrl: string,
  fingerprint: string,
): Promise<void> {
  await invokeDbMutation("db_content_sync_remember_download_proof", {
    proof: {
      chapterId: row.chapterId,
      novelId: row.novelId,
      pluginId: row.pluginId,
      sourceNovelId: row.sourceNovelId,
      novelPath: row.novelPath,
      chapterPath: row.chapterPath,
      chapterNumber: row.chapterNumber,
      position: row.position,
      serverUrl,
      fingerprint,
    },
  });
}

export interface ContentSyncChapter {
  chapterId: number;
  novelId: number;
  pluginId: string;
  novelPath: string;
  sourceNovelId: string | null;
  chapterPath: string;
  novelName: string;
  author: string | null;
  summary: string | null;
  isLocal: boolean;
  chapterName: string;
  chapterNumber: string | null;
  position: number;
  page: string;
  contentType: PackageManifest["chapter"]["contentType"];
  isDownloaded: boolean;
  mediaRepairNeeded: boolean;
  isDownloadQueued: boolean;
  contentBytes: number;
  mediaBytes: number;
}

export interface ContentSyncChapterCursor {
  novelId: number;
  position: number;
  chapterId: number;
}

export interface ContentSyncChaptersPage {
  rows: ContentSyncChapter[];
  nextCursor: ContentSyncChapterCursor | null;
  hasMore: boolean;
  totalCount: number | null;
}

export const CONTENT_SYNC_CHAPTER_PAGE_SIZE = 250;

export async function listContentSyncChapters(
  identities?: string[],
  downloadedOnly = false,
): Promise<ContentSyncChapter[]> {
  return selectContentSyncChapters(identities, downloadedOnly, false);
}

export async function listContentSyncChaptersPage(options: {
  downloadedOnly?: boolean;
  excludeLocal?: boolean;
  workIdentities?: string[];
  after?: ContentSyncChapterCursor | null;
  limit?: number;
} = {}): Promise<ContentSyncChaptersPage> {
  if (options.workIdentities?.length === 0) {
    return {
      rows: [],
      nextCursor: null,
      hasMore: false,
      totalCount: options.after ? null : 0,
    };
  }
  return invokeDbQuery<ContentSyncChaptersPage>(
    "db_content_sync_list_chapters_page",
    {
      downloadedOnly: options.downloadedOnly ?? false,
      excludeLocal: options.excludeLocal ?? false,
      workIdentities: options.workIdentities ?? null,
      after: options.after ?? null,
      limit: options.limit ?? CONTENT_SYNC_CHAPTER_PAGE_SIZE,
      readMode: "committed",
    },
  );
}

export async function listContentSyncWorkChapters(
  workIdentities: string[],
): Promise<ContentSyncChapter[]> {
  if (workIdentities.length === 0) return [];
  const rows: ContentSyncChapter[] = [];
  for (let offset = 0; offset < workIdentities.length; offset += 100) {
    const chunk = workIdentities.slice(offset, offset + 100);
    let after: ContentSyncChapterCursor | null = null;
    for (;;) {
      const page = await listContentSyncChaptersPage({
        workIdentities: chunk,
        downloadedOnly: true,
        after,
        limit: CONTENT_SYNC_CHAPTER_PAGE_SIZE,
      });
      rows.push(...page.rows);
      if (!page.hasMore || !page.nextCursor) break;
      after = page.nextCursor;
    }
  }
  return rows;
}

/**
 * Returns durable local chapter payloads which this server has never recorded as
 * downloaded. The cache JSON is expanded once inside SQLite so large libraries
 * do not cross the native bridge merely to discard already-known chapters.
 */
export async function listUntrackedContentSyncChapters(
  serverUrl: string,
): Promise<ContentSyncChapter[]> {
  return invokeDbQuery<ContentSyncChapter[]>(
    "db_content_sync_list_untracked_chapters",
    { serverUrl },
  );
}

export async function listUntrackedContentSyncChaptersPage(
  serverUrl: string,
  options: {
    after?: ContentSyncChapterCursor | null;
    limit?: number;
  } = {},
): Promise<ContentSyncChaptersPage> {
  return invokeDbQuery<ContentSyncChaptersPage>(
    "db_content_sync_list_untracked_chapters_page",
    {
      serverUrl,
      after: options.after ?? null,
      limit: options.limit ?? CONTENT_SYNC_CHAPTER_PAGE_SIZE,
      readMode: "committed",
    },
  );
}

async function selectContentSyncChapters(
  identities: string[] | undefined,
  downloadedOnly: boolean,
  matchWorks: boolean,
): Promise<ContentSyncChapter[]> {
  if (identities?.length === 0) return [];
  if (identities && identities.length > 100) {
    const rows: ContentSyncChapter[] = [];
    for (let offset = 0; offset < identities.length; offset += 100) {
      rows.push(
        ...(await selectContentSyncChapters(
          identities.slice(offset, offset + 100),
          downloadedOnly,
          matchWorks,
        )),
      );
    }
    return rows;
  }
  return invokeDbQuery<ContentSyncChapter[]>("db_content_sync_list_chapters", {
    identities: identities ?? null,
    downloadedOnly,
    matchWorks,
    readMode: "committed",
  });
}

export async function canUploadContentChapter(chapterId: number): Promise<boolean> {
  return invokeDbQuery<boolean>("db_content_sync_can_upload_chapter", {
    chapterId,
    readMode: "committed",
  });
}

export async function importContentMetadata(
  manifest: PackageManifest,
  serverUrl?: string,
): Promise<{ novelId: number; chapterId: number }> {
  return invokeDbMutation<{ novelId: number; chapterId: number }>(
    "db_content_sync_import_metadata",
    { manifest, serverUrl: serverUrl ?? null },
  );
}

export async function markContentInstalled(
  chapterId: number,
  contentType: ChapterContentType,
  contentBytes: number,
  mediaBytes: number,
  mediaComplete: boolean,
): Promise<void> {
  await invokeDbMutation("db_content_sync_mark_installed", {
    chapterId,
    contentType,
    contentBytes,
    mediaBytes,
    mediaComplete,
  });
}

export function contentIdentity(
  pluginId: string,
  novelPath: string,
  chapterPath = "",
): string {
  return JSON.stringify([pluginId, novelPath, chapterPath]);
}

export interface ContentJournalEntry {
  sequence: number;
  key: string;
}

export async function contentJournalHead(readMode: DbReadMode = "committed"): Promise<number> {
  return invokeDbQuery<number>("db_content_sync_journal_head", {
    readMode,
  });
}

export async function readContentJournal(
  after: number,
  through: number,
  readMode: DbReadMode = "committed",
): Promise<ContentJournalEntry[]> {
  return invokeDbQuery<ContentJournalEntry[]>("db_content_sync_read_journal", {
    after,
    through,
    readMode,
  });
}

/** Journals a source fetch under `source-download:<identity>` so content sync can tell it from a copy of a deleted server chapter. Returns affected journal row count. */
export async function recordContentSourceDownload(chapterId: number): Promise<number> {
  return invokeDbMutation<number>("db_content_sync_record_source_download", { chapterId });
}

function validMigrationIdentity(
  value: unknown,
): value is MigrationWorkIdentity {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return [candidate.pluginId, candidate.novelId, candidate.novelPath].every(
    (part) => typeof part === "string" && part.trim().length > 0,
  );
}

function validateNovelMigration(value: unknown): PendingNovelMigration {
  if (!value || typeof value !== "object") {
    throw new Error(
      "Stored novel migration is invalid. The source work remains protected.",
    );
  }
  const job = value as PendingNovelMigration;
  if (
    job.version !== 1 ||
    typeof job.operationId !== "string" ||
    !job.operationId ||
    typeof job.serverUrl !== "string" ||
    !validMigrationIdentity(job.source) ||
    !validMigrationIdentity(job.target) ||
    !Array.isArray(job.chapters) ||
    job.chapters.some(
      (chapter) =>
        !chapter ||
        typeof chapter !== "object" ||
        (chapter.discardSourceContent !== undefined &&
          (chapter.discardSourceContent !== true ||
            chapter.decision !== null ||
            !chapter.targetChapterPath ||
            chapter.expectedTargetInventory !== undefined)) ||
        (chapter.explicitSourceDiscard !== undefined &&
          (chapter.explicitSourceDiscard.approvedByUser !== true ||
            !isChapterPayloadInventory(
              chapter.explicitSourceDiscard.expectedSourceInventory,
            ) ||
            !chapter.explicitSourceDiscard.expectedSourceInventory.body)) ||
        (chapter.requiresTargetUpload !== undefined &&
          (chapter.requiresTargetUpload !== true ||
            chapter.decision !== "copy-source" ||
            !chapter.targetChapterPath)),
    ) ||
    !(PENDING_NOVEL_MIGRATION_STATUSES as readonly string[]).includes(job.status) ||
    (job.targetCoverDeletionRevision !== undefined &&
      (typeof job.targetCoverDeletionRevision !== "string" ||
        !job.targetCoverDeletionRevision))
  ) {
    throw new Error(
      "Stored novel migration is invalid. The source work remains protected.",
    );
  }
  return job;
}

export interface RecordPendingNovelMergeInput {
  serverUrl: string;
  sourceNovelId: number;
  targetNovelId: number;
  chapterIdMap: Readonly<Record<number, number>>;
  skipSourceContentChapterIds?: readonly number[];
  explicitServerDiscardBySourceId?: Readonly<
    Record<number, ExplicitSourceContentDiscard>
  >;
  sourceSnapshot?: WorkMigrationSnapshot;
  targetMetadata?: NovelMigrationTargetMetadata;
  preparedDownloads: readonly {
    sourceChapterId: number;
    transferredFromSource: boolean;
    targetInventory?: ChapterPayloadInventory;
    targetInventoryBodyOnly?: boolean;
  }[];
}

export async function recordPendingNovelMerge(
  input: RecordPendingNovelMergeInput,
): Promise<string> {
  return invokeDbMutation<string>(
    "db_content_sync_record_pending_novel_merge",
    { input },
  );
}

export async function listNovelMigrations(
  serverUrl: string,
  includeCompleted = false,
  readMode: DbReadMode = "committed",
): Promise<PendingNovelMigration[]> {
  if (!serverUrl.trim()) return [];
  const normalizedServerUrl = normalizeContentServerUrl(serverUrl);
  const rows = await invokeDbQuery<PendingNovelMigration[]>(
    "db_content_sync_list_novel_migrations",
    {
      serverUrl: normalizedServerUrl,
      includeCompleted,
      readMode,
    },
  );
  return rows
    .map((row) => validateNovelMigration(row))
    .filter(
      (job) =>
        normalizeContentServerUrl(job.serverUrl) === normalizedServerUrl &&
        (includeCompleted || job.status !== "completed"),
    );
}

export async function saveNovelMigration(
  job: PendingNovelMigration,
): Promise<void> {
  await invokeDbMutation("db_content_sync_save_novel_migration", {
    job: {
      ...job,
      serverUrl: normalizeContentServerUrl(job.serverUrl),
    },
  });
}

export async function isNovelMigrationSourceHeld(
  serverUrl: string,
  identity: MigrationWorkIdentity,
  readMode: DbReadMode = "committed",
): Promise<boolean> {
  if (!serverUrl.trim()) return false;
  return invokeDbQuery<boolean>("db_content_sync_is_migration_source_held", {
    serverUrl,
    identity,
    readMode,
  });
}
