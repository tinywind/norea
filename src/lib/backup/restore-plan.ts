import { includedChapterCompositionEntries, parseChapterComposition } from "../chapter-composition";
import { storedChapterContentType } from "../chapter-content";
import { invokeDbQuery } from "../../db/ipc";
import type {
  WorkMetadataDirectoryCacheRow,
  WorkMetadataFileCacheRow,
} from "../../db/schema";
import { throwIfAborted } from "../abort";
import { chapterStorageDirectoryName } from "../chapter-storage-path";
import { isTauriRuntime } from "../tauri-runtime";
import { parseNovelMetadata, type NovelMetadataV1, type StoredNovelChapter } from "../work-metadata";
import type { BackupChapter, BackupManifest } from "./format";

interface CachedChapterDirectory {
  pluginId: string; novelPath: string; chapterPath: string; directory: string;
  storedContentType: string | null; contentBytes: number; mediaBytes: number;
}
export interface ScannedBackupStoredWork {
  directory: string;
  metadata: NovelMetadataV1;
  coverDataUrl: string | null;
  chapters: StoredNovelChapter[];
  fingerprint: string;
}
type RestoredMetadataFile = WorkMetadataFileCacheRow;
type RestoredChapterDirectory = WorkMetadataDirectoryCacheRow;
export interface BackupRestorePlan {
  manifest: BackupManifest;
  cache: { files: RestoredMetadataFile[]; chapters: RestoredChapterDirectory[] };
}

const identityKey = (pluginId: string, path: string) => JSON.stringify([pluginId, path]);
const chapterKey = (pluginId: string, novelPath: string, path: string) => JSON.stringify([pluginId, novelPath, path]);
const chapterNumber = (chapter: BackupChapter) => Number(chapter.chapterNumber ?? chapter.position);
let nextRestoreScanId = 0;

async function scanStoredWorksForBackupRestore(signal?: AbortSignal): Promise<ScannedBackupStoredWork[]> {
  throwIfAborted(signal, "Storage recovery cancelled.");
  if (!isTauriRuntime()) return [];
  const scanId = `backup-restore-${++nextRestoreScanId}-${Date.now()}`;
  const onAbort = () => {
    void invokeDbQuery<void>("backup_cancel_stored_works_scan", { scanId }).catch(() => undefined);
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const scanned = await invokeDbQuery<ScannedBackupStoredWork[]>(
      "backup_scan_stored_works",
      { scanId },
    );
    throwIfAborted(signal, "Storage recovery cancelled.");
    return scanned.map(entry => ({ ...entry, metadata: parseNovelMetadata(entry.metadata) }));
  } catch (error) {
    throwIfAborted(signal, "Storage recovery cancelled.");
    throw error;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

/** Read original files before the native transaction; restoring never publishes files. */
export async function prepareBackupRestore(
  snapshot: BackupManifest,
  signal?: AbortSignal,
): Promise<BackupRestorePlan> {
  throwIfAborted(signal, "Storage recovery cancelled.");
  const [entries, cached] = await Promise.all([
    scanStoredWorksForBackupRestore(signal),
    invokeDbQuery<CachedChapterDirectory[]>(
      "backup_list_cached_chapter_directories",
      { readMode: "queued" },
    ),
  ]);
  throwIfAborted(signal, "Storage recovery cancelled.");
  const directories = new Map(cached.map(row => [chapterKey(row.pluginId, row.novelPath, row.chapterPath), row.directory]));
  const cachedByDirectory = new Map(cached.map(row => [chapterKey(row.pluginId, row.novelPath, row.directory), row]));
  const plan: BackupRestorePlan = {
    manifest: { ...snapshot, novels: snapshot.novels.map(novel => ({ ...novel })), chapters: snapshot.chapters.map(chapter => ({
      ...chapter, isDownloaded: false, contentBytes: 0, mediaBytes: 0,
    })) },
    cache: { files: [], chapters: [] },
  };
  const byIdentity = new Map(plan.manifest.novels.map(novel => [identityKey(novel.pluginId, novel.path), novel]));
  let nextNovelId = plan.manifest.novels.reduce((highest, novel) => Math.max(highest, novel.id), 0) + 1;
  let nextChapterId = plan.manifest.chapters.reduce((highest, chapter) => Math.max(highest, chapter.id), 0) + 1;
  const chaptersByNovel = new Map<number, BackupChapter[]>();
  for (const chapter of plan.manifest.chapters) {
    const chapters = chaptersByNovel.get(chapter.novelId) ?? [];
    chapters.push(chapter); chaptersByNovel.set(chapter.novelId, chapters);
  }
  const now = Math.floor(Date.now() / 1000);
  for (const { directory, metadata, coverDataUrl, chapters: scannedChapters, fingerprint } of entries) {
    throwIfAborted(signal, "Storage recovery cancelled.");
    const { pluginId, novelPath } = metadata.identity;
    let novel = byIdentity.get(identityKey(pluginId, novelPath));
    if (!novel) {
      novel = { id: nextNovelId++, pluginId, sourceNovelId: metadata.identity.novelId, path: novelPath, name: metadata.novel.name, cover: null,
        summary: null, author: null, artist: null, status: null, genres: null, rating: null, inLibrary: false, isLocal: metadata.novel.isLocal,
        createdAt: now, updatedAt: now, libraryAddedAt: null, lastReadAt: null };
      plan.manifest.novels.push(novel);
      byIdentity.set(identityKey(pluginId, novelPath), novel);
    }
    // A restored data URL must not later overwrite the retained cover file.
    Object.assign(novel, metadata.novel, {
      sourceNovelId: metadata.identity.novelId,
      cover: coverDataUrl,
    });
    const composition = metadata.chapterComposition ?? novel.chapterComposition;
    if (composition) novel.chapterComposition = parseChapterComposition(composition);
    const chapters = chaptersByNovel.get(novel.id) ?? [];
    chaptersByNovel.set(novel.id, chapters);
    const byPath = new Map(chapters.map(chapter => [chapter.path, chapter]));
    const byDirectory = new Map(chapters.flatMap(chapter => {
      const stored = directories.get(chapterKey(pluginId, novelPath, chapter.path));
      return stored ? [[stored, chapter] as const] : [];
    }));
    const addChapter = (path: string, name: string, number: string, position: number, type: "html" | "pdf" = "html") => {
      const chapter: BackupChapter = { id: nextChapterId++, novelId: novel!.id, path, name, chapterNumber: number, position,
        page: "1", bookmark: false, progress: 0, isDownloaded: false, sourceContentType: type, contentType: type,
        content: null, contentBytes: 0, mediaBytes: 0, releaseTime: null, readAt: null, createdAt: null, foundAt: 0, foundByCheck: false, updatedAt: now };
      chapters.push(chapter); plan.manifest.chapters.push(chapter);
      byPath.set(path, chapter);
      return chapter;
    };
    const byNumber = new Map<number, BackupChapter[]>();
    const indexChapter = (chapter: BackupChapter) => {
      const number = chapterNumber(chapter);
      byNumber.set(number, [...(byNumber.get(number) ?? []), chapter]);
    };
    for (const chapter of chapters) indexChapter(chapter);
    if (novel.chapterComposition) {
      const included = includedChapterCompositionEntries(novel.chapterComposition);
      const keep = new Set<number>();
      for (const entry of included) {
        const source = entry.sources[entry.primarySource];
        const numbered = byNumber.get(Number(entry.storageChapterNumber)) ?? [];
        let chapter = byPath.get(entry.path) ?? (numbered.length === 1 ? numbered[0] : undefined);
        if (!chapter) chapter = addChapter(entry.path, entry.user.name ?? source.name, entry.storageChapterNumber, entry.user.order);
        chapter.path = entry.path;
        chapter.name = entry.user.name ?? source.name;
        chapter.chapterNumber = entry.storageChapterNumber;
        chapter.position = entry.user.order;
        chapter.page = source.page;
        chapter.sourceContentType = source.contentType;
        chapter.contentType = storedChapterContentType(source.contentType);
        chapter.releaseTime = source.releaseTime;
        keep.add(chapter.id);
      }
      for (let index = chapters.length - 1; index >= 0; index--) if (!keep.has(chapters[index]!.id)) chapters.splice(index, 1);
      plan.manifest.chapters = plan.manifest.chapters.filter(chapter => chapter.novelId !== novel!.id || keep.has(chapter.id));
      byPath.clear(); byNumber.clear(); byDirectory.clear();
      for (const chapter of chapters) { byPath.set(chapter.path, chapter); indexChapter(chapter); }
    } else for (const [index, [number, name]] of Object.entries(metadata.chapters).sort(([a], [b]) => Number(a) - Number(b)).entries()) {
      const matches = byNumber.get(Number(number)) ?? [];
      if (matches.length === 1) { matches[0]!.name = name; matches[0]!.position = index + 1; }
      if (matches.length === 0) indexChapter(addChapter(`${metadata.novel.isLocal ? "local-folder" : "norea-folder"}:${number}`, name, number, index + 1));
    }
    const includedStorageNumbers = novel.chapterComposition
      ? new Set(includedChapterCompositionEntries(novel.chapterComposition).map(entry => entry.storageChapterNumber)) : null;
    const storedChapters = scannedChapters
      .filter(chapter => !includedStorageNumbers || includedStorageNumbers.has(chapter.chapterNumber));
    const storedCounts = new Map<number, number>();
    for (const chapter of storedChapters) storedCounts.set(Number(chapter.chapterNumber), (storedCounts.get(Number(chapter.chapterNumber)) ?? 0) + 1);
    const used = new Set<number>();
    for (const stored of storedChapters) {
      const absoluteDirectory = `${directory}/${stored.directory}`;
      const recoveredPath = metadata.novel.isLocal ? `local-folder:${stored.directory}` : `norea-folder:${stored.chapterNumber}`;
      const exact = byDirectory.get(absoluteDirectory) ?? byPath.get(recoveredPath);
      const numbered = byNumber.get(Number(stored.chapterNumber)) ?? [];
      const candidates = metadata.novel.isLocal ? numbered.filter(chapter => localDirectoryMatches(chapter, stored)) : numbered;
      let chapter = exact ?? (candidates.length === 1 ? candidates[0] : undefined);
      if ((chapter && used.has(chapter.id)) || (!exact && (candidates.length > 1 || (!metadata.novel.isLocal && storedCounts.get(Number(stored.chapterNumber))! > 1)))) continue;
      if (!chapter) {
        const original = cachedByDirectory.get(chapterKey(pluginId, novelPath, absoluteDirectory));
        chapter = addChapter(original?.chapterPath ?? recoveredPath, metadata.chapters[stored.chapterNumber] ?? stored.name, stored.chapterNumber, chapters.length + 1, stored.contentType);
        indexChapter(chapter);
      }
      chapter.isDownloaded = stored.mediaComplete;
      chapter.contentType = stored.contentType;
      const original = cachedByDirectory.get(chapterKey(pluginId, novelPath, absoluteDirectory));
      if (original?.storedContentType === stored.contentType) {
        chapter.contentBytes = Math.max(0, original.contentBytes);
        chapter.mediaBytes = Math.max(0, original.mediaBytes);
      }
      used.add(chapter.id);
      plan.cache.chapters.push({ chapterId: chapter.id, novelId: novel.id, directory: absoluteDirectory });
    }
    plan.cache.files.push({ pluginId, path: novelPath, novelId: novel.id, directory, fingerprint });
  }
  return plan;
}

function localDirectoryMatches(chapter: BackupChapter, stored: StoredNovelChapter): boolean {
  return chapterStorageDirectoryName(chapter) === stored.directory;
}
