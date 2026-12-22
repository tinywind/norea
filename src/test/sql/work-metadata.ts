import type { TestSqliteDatabase as Database } from "./types";
import { deferUserStateForNovelInDb } from "./user-state-materialize";
import { remapUnattemptedChapterPathsInDb, type UserStateChapterPathBefore } from "./user-state-migration";
import { chapterCompositionCatalog } from "../../lib/chapter-composition";
import { getChapterComposition, materializeChapterComposition, setChapterComposition } from "./chapter-composition";
import { base64ToBytes, bytesToBase64 } from "../../lib/base64";
import { chapterStorageDirectoryName, chapterStorageRelativeDir } from "../../lib/chapter-storage-path";
import { isTauriRuntime } from "../../lib/tauri-runtime";
import { clearAuthoritativeStorageDirs, forgetAuthoritativeChapterStorageDir, forgetResolvedNovelStorageDir, rememberAuthoritativeChapterStorageDir, rememberResolvedNovelStorageDir, resolvedNovelStorageDir } from "../../lib/chapter-storage-resolution";
import { isStorageId } from "../../lib/storage-id";
import { availableNovelMetadataDirectory, discoverStoredNovelCover, listStoredNovelChapters, scanStoredNovelMetadata, parseNovelMetadata, readStoredNovelCover, readStoredNovelMetadata, registerNativeWorkChapterDirectories, workMetadataOperation, type NovelMetadataV1 } from "../../lib/work-metadata";
import { removeStoredNovelCover, withWorkMetadataRollback, workMetadataOperationWithRollback, writeStoredNovelCover, writeStoredNovelMetadata } from "../work-metadata-rollback";
import { isLocalCoverSource } from "../../lib/local-cover";
import { canAdoptChapterDownloadSnapshot, currentChapterDownloadRevision } from "../../lib/chapter-download-writes";
import type { StoredNovelChapter } from "../../lib/work-metadata";
import { LOCAL_PLUGIN_ID } from "../../lib/plugins/types";
import { throwIfAborted } from "../../lib/abort";
import {
  flushPendingWorkMetadata,
  forgetNovelMetadataFile,
  getKnownNovelMetadataFile,
  hasWorkMetadataConflict,
  knownNovelMetadataDirectory,
  readWorkMetadataSyncFile,
  readWorkMetadataSyncFiles,
  refreshStoredNovelChapterDownloads,
  reindexPreservedWorkMetadata,
  rememberKnownNovelMetadataFile,
  restoreKnownNovelMetadataFiles,
  restoreWorkMetadataDirectoriesFromRust,
  snapshotKnownNovelMetadataFiles,
  storedNovelMetadataFingerprint,
  type WorkMetadataRecoveryProgress,
  type WorkMetadataSyncFile,
} from "../../db/work-metadata";

export {
  flushPendingWorkMetadata,
  forgetNovelMetadataFile,
  hasWorkMetadataConflict,
  knownNovelMetadataDirectory,
  readWorkMetadataSyncFile,
  readWorkMetadataSyncFiles,
  refreshStoredNovelChapterDownloads,
  reindexPreservedWorkMetadata,
  rememberKnownNovelMetadataFile,
  restoreWorkMetadataDirectoriesFromRust,
  storedNovelMetadataFingerprint,
  type WorkMetadataRecoveryProgress,
  type WorkMetadataSyncFile,
};

const keyFor = (pluginId: string, path: string) => JSON.stringify([pluginId, path]);

export async function applyNovelMetadataToCache(db: Database, metadata: NovelMetadataV1, directory?: string, options?: { storedCover?: Uint8Array | null; addToLibrary?: boolean; preserveMissingMetadata?: boolean; preserveCachedNovel?: boolean }): Promise<number> {
  metadata = parseNovelMetadata(metadata);
  const [storedIdentity] = await db.select<{ sourceNovelId: string | null }[]>(
    "SELECT source_novel_id AS sourceNovelId FROM novel WHERE plugin_id=$1 AND path=$2", [metadata.identity.pluginId, metadata.identity.novelPath]);
  if (storedIdentity?.sourceNovelId && storedIdentity.sourceNovelId !== metadata.identity.novelId) {
    throw new Error("work metadata: plugin-owned novel ID changed");
  }
  const n = metadata.novel;
  const localCover = options?.storedCover !== undefined ? options.storedCover : n.isLocal && directory ? await readStoredNovelCover(directory, metadata) : null;
  const cover = localCover && metadata.cover?.contentType ? `data:${metadata.cover.contentType};base64,${bytesToBase64(localCover)}` : null;
  const optionalText = (value: string | null) => options?.preserveMissingMetadata && !value?.trim() ? null : value;
  await db.execute(`INSERT INTO novel (plugin_id,path,name,cover,author,artist,summary,status,genres,rating,is_local,in_library,library_added_at,source_novel_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$16)
    ON CONFLICT(plugin_id,path) DO UPDATE SET name=excluded.name,source_novel_id=excluded.source_novel_id,
    cover=CASE WHEN excluded.is_local=1 THEN CASE WHEN $14=1 THEN COALESCE(excluded.cover,novel.cover) ELSE excluded.cover END ELSE novel.cover END,
    author=CASE WHEN $14=1 THEN COALESCE(excluded.author,novel.author) ELSE excluded.author END,
    artist=CASE WHEN $14=1 THEN COALESCE(excluded.artist,novel.artist) ELSE excluded.artist END,
    summary=CASE WHEN $14=1 THEN COALESCE(excluded.summary,novel.summary) ELSE excluded.summary END,
    status=CASE WHEN $14=1 THEN COALESCE(excluded.status,novel.status) ELSE excluded.status END,
    genres=CASE WHEN $14=1 THEN COALESCE(excluded.genres,novel.genres) ELSE excluded.genres END,
    rating=CASE WHEN $14=1 THEN COALESCE(excluded.rating,novel.rating) ELSE excluded.rating END,is_local=excluded.is_local WHERE $15=0`,
  [metadata.identity.pluginId, metadata.identity.novelPath, n.name, cover, optionalText(n.author), optionalText(n.artist), optionalText(n.summary), optionalText(n.status), optionalText(n.genres), n.rating, n.isLocal ? 1 : 0, options?.addToLibrary ? 1 : 0, options?.addToLibrary ? Math.floor(Date.now() / 1000) : null, options?.preserveMissingMetadata ? 1 : 0, options?.preserveCachedNovel ? 1 : 0, metadata.identity.novelId]);
  const [row] = await db.select<{ id: number }[]>("SELECT id FROM novel WHERE plugin_id=$1 AND path=$2", [metadata.identity.pluginId, metadata.identity.novelPath]);
  if (!row) throw new Error("work metadata: cache identity missing");
  const currentComposition = await getChapterComposition(db, row.id);
  const incomingComposition = options?.preserveCachedNovel ? undefined : metadata.chapterComposition;
  const composition = incomingComposition && (!currentComposition || incomingComposition.updatedAt > currentComposition.updatedAt)
    ? incomingComposition : currentComposition;
  if (composition) {
    // Only an already-recorded composition can prove which source owns a numeric placeholder.
    const recovered = await db.select<{ id: number; path: string; chapterNumber: string | null }[]>(
      "SELECT id,path,chapter_number AS chapterNumber FROM chapter WHERE novel_id=$1", [row.id]);
    const paths = new Set(recovered.map(chapter => chapter.path));
    const entriesByNumber = new Map(composition.entries.map(entry => [entry.storageChapterNumber, entry]));
    const previousEntriesByNumber = new Map(currentComposition?.entries.map(entry => [entry.storageChapterNumber, entry]) ?? []);
    const remappedBefore: UserStateChapterPathBefore[] = [];
    for (const chapter of recovered) {
      const entry = chapter.chapterNumber === null ? undefined : entriesByNumber.get(chapter.chapterNumber);
      const previous = entry && previousEntriesByNumber.get(entry.storageChapterNumber);
      const source = entry?.sources[entry.primarySource];
      const previousSource = previous?.sources[previous.primarySource];
      const sameSource = source && previousSource && source.pluginId === previousSource.pluginId && source.novelId === previousSource.novelId &&
        (source.sourceChapterId && previousSource.sourceChapterId
          ? source.sourceChapterId === previousSource.sourceChapterId : source.chapterPath === previousSource.chapterPath);
      if (entry && previous?.id === entry.id && previous.path === entry.path && sameSource &&
        entry.path !== chapter.path && /^(?:norea|local)-folder:/.test(chapter.path) && !paths.has(entry.path)) {
        await db.execute("UPDATE chapter SET path=$1 WHERE id=$2", [entry.path, chapter.id]);
        remappedBefore.push({ id: chapter.id, novelId: row.id, path: chapter.path });
        paths.add(entry.path);
      }
    }
    if (remappedBefore.length) {
      await remapUnattemptedChapterPathsInDb(db, remappedBefore);
    }
    await materializeChapterComposition(db, row.id, composition);
    await setChapterComposition(db, row.id, composition);
  } else if (!options?.preserveCachedNovel && Object.keys(metadata.chapters).length) {
    const existing = await db.select<{ path: string; chapterNumber: string | null }[]>("SELECT path,chapter_number AS chapterNumber FROM chapter WHERE novel_id=$1", [row.id]);
    const pathsByNumber = new Map<string, string[]>();
    for (const chapter of existing) {
      if (chapter.chapterNumber === null) continue;
      const number = String(Number(chapter.chapterNumber));
      pathsByNumber.set(number, [...(pathsByNumber.get(number) ?? []), chapter.path]);
    }
    const chapters = Object.entries(metadata.chapters).sort(([a], [b]) => Number(a) - Number(b))
      .map(([number, name], index) => ({ number, name, position: index + 1, paths: pathsByNumber.get(number) ?? [] }))
      .filter(chapter => chapter.paths.length <= 1);
    for (let offset = 0; offset < chapters.length; offset += 100) {
      const batch = chapters.slice(offset, offset + 100);
      const params = batch.flatMap(chapter => [row.id, chapter.paths[0] ?? `${n.isLocal ? "local-folder" : "norea-folder"}:${chapter.number}`, chapter.name, chapter.number, chapter.position]);
      await db.execute(`WITH catalog(novel_id,path,name,number,position) AS (VALUES
        ${batch.map((_, index) => `(${Array.from({ length: 5 }, (_, column) => `$${index * 5 + column + 1}`).join(",")})`).join(",")})
        INSERT INTO chapter(novel_id,path,name,chapter_number,position,progress,bookmark,read_at)
        SELECT c.novel_id,c.path,c.name,c.number,c.position,COALESCE(state.progress,0),COALESCE(state.bookmark,0),state.read_at
        FROM catalog c JOIN novel n ON n.id=c.novel_id LEFT JOIN work_metadata_reading_state state
        ON state.plugin_id=n.plugin_id AND state.novel_path=n.path AND state.chapter_path=c.path WHERE true
        ON CONFLICT(novel_id,path) DO UPDATE SET name=excluded.name,position=excluded.position
        WHERE chapter.name IS NOT excluded.name OR chapter.position IS NOT excluded.position`, params);
    }
  }
  if (directory) rememberResolvedNovelStorageDir(row.id, directory);
  await deferUserStateForNovelInDb(db, row.id);
  return row.id;
}

export async function scanStoredNovelChaptersToCache(db: Database, novelId: number, directory: string, snapshot?: { chapters: StoredNovelChapter[]; downloadRevision: number; skippedChapterIds?: ReadonlySet<number>; deferNativeRegistration?: boolean }): Promise<void> {
  const [reconciliation] = await db.select<{ pending: number }[]>(
    "SELECT EXISTS(SELECT 1 FROM content_sync_cache WHERE cache_key LIKE 'norea-source-chapter-renumber:%' AND json_extract(payload,'$.work.id')=$1) AS pending", [novelId]);
  if (reconciliation?.pending) throw new Error("Chapter storage reconciliation is pending. Existing files were retained.");
  const downloadRevision = snapshot?.downloadRevision ?? currentChapterDownloadRevision();
  const isChapterEligible = (id: number) =>
    !snapshot?.skippedChapterIds?.has(id) && canAdoptChapterDownloadSnapshot(id, downloadRevision);
  const composition = await getChapterComposition(db, novelId);
  const includedNumbers = composition ? new Set(composition.entries.filter(entry => entry.user.included).map(entry => entry.storageChapterNumber)) : null;
  // The composed list is authoritative. Orphaned/excluded files stay on disk without resurrecting chapters.
  const discovered = (snapshot?.chapters ?? await listStoredNovelChapters(directory))
    .filter(chapter => !includedNumbers || includedNumbers.has(chapter.chapterNumber));
  const [novel] = await db.select<{ pluginId: string }[]>("SELECT plugin_id AS pluginId FROM novel WHERE id=$1", [novelId]);
  const isLocal = novel?.pluginId === LOCAL_PLUGIN_ID;
  const cached = await db.select<{ id: number; path: string; name: string; chapterNumber: string | null; position: number; directory: string | null; isDownloaded: number; storedContentType: string | null; mediaRepairNeeded: number; contentBytes: number; mediaBytes: number }[]>(
    `SELECT c.id,c.path,c.name,c.chapter_number AS chapterNumber,c.position,d.directory,c.is_downloaded AS isDownloaded,c.stored_content_type AS storedContentType,c.media_repair_needed AS mediaRepairNeeded,c.content_bytes AS contentBytes,c.media_bytes AS mediaBytes FROM chapter c
    LEFT JOIN work_metadata_directory_cache d ON d.chapter_id=c.id WHERE c.novel_id=$1`, [novelId]);
  const byDirectory = new Map(cached.filter((row) => row.directory).map((row) => [row.directory, row]));
  const byPath = new Map(cached.map((row) => [row.path, row]));
  const byNumber = new Map<number, typeof cached>();
  for (const row of cached) {
    const number = Number(row.chapterNumber ?? row.position);
    const rows = byNumber.get(number) ?? [];
    rows.push(row); byNumber.set(number, rows);
  }
  const discoveredCounts = new Map<number, number>();
  for (const chapter of discovered) {
    const number = Number(chapter.chapterNumber);
    discoveredCounts.set(number, (discoveredCounts.get(number) ?? 0) + 1);
  }
  const directories: { id: number; directory: string }[] = [];
  const used = new Set<number>();
  const updates = new Map<string, { contentType: StoredNovelChapter["contentType"]; mediaComplete: boolean; chapters: { id: number; contentBytes: number; mediaBytes: number }[] }>();
  const inserts: { path: string; chapter: StoredNovelChapter; position: number; directory: string }[] = [];
  const insertedPaths = new Set<string>();
  for (const [index, chapter] of discovered.entries()) {
    const absoluteDirectory = `${directory}/${chapter.directory}`;
    const recoveredPath = isLocal ? `local-folder:${chapter.directory}` : `norea-folder:${chapter.chapterNumber}`;
    const exact = byDirectory.get(absoluteDirectory) ?? byPath.get(recoveredPath);
    const number = Number(chapter.chapterNumber);
    const numbered = byNumber.get(number) ?? [];
    const candidates = isLocal ? numbered.filter((row) => !row.directory && chapterStorageDirectoryName({ chapterNumber: row.chapterNumber, position: row.position }) === chapter.directory) : numbered;
    const matched = exact ?? (candidates.length === 1 ? candidates[0] : undefined);
    if (isLocal && !exact && candidates.length > 1) continue;
    if ((matched && used.has(matched.id)) || (!isLocal && !exact && (numbered.length > 1 || discoveredCounts.get(number)! > 1))) continue;
    if (snapshot && matched?.isDownloaded && matched.directory && matched.directory !== absoluteDirectory) continue;
    const id = matched?.id;
    if (id !== undefined && snapshot && !isChapterEligible(id)) continue;
    if (id === undefined) {
      if (!insertedPaths.has(recoveredPath)) {
        inserts.push({ path: recoveredPath, chapter, position: index + 1, directory: absoluteDirectory });
        insertedPaths.add(recoveredPath);
      }
      continue;
    } else if (Boolean(matched?.isDownloaded) !== chapter.mediaComplete || matched?.storedContentType !== chapter.contentType
      || Boolean(matched?.mediaRepairNeeded) === chapter.mediaComplete
      || matched?.contentBytes !== chapter.contentBytes || matched?.mediaBytes !== chapter.mediaBytes) {
      const key = `${chapter.contentType}:${chapter.mediaComplete}`;
      const update = updates.get(key) ?? { contentType: chapter.contentType, mediaComplete: chapter.mediaComplete, chapters: [] };
      update.chapters.push({ id, contentBytes: chapter.contentBytes, mediaBytes: chapter.mediaBytes }); updates.set(key, update);
    }
    used.add(id);
    directories.push({ id, directory: absoluteDirectory });
  }
  for (let offset = 0; offset < inserts.length; offset += 100) {
    const batch = inserts.slice(offset, offset + 100);
    const params: unknown[] = [novelId];
    const values = batch.map(({ path, chapter, position }) => {
      const first = params.length + 1;
      params.push(path, chapter.name, chapter.chapterNumber, position, chapter.contentType, chapter.mediaComplete ? 1 : 0, chapter.contentBytes, chapter.mediaBytes);
      return `(${Array.from({ length: 8 }, (_, index) => `$${first + index}`).join(",")})`;
    });
    await db.execute(`WITH discovered(path,name,number,position,type,complete,content_bytes,media_bytes) AS (VALUES ${values.join(",")})
      INSERT INTO chapter(novel_id,path,name,chapter_number,position,content_type,stored_content_type,is_downloaded,media_repair_needed,content_bytes,media_bytes,media_bytes_checked_at,progress,bookmark,read_at)
      SELECT n.id,d.path,d.name,d.number,d.position,d.type,d.type,d.complete,1-d.complete,d.content_bytes,d.media_bytes,unixepoch(),COALESCE(state.progress,0),COALESCE(state.bookmark,0),state.read_at
      FROM discovered d JOIN novel n ON n.id=$1 LEFT JOIN work_metadata_reading_state state
      ON state.plugin_id=n.plugin_id AND state.novel_path=n.path AND state.chapter_path=d.path`, params);
  }
  if (inserts.length) {
    const rows = await db.select<{ id: number; path: string }[]>("SELECT id,path FROM chapter WHERE novel_id=$1", [novelId]);
    const ids = new Map(rows.map(row => [row.path, row.id]));
    for (const inserted of inserts) {
      const id = ids.get(inserted.path);
      if (!id) throw new Error("work metadata: discovered chapter identity missing");
      used.add(id);
      directories.push({ id, directory: inserted.directory });
    }
  }
  for (const { contentType, mediaComplete, chapters } of updates.values()) {
    for (let offset = 0; offset < chapters.length; offset += 100) {
      const batch = chapters.slice(offset, offset + 100).filter(({ id }) => !snapshot || isChapterEligible(id));
      if (batch.length === 0) continue;
      const values = batch.map((_, index) => `($${index * 3 + 3},$${index * 3 + 4},$${index * 3 + 5})`);
      await db.execute(`WITH inspected(id,content_bytes,media_bytes) AS (VALUES ${values.join(",")})
        UPDATE chapter SET is_downloaded=$2,media_repair_needed=1-$2,stored_content_type=$1,
          content_bytes=(SELECT content_bytes FROM inspected WHERE inspected.id=chapter.id),
          media_bytes=(SELECT media_bytes FROM inspected WHERE inspected.id=chapter.id),media_bytes_checked_at=unixepoch()
        WHERE id IN (SELECT id FROM inspected)`,
      [contentType, mediaComplete ? 1 : 0, ...batch.flatMap(({ id, contentBytes, mediaBytes }) => [id, contentBytes, mediaBytes])]);
    }
  }
  const discoveredDirectories = new Set(discovered.map(chapter => `${directory}/${chapter.directory}`));
  const missing = cached.filter(row => !used.has(row.id) && row.directory?.startsWith(`${directory}/`) && !discoveredDirectories.has(row.directory)).map(row => row.id);
  for (let offset = 0; offset < missing.length; offset += 100) {
    const batch = missing.slice(offset, offset + 100).filter(id => isChapterEligible(id));
    if (!batch.length) continue;
    await db.execute(`UPDATE chapter SET is_downloaded=0,media_repair_needed=0,stored_content_type=NULL,
      content_bytes=0,media_bytes=0,media_bytes_checked_at=NULL
      WHERE id IN (${batch.map((_, index) => `$${index + 1}`).join(",")})
      AND (is_downloaded<>0 OR media_repair_needed<>0 OR stored_content_type IS NOT NULL
        OR content_bytes<>0 OR media_bytes<>0 OR media_bytes_checked_at IS NOT NULL)`, batch);
  }
  const retained = cached.filter((row) => row.directory && !used.has(row.id)).map((row) => ({ id: row.id, directory: row.directory! }));
  if (!snapshot || directories.some((chapter) => byDirectory.get(chapter.directory)?.id !== chapter.id)) {
    await persistWorkChapterDirectories(db, novelId, [...retained, ...directories], !snapshot?.deferNativeRegistration);
  }
}

type ExclusiveMetadataOperation = <T>(run: () => Promise<T>) => Promise<T>;
const runMetadataOperation: ExclusiveMetadataOperation = run => run();
type MetadataTransaction = <T>(db: Database, run: (transaction: Database) => Promise<T>) => Promise<T>;
const runStatementTransaction: MetadataTransaction = (db, run) => withWorkMetadataRollback(async () => {
  await db.execute("BEGIN IMMEDIATE");
  try {
    const result = await run(db);
    await db.execute("COMMIT");
    return result;
  } catch (error) {
    await db.execute("ROLLBACK");
    await restoreWorkMetadataDirectories(db, false);
    throw error;
  }
});

export async function initializeWorkMetadata(db: Database, options: {
  rebuild?: boolean;
  runExclusive?: ExclusiveMetadataOperation;
  /** Runs a write transaction inside `runExclusive`; the app passes one that holds the shared connection. */
  runTransaction?: MetadataTransaction;
  signal?: AbortSignal;
  onProgress?: (progress: WorkMetadataRecoveryProgress) => void;
} = {}): Promise<void> {
  if (!isTauriRuntime()) return;
  const run = options.runExclusive ?? runMetadataOperation;
  const transact = options.runTransaction ?? runStatementTransaction;
  const checkCancelled = () => throwIfAborted(options.signal, "Storage recovery cancelled.");
  const [initialized] = await run(() => db.select<{ id: number }[]>("SELECT id FROM work_metadata_cache_state WHERE id=1"));
  const [pending] = await run(() => db.select<{ pending: number }[]>("SELECT 1 AS pending FROM work_metadata_dirty LIMIT 1"));
  checkCancelled();
  if (initialized && !options.rebuild) {
    await restoreWorkMetadataDirectories(db, true, run, options.signal);
    if (pending) await run(() => {
      checkCancelled();
      return transact(db, async transaction => {
        await flushWorkMetadata(transaction);
        checkCancelled();
      });
    });
    return;
  }
  const progress: WorkMetadataRecoveryProgress = {
    totalWorks: 0, completedWorks: 0, recoveredWorks: 0, recoveredChapters: 0, skippedWorks: 0, currentWork: null,
  };
  const report = () => options.onProgress?.({ ...progress });
  report();
  await restoreWorkMetadataDirectories(db, false, run, options.signal);
  const baselines = snapshotKnownNovelMetadataFiles();
  const baselineFiles = await run(() => db.select<{ pluginId: string; path: string; novelId: number; directory: string; fingerprint: string }[]>(
    "SELECT plugin_id AS pluginId,path,novel_id AS novelId,directory,fingerprint FROM work_metadata_file_cache"));
  await run(async () => {
    checkCancelled();
    await db.execute("DELETE FROM work_metadata_cache_state");
    if (!initialized) await db.execute(`DELETE FROM work_metadata_dirty WHERE NOT EXISTS (
      SELECT 1 FROM work_metadata_file_cache f WHERE f.plugin_id=work_metadata_dirty.plugin_id AND f.path=work_metadata_dirty.path)`);
    await db.execute("DELETE FROM work_metadata_directory_cache WHERE chapter_id NOT IN (SELECT id FROM chapter)");
  });
  await registerNativeWorkChapterDirectories({}, true);
  const seenIdentities = new Set<string>();
  const skippedPaths = new Set<string>();
  const entries = scanStoredNovelMetadata(
    total => { progress.totalWorks = total; report(); },
    (path, skipped) => {
      if (skipped) { skippedPaths.add(path); progress.completedWorks++; progress.skippedWorks++; report(); }
    },
    options.signal,
  );
  for await (const entry of entries) {
    checkCancelled();
    seenIdentities.add(keyFor(entry.metadata.identity.pluginId, entry.metadata.identity.novelPath));
    progress.currentWork = entry.metadata.novel.name;
    report();
    const previous = baselines.get(keyFor(entry.metadata.identity.pluginId, entry.metadata.identity.novelPath));
    const downloadRevision = currentChapterDownloadRevision();
    const chapters = await listStoredNovelChapters(entry.directory, options.signal);
    const restored = await run(async () => {
      checkCancelled();
      const current = getKnownNovelMetadataFile(entry.metadata.identity.pluginId, entry.metadata.identity.novelPath);
      const metadataChanged = current !== previous;
      if (metadataChanged && current?.directory !== entry.directory) return null;
      let metadata = entry.metadata;
      if (!metadataChanged) {
        const latest = await readStoredNovelMetadata(entry.directory);
        if (!latest) return null;
        if (latest.metadata.identity.pluginId !== metadata.identity.pluginId || latest.metadata.identity.novelId !== metadata.identity.novelId ||
          latest.metadata.identity.novelPath !== metadata.identity.novelPath) throw new Error("work metadata: recovery identity changed during inspection");
        metadata = latest.metadata;
      }
      const fileConflict = !metadataChanged && await hasWorkMetadataConflict(entry.directory, metadata);
      const preserveCached = metadataChanged || fileConflict;
      const cover = !preserveCached && metadata.novel.isLocal ? await readStoredNovelCover(entry.directory, metadata) : null;
      const [pendingWork] = await db.select<{ pending: number }[]>("SELECT 1 AS pending FROM work_metadata_dirty WHERE plugin_id=$1 AND path=$2", [entry.metadata.identity.pluginId, entry.metadata.identity.novelPath]);
      const [existing] = preserveCached || pendingWork ? await db.select<{ id: number }[]>("SELECT id FROM novel WHERE plugin_id=$1 AND path=$2", [entry.metadata.identity.pluginId, entry.metadata.identity.novelPath]) : [];
      if ((preserveCached || pendingWork) && !existing) return null;
      return transact(db, async transaction => {
        const novelId = preserveCached && existing ? existing.id : await applyNovelMetadataToCache(transaction, metadata, entry.directory, {
          storedCover: cover, addToLibrary: true, preserveMissingMetadata: true, preserveCachedNovel: Boolean(pendingWork),
        });
        await scanStoredNovelChaptersToCache(transaction, novelId, entry.directory, { chapters, downloadRevision, deferNativeRegistration: true });
        if (!preserveCached && !pendingWork) await rememberStoredNovelMetadata(transaction, entry.directory, metadata, options.rebuild);
        if (!pendingWork) await transaction.execute("DELETE FROM work_metadata_dirty WHERE plugin_id=$1 AND path=$2", [entry.metadata.identity.pluginId, entry.metadata.identity.novelPath]);
        const mapped = await transaction.select<{ id: number; directory: string }[]>("SELECT chapter_id AS id,directory FROM work_metadata_directory_cache WHERE novel_id=$1", [novelId]);
        checkCancelled();
        return { novelId, directories: mapped, coverDirectoryChanged: current?.directory !== entry.directory };
      });
    });
    if (restored) {
      const { directories } = restored;
      for (const row of directories) rememberAuthoritativeChapterStorageDir(row.id, row.directory);
      for (let offset = 0; offset < directories.length; offset += 1000) {
        checkCancelled();
        await registerNativeWorkChapterDirectories(Object.fromEntries(directories.slice(offset, offset + 1000).map(row => [String(row.id), row.directory])));
      }
      if (restored.coverDirectoryChanged) {
        const { notifyNovelCoverChanged } = await import("../../lib/novel-cover-storage");
        notifyNovelCoverChanged(restored.novelId, { pluginId: entry.metadata.identity.pluginId, path: entry.metadata.identity.novelPath });
      }
      progress.recoveredWorks++;
      progress.recoveredChapters += chapters.length;
    }
    checkCancelled();
    progress.completedWorks++;
    report();
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  for (const cached of baselineFiles) {
    if (seenIdentities.has(keyFor(cached.pluginId, cached.path))) continue;
    checkCancelled();
    const relativeMeta = `${cached.directory}/novel.json`;
    const readCheck = await workMetadataOperation({ operation: "read", path: relativeMeta });
    if (readCheck.body) continue;
    const downloadRevision = currentChapterDownloadRevision();
    const chapters = await listStoredNovelChapters(cached.directory, options.signal);
    const reconciled = await run(async () => {
      checkCancelled();
      return transact(db, async transaction => {
        const [currentRow] = await transaction.select<{ novelId: number; directory: string; fingerprint: string }[]>(
          "SELECT novel_id AS novelId,directory,fingerprint FROM work_metadata_file_cache WHERE plugin_id=$1 AND path=$2",
          [cached.pluginId, cached.path],
        );
        if (!currentRow || currentRow.novelId !== cached.novelId || currentRow.directory !== cached.directory || currentRow.fingerprint !== cached.fingerprint) {
          return null;
        }
        const latestRead = await workMetadataOperation({ operation: "read", path: relativeMeta });
        if (latestRead.body) return null;
        const [novel] = await transaction.select<CachedNovel[]>(
          "SELECT id,plugin_id AS pluginId,source_novel_id AS sourceNovelId,path,name,cover,author,artist,summary,status,genres,rating,is_local AS isLocal FROM novel WHERE plugin_id=$1 AND path=$2",
          [cached.pluginId, cached.path],
        );
        if (!novel) {
          const removed = await transaction.select<{ id: number }[]>("SELECT chapter_id AS id FROM work_metadata_directory_cache WHERE novel_id=$1", [cached.novelId]);
          await transaction.execute("DELETE FROM work_metadata_directory_cache WHERE novel_id=$1", [cached.novelId]);
          await transaction.execute("DELETE FROM work_metadata_file_cache WHERE plugin_id=$1 AND path=$2", [cached.pluginId, cached.path]);
          forgetNovelMetadataFile(cached.pluginId, cached.path);
          forgetResolvedNovelStorageDir(cached.novelId);
          for (const row of removed) forgetAuthoritativeChapterStorageDir(row.id);
          return { kind: "pruned" as const, novelId: cached.novelId };
        }
        const [pendingRenumber] = await transaction.select<{ pending: number }[]>(
          `SELECT EXISTS(SELECT 1 FROM content_sync_cache
            WHERE cache_key >= 'norea-source-chapter-renumber:' AND cache_key < 'norea-source-chapter-renumber;'
              AND json_extract(payload, '$.work.id') = $1) AS pending`,
          [novel.id],
        );
        if (pendingRenumber?.pending) return null;
        let effectiveChapters = chapters;
        if (!effectiveChapters.length) {
          effectiveChapters = await listStoredNovelChapters(cached.directory, options.signal);
        }
        if (!effectiveChapters.length) {
          await transaction.execute(
            `UPDATE chapter SET is_downloaded=0,media_repair_needed=0,stored_content_type=NULL,content_bytes=0,media_bytes=0,media_bytes_checked_at=NULL
             WHERE novel_id=$1 AND (is_downloaded<>0 OR media_repair_needed<>0 OR stored_content_type IS NOT NULL OR content_bytes<>0 OR media_bytes<>0 OR media_bytes_checked_at IS NOT NULL)`,
            [novel.id],
          );
          const removed = await transaction.select<{ id: number }[]>(
            "SELECT chapter_id AS id FROM work_metadata_directory_cache WHERE novel_id=$1 OR novel_id=$2",
            [novel.id, cached.novelId],
          );
          await transaction.execute("DELETE FROM work_metadata_directory_cache WHERE novel_id=$1 OR novel_id=$2", [novel.id, cached.novelId]);
          await transaction.execute("DELETE FROM work_metadata_file_cache WHERE plugin_id=$1 AND path=$2", [cached.pluginId, cached.path]);
          forgetNovelMetadataFile(cached.pluginId, cached.path);
          forgetResolvedNovelStorageDir(novel.id);
          for (const row of removed) forgetAuthoritativeChapterStorageDir(row.id);
          return { kind: "pruned" as const, novelId: novel.id };
        }
        await scanStoredNovelChaptersToCache(transaction, novel.id, cached.directory, {
          chapters: effectiveChapters,
          downloadRevision,
          deferNativeRegistration: true,
        });
        const canRecreate = Boolean(
          novel.sourceNovelId &&
            isStorageId(cached.pluginId) &&
            isStorageId(novel.sourceNovelId) &&
            cached.directory === `contents/${cached.pluginId}/${novel.sourceNovelId}`,
        );
        if (!canRecreate) {
          await transaction.execute("DELETE FROM work_metadata_file_cache WHERE plugin_id=$1 AND path=$2", [cached.pluginId, cached.path]);
          forgetNovelMetadataFile(cached.pluginId, cached.path);
          forgetResolvedNovelStorageDir(novel.id);
          const mapped = await transaction.select<{ id: number; directory: string }[]>(
            "SELECT chapter_id AS id,directory FROM work_metadata_directory_cache WHERE novel_id=$1",
            [novel.id],
          );
          return { kind: "pruned-with-chapters" as const, novelId: novel.id, directories: mapped };
        }
        const chapterRows = await transaction.select<{ id: number; name: string; chapterNumber: string | null; position: number }[]>(
          "SELECT id,name,chapter_number AS chapterNumber,position FROM chapter WHERE novel_id=$1 ORDER BY position,id",
          [novel.id],
        );
        let cover = await discoverStoredNovelCover(cached.directory, null);
        let localCoverBytes: Uint8Array | null = null;
        if (novel.isLocal) {
          if (!novel.cover) cover = null;
          else if (!cover && isLocalCoverSource(novel.cover)) {
            const [prefix, encoded] = novel.cover.split(",", 2);
            const contentType = prefix!.slice(5).split(";")[0]!;
            const extension = contentType.split("/")[1]!.replace("jpeg", "jpg");
            cover = { fileName: `cover.${extension}`, contentType };
            localCoverBytes = base64ToBytes(encoded!);
          }
        }
        const composition = await getChapterComposition(transaction, novel.id);
        const metadata = parseNovelMetadata({
          schemaVersion: 1,
          identity: { pluginId: cached.pluginId, novelId: novel.sourceNovelId!, novelPath: cached.path },
          novel: {
            name: novel.name, author: novel.author, artist: novel.artist, summary: novel.summary,
            status: novel.status, genres: novel.genres, rating: novel.rating, isLocal: Boolean(novel.isLocal),
          },
          ...(composition ? { chapterComposition: composition } : {}),
          cover,
          chapters: composition
            ? chapterCompositionCatalog(composition)
            : novel.isLocal
              ? Object.fromEntries(chapterRows.map(chapter => [chapterStorageDirectoryName(chapter), chapter.name]))
              : Object.fromEntries(chapterRows.filter(chapter => chapter.chapterNumber !== null).map(chapter => [String(Number(chapter.chapterNumber)), chapter.name])),
        });
        if (localCoverBytes) await writeStoredNovelCover(cached.directory, metadata, localCoverBytes);
        await writeStoredNovelMetadata(cached.directory, metadata, true);
        rememberResolvedNovelStorageDir(novel.id, cached.directory);
        await rememberStoredNovelMetadata(transaction, cached.directory, metadata, true);
        await transaction.execute("DELETE FROM work_metadata_dirty WHERE plugin_id=$1 AND path=$2", [cached.pluginId, cached.path]);
        const mapped = await transaction.select<{ id: number; directory: string }[]>(
          "SELECT chapter_id AS id,directory FROM work_metadata_directory_cache WHERE novel_id=$1",
          [novel.id],
        );
        return { kind: "recreated" as const, novelId: novel.id, directories: mapped, chaptersCount: effectiveChapters.length };
      });
    });
    if (!reconciled) continue;
    if (reconciled.kind === "pruned") {
      const { notifyNovelCoverChanged } = await import("../../lib/novel-cover-storage");
      notifyNovelCoverChanged(reconciled.novelId, { pluginId: cached.pluginId, path: cached.path });
    } else {
      for (const row of reconciled.directories) rememberAuthoritativeChapterStorageDir(row.id, row.directory);
      for (let offset = 0; offset < reconciled.directories.length; offset += 1000) {
        checkCancelled();
        await registerNativeWorkChapterDirectories(Object.fromEntries(reconciled.directories.slice(offset, offset + 1000).map(row => [String(row.id), row.directory])));
      }
      if (reconciled.kind === "recreated") {
        if (skippedPaths.delete(relativeMeta)) progress.skippedWorks = Math.max(0, progress.skippedWorks - 1);
        progress.recoveredWorks++;
        progress.recoveredChapters += reconciled.chaptersCount;
      }
    }
    report();
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  await run(async () => {
    checkCancelled();
    await db.execute("INSERT OR IGNORE INTO work_metadata_cache_state(id) VALUES(1)");
  });
  progress.currentWork = null;
  report();
}

export async function restoreWorkMetadataDirectories(db: Database, registerNative = true, run: ExclusiveMetadataOperation = runMetadataOperation, signal?: AbortSignal): Promise<void> {
  const { chapters, changedFiles } = await run(async () => {
    const files = await db.select<{ pluginId: string; path: string; novelId: number; directory: string; fingerprint: string }[]>(
      "SELECT plugin_id AS pluginId,path,novel_id AS novelId,directory,fingerprint FROM work_metadata_file_cache");
    throwIfAborted(signal, "Storage recovery cancelled.");
    const chapters: { id: number; directory: string }[] = [];
    let afterId = 0;
    for (;;) {
      const batch = await db.select<{ id: number; directory: string }[]>(
        "SELECT chapter_id AS id,directory FROM work_metadata_directory_cache WHERE chapter_id>$1 ORDER BY chapter_id LIMIT 1000", [afterId]);
      throwIfAborted(signal, "Storage recovery cancelled.");
      if (!batch.length) break;
      chapters.push(...batch);
      afterId = batch.at(-1)!.id;
    }
    const changedFiles = files.filter(file => resolvedNovelStorageDir(file.novelId) !== file.directory);
    restoreKnownNovelMetadataFiles(new Map());
    clearAuthoritativeStorageDirs();
    for (const file of files) {
      rememberKnownNovelMetadataFile(file.pluginId, file.path, file.directory, file.fingerprint);
      rememberResolvedNovelStorageDir(file.novelId, file.directory);
    }
    for (const chapter of chapters) rememberAuthoritativeChapterStorageDir(chapter.id, chapter.directory);
    return { chapters, changedFiles };
  });
  if (changedFiles.length) {
    const { notifyNovelCoverChanged } = await import("../../lib/novel-cover-storage");
    for (const file of changedFiles) notifyNovelCoverChanged(file.novelId, { pluginId: file.pluginId, path: file.path });
  }
  if (registerNative) await registerNativeWorkChapterDirectories({}, true);
  for (let offset = 0; registerNative && offset < chapters.length; offset += 1000) {
    throwIfAborted(signal, "Storage recovery cancelled.");
    await registerNativeWorkChapterDirectories(Object.fromEntries(chapters.slice(offset, offset + 1000).map((chapter) => [String(chapter.id), chapter.directory])));
  }
}

export async function rememberStoredNovelMetadata(db: Database, directory: string, metadata: NovelMetadataV1, coverChanged = false): Promise<void> {
  const [novel] = await db.select<{ id: number }[]>("SELECT id FROM novel WHERE plugin_id=$1 AND path=$2", [metadata.identity.pluginId, metadata.identity.novelPath]);
  if (!novel) throw new Error("work metadata: cache identity missing");
  const fingerprint = await storedNovelMetadataFingerprint(metadata);
  const previous = getKnownNovelMetadataFile(metadata.identity.pluginId, metadata.identity.novelPath);
  await db.execute(`INSERT INTO work_metadata_file_cache(plugin_id,path,novel_id,directory,fingerprint) VALUES($1,$2,$3,$4,$5)
    ON CONFLICT(plugin_id,path) DO UPDATE SET novel_id=excluded.novel_id,directory=excluded.directory,fingerprint=excluded.fingerprint`,
  [metadata.identity.pluginId, metadata.identity.novelPath, novel.id, directory, fingerprint]);
  if (coverChanged || previous?.directory !== directory || previous.fingerprint !== fingerprint) {
    await db.execute(`INSERT INTO work_metadata_sync_journal(plugin_id,path,revision) VALUES($1,$2,1)
      ON CONFLICT(plugin_id,path) DO UPDATE SET revision=revision+1`, [metadata.identity.pluginId, metadata.identity.novelPath]);
  }
  rememberKnownNovelMetadataFile(metadata.identity.pluginId, metadata.identity.novelPath, directory, fingerprint);
}

export async function markWorkMetadataRefreshed(db: Database, identity: Pick<NovelMetadataV1["identity"], "pluginId" | "novelPath">): Promise<void> {
  await db.execute(`INSERT INTO work_metadata_sync_journal(plugin_id,path,revision) VALUES($1,$2,1)
    ON CONFLICT(plugin_id,path) DO UPDATE SET revision=revision+1`, [identity.pluginId, identity.novelPath]);
}

export async function persistWorkChapterDirectories(db: Database, novelId: number, chapters: { id: number; directory: string }[], registerNative = true): Promise<void> {
  await db.execute("DELETE FROM work_metadata_directory_cache WHERE novel_id=$1", [novelId]);
  for (let offset = 0; offset < chapters.length; offset += 100) {
    const params: unknown[] = [];
    const batch = chapters.slice(offset, offset + 100);
    const values = batch.map((chapter) => {
      const first = params.length + 1;
      params.push(chapter.id, novelId, chapter.directory);
      return `($${first},$${first + 1},$${first + 2})`;
    });
    await db.execute(`INSERT INTO work_metadata_directory_cache(chapter_id,novel_id,directory) VALUES ${values.join(",")}`, params);
  }
  for (let offset = 0; offset < chapters.length; offset += 1000) {
    const batch = chapters.slice(offset, offset + 1000);
    for (const chapter of batch) rememberAuthoritativeChapterStorageDir(chapter.id, chapter.directory);
    if (registerNative) await registerNativeWorkChapterDirectories(Object.fromEntries(batch.map((chapter) => [String(chapter.id), chapter.directory])));
  }
}

interface CachedNovel {
  id: number; pluginId: string; sourceNovelId: string | null; path: string; name: string; cover: string | null;
  author: string | null; artist: string | null; summary: string | null; status: string | null; genres: string | null; rating: number | null; isLocal: number;
}

interface FetchedChapterCatalog {
  novelId: number;
  chapters: NovelMetadataV1["chapters"];
  replacedChapterNumbers?: readonly string[];
}

export interface MigratedNovelPath {
  novelId: number;
  previousPath: string;
}

export async function flushWorkMetadata(
  db: Database,
  fetched?: FetchedChapterCatalog,
  migrated?: MigratedNovelPath,
): Promise<void> {
  if (!isTauriRuntime()) return;
  if (fetched) {
    const [work] = await db.select<(Pick<NovelMetadataV1["novel"], "name" | "author" | "artist" | "summary" | "status" | "genres" | "rating"> & { directory: string | null; dirty: number })[]>(`SELECT f.directory,n.name,n.author,n.artist,n.summary,n.status,n.genres,n.rating,
      EXISTS(SELECT 1 FROM work_metadata_dirty d WHERE d.plugin_id=n.plugin_id AND d.path=n.path) AS dirty
      FROM novel n LEFT JOIN work_metadata_file_cache f ON f.novel_id=n.id WHERE n.id=$1`, [fetched.novelId]);
    if (work && !work.dirty) {
      const stored = work.directory ? await readStoredNovelMetadata(work.directory) : null;
      const fields = ["name", "author", "artist", "summary", "status", "genres", "rating"] as const;
      if (!stored || fields.some(field => stored.metadata.novel[field] !== work[field]) ||
        Object.entries(fetched.chapters).some(([number, name]) => stored.metadata.chapters[number] !== name) ||
        fetched.replacedChapterNumbers?.some(number => Object.hasOwn(stored.metadata.chapters, number))) {
        await db.execute(`INSERT INTO work_metadata_dirty(plugin_id,path)
          SELECT plugin_id,path FROM novel WHERE id=$1 ON CONFLICT(plugin_id,path) DO NOTHING`, [fetched.novelId]);
      }
    }
  }
  const previousKnownFiles = snapshotKnownNovelMetadataFiles();
  try { await withWorkMetadataRollback(() => flushDirtyWorkMetadata(db, fetched, migrated)); }
  catch (error) {
    restoreKnownNovelMetadataFiles(previousKnownFiles);
    throw error;
  }
}

async function flushDirtyWorkMetadata(
  db: Database,
  fetched?: FetchedChapterCatalog,
  migrated?: MigratedNovelPath,
): Promise<void> {
  const dirty = await db.select<{ pluginId: string; path: string }[]>("SELECT plugin_id AS pluginId,path FROM work_metadata_dirty");
  for (const identity of dirty) {
    const known = getKnownNovelMetadataFile(identity.pluginId, identity.path);
    let previous: NovelMetadataV1 | undefined;
    let fileChanged = false;
    let fileMissing = false;
    if (known) {
      const { body } = await workMetadataOperation({ operation: "read", path: `${known.directory}/novel.json` });
      if (body) {
        previous = parseNovelMetadata(JSON.parse(new TextDecoder().decode(base64ToBytes(body))));
        previous.cover = await discoverStoredNovelCover(known.directory, previous.cover);
        fileChanged = await storedNovelMetadataFingerprint(previous) !== known.fingerprint;
      } else {
        fileMissing = true;
      }
    }
    const [novel] = await db.select<CachedNovel[]>(`SELECT id,plugin_id AS pluginId,source_novel_id AS sourceNovelId,path,name,cover,author,artist,summary,status,genres,rating,is_local AS isLocal FROM novel WHERE plugin_id=$1 AND path=$2`, [identity.pluginId, identity.path]);
    if (fileChanged && (!novel || fetched?.novelId !== novel.id)) throw new Error("work metadata: file changed outside the cache; refresh from the source before editing");
    if (fileMissing && novel && fetched?.novelId !== novel.id) throw new Error("work metadata: authoritative file disappeared; reload before editing");
    if (!novel) {
      if (known) await workMetadataOperationWithRollback({ operation: "remove", path: `${known.directory}/novel.json` });
      await db.execute("DELETE FROM work_metadata_directory_cache WHERE novel_id IN (SELECT novel_id FROM work_metadata_file_cache WHERE plugin_id=$1 AND path=$2)", [identity.pluginId, identity.path]);
      await db.execute("DELETE FROM work_metadata_file_cache WHERE plugin_id=$1 AND path=$2", [identity.pluginId, identity.path]);
      forgetNovelMetadataFile(identity.pluginId, identity.path); continue;
    }
    const previousNovelPath = migrated?.novelId === novel.id ? migrated.previousPath : undefined;
    const directory = known?.directory ?? await availableNovelMetadataDirectory({
      identity: {
        pluginId: novel.pluginId,
        novelId: novel.sourceNovelId!,
        novelPath: previousNovelPath ?? novel.path,
      },
      novel: { ...novel, isLocal: Boolean(novel.isLocal) },
    });
    const chapters = await db.select<{ id: number; name: string; chapterNumber: string | null; position: number }[]>(
      "SELECT id,name,chapter_number AS chapterNumber,position FROM chapter WHERE novel_id=$1 ORDER BY position,id", [novel.id]);
    const cachedDirectories = await db.select<{ id: number; directory: string }[]>("SELECT chapter_id AS id,directory FROM work_metadata_directory_cache WHERE novel_id=$1", [novel.id]);
    const byId = new Map(cachedDirectories.map((chapter) => [chapter.id, chapter.directory]));
    const used = new Set(cachedDirectories.map((chapter) => chapter.directory.toLowerCase()));
    const mapped = chapters.map((chapter) => {
      const previousDirectory = byId.get(chapter.id);
      if (previousDirectory) return { id: chapter.id, directory: previousDirectory };
      const child = chapterStorageRelativeDir(novel, { ...chapter, id: undefined }).split("/").at(-1)!;
      const preferred = `${directory}/${child}`;
      const target = preferred;
      if (used.has(target.toLowerCase())) throw new Error("work metadata: chapter sequence is already assigned");
      used.add(target.toLowerCase());
      return { id: chapter.id, directory: target };
    });
    let cover = await discoverStoredNovelCover(directory, previous?.cover);
    if (novel.isLocal && !novel.cover) cover = null;
    let localCoverBytes: Uint8Array | null = null;
    if (isLocalCoverSource(novel.cover)) {
      const [prefix, encoded] = novel.cover.split(",", 2);
      const contentType = prefix!.slice(5).split(";")[0]!;
      const extension = contentType.split("/")[1]!.replace("jpeg", "jpg");
      cover = { fileName: `cover.${extension}`, contentType };
      localCoverBytes = base64ToBytes(encoded!);
    }
    const composition = await getChapterComposition(db, novel.id);
    const sourceCatalog = fileChanged || fileMissing
      ? Object.fromEntries(chapters.filter(chapter => chapter.chapterNumber !== null).map(chapter => [String(Number(chapter.chapterNumber)), chapter.name]))
      : { ...previous?.chapters };
    if (fetched?.novelId === novel.id) {
      for (const number of fetched.replacedChapterNumbers ?? []) delete sourceCatalog[number];
    }
    const metadata = parseNovelMetadata({ schemaVersion: 1, identity: { pluginId: novel.pluginId, novelId: novel.sourceNovelId!, novelPath: novel.path },
      novel: { name: novel.name, author: novel.author, artist: novel.artist, summary: novel.summary, status: novel.status, genres: novel.genres, rating: novel.rating, isLocal: Boolean(novel.isLocal) },
      ...(composition ? { chapterComposition: composition } : {}),
      cover, chapters: composition ? chapterCompositionCatalog(composition) : novel.isLocal
        ? Object.fromEntries(chapters.map(chapter => [chapterStorageDirectoryName(chapter), chapter.name]))
        : { ...sourceCatalog, ...(fetched?.novelId === novel.id ? fetched.chapters : {}) } });
    const coverChanged = localCoverBytes ? await writeStoredNovelCover(directory, metadata, localCoverBytes) : false;
    await writeStoredNovelMetadata(directory, metadata, true, previousNovelPath);
    if (!cover && previous?.cover) await removeStoredNovelCover(directory, previous.cover, true, metadata.identity);
    rememberResolvedNovelStorageDir(novel.id, directory);
    await persistWorkChapterDirectories(db, novel.id, mapped);
    await rememberStoredNovelMetadata(db, directory, metadata, coverChanged);
  }
  if (dirty.length) await db.execute("DELETE FROM work_metadata_dirty");
}
