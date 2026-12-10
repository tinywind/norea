import { isNovelStatus, LOCAL_PLUGIN_ID, normalizeNovelStatus } from "../plugins/types";
import { canonicalMetadataValue } from "../work-metadata/schema";
import { mergeIncomingNovelMetadata } from "../work-metadata/merge";
import { fetch as nativeFetch } from "@tauri-apps/plugin-http";
import {
  isNovelMigrationSourceHeld,
  readWorkSyncCache,
  writeWorkSyncCache,
  type WorkSyncCache,
} from "../../db/queries/content-sync";
import { readWorkMetadataSyncFile, readWorkMetadataSyncFiles, storedNovelMetadataFingerprint, type WorkMetadataSyncFile } from "../../db/work-metadata";
import {
  installStoredNovelMetadata,
  parseNovelMetadata,
  readStoredNovelMetadata,
  readStoredNovelCover,
  type InstalledNovelMetadata,
  type NovelMetadataV1,
  type StoredNovelMetadata,
} from "../work-metadata";
import { contentServerFetch, contentServerRequest, ContentServerError, normalizeContentServerUrl, withContentServerLookup } from "./client";
import {
  readServerWorkDeletionExclusions,
  recordServerWorkDeletionExclusion,
  serverWorkDeletionKey,
  withServerWorkDeletionExclusions,
  waitForServerWorkDeletion,
  type ServerWorkDeletionScope,
} from "./deletion-exclusions";

export interface WorkCatalogEntry { id: string; sequence: number; metadata: NovelMetadataV1; hasCover: boolean; deleted?: boolean }
interface WorkCatalogPage { items: WorkCatalogEntry[]; cursor: number; hasMore: boolean }
const MAX_COVER_BYTES = 10 * 1024 * 1024;
const workSyncQueues = new Map<string, Promise<unknown>>();
const identityKey = (identity: Pick<NovelMetadataV1["identity"], "pluginId" | "novelPath">) => JSON.stringify([identity.pluginId, identity.novelPath]);
export const workMetadataFileVersion = (file: WorkMetadataSyncFile | null | undefined): string | null => file ? JSON.stringify([file.directory, file.fingerprint, file.revision]) : null;

function matchesSyncedWork(cache: WorkSyncCache, id: string, file: WorkMetadataSyncFile, fingerprint: string): boolean {
  return cache.fingerprints[id] === fingerprint && cache.fileVersions[JSON.stringify([file.pluginId, file.path])] === workMetadataFileVersion(file);
}

export async function canPullWorkMetadata(server: string, file: WorkMetadataSyncFile | null, fingerprint: string): Promise<boolean> {
  if (!file || (await readServerWorkDeletionExclusions(server)).has(file.directory)) return false;
  return matchesSyncedWork(await readCache(server), await contentWorkId({ pluginId: file.pluginId, novelPath: file.path }), file, fingerprint);
}

export async function runWorkMetadataSyncOperation<T>(server: string, operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  const key = normalizeContentServerUrl(server);
  const queued: Promise<T> = (workSyncQueues.get(key) ?? Promise.resolve()).catch(() => undefined).then(() => {
    signal?.throwIfAborted();
    return operation();
  }).finally(() => { if (workSyncQueues.get(key) === queued) workSyncQueues.delete(key); });
  workSyncQueues.set(key, queued);
  if (!signal) return queued;
  return new Promise<T>((resolve, reject) => {
    const abort = () => { reject(signal.reason); };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    queued.then(value => { signal.removeEventListener("abort", abort); resolve(value); }, error => { signal.removeEventListener("abort", abort); reject(error); });
  });
}

async function hash(bytes: Uint8Array): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", Uint8Array.from(bytes).buffer)), byte => byte.toString(16).padStart(2, "0")).join("");
}
export function contentWorkId(identity: Pick<NovelMetadataV1["identity"], "pluginId" | "novelPath">): Promise<string> {
  return hash(new TextEncoder().encode(JSON.stringify([identity.pluginId, identity.novelPath])));
}

export async function workMetadataFingerprint(metadata: NovelMetadataV1, cover: Uint8Array | null): Promise<string> {
  return hash(new TextEncoder().encode(JSON.stringify([canonicalMetadataValue(metadata), cover ? await hash(cover) : null])));
}

function canonicalWorkJson(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonicalWorkJson).join(",") + "]";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const object = value as Record<string, unknown>;
  return "{" + Object.keys(object).sort().filter(key => object[key] !== undefined)
    .map(key => JSON.stringify(key) + ":" + canonicalWorkJson(object[key])).join(",") + "}";
}

export async function workResponseETag(metadata: NovelMetadataV1, cover: Uint8Array | null): Promise<string> {
  const coverDigest = cover?.length ? await hash(cover) : "";
  const fingerprint = await hash(new TextEncoder().encode(canonicalWorkJson(metadata) + "\n" + coverDigest));
  return `"${fingerprint}"`;
}
export function parseWorkSyncCache(value: unknown): WorkSyncCache {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Stored work sync cache is invalid.");
  }
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.cursor !== "number" || !Number.isInteger(candidate.cursor)) {
    throw new Error("Stored work sync cache cursor is invalid.");
  }
  const readStringMap = (raw: unknown, field: string): Record<string, string> => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`Stored work sync cache ${field} is invalid.`);
    }
    const out: Record<string, string> = {};
    for (const [key, entry] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof entry !== "string") throw new Error(`Stored work sync cache ${field} is invalid.`);
      out[key] = entry;
    }
    return out;
  };
  if (!candidate.deleted || typeof candidate.deleted !== "object" || Array.isArray(candidate.deleted)) {
    throw new Error("Stored work sync cache deleted map is invalid.");
  }
  const deleted: Record<string, boolean> = {};
  for (const [key, entry] of Object.entries(candidate.deleted as Record<string, unknown>)) {
    if (typeof entry !== "boolean") throw new Error("Stored work sync cache deleted map is invalid.");
    deleted[key] = entry;
  }
  return {
    cursor: candidate.cursor,
    fingerprints: readStringMap(candidate.fingerprints, "fingerprints"),
    fileVersions: readStringMap(candidate.fileVersions, "fileVersions"),
    deleted,
  };
}

async function readCache(server: string): Promise<WorkSyncCache> {
  const saved = await readWorkSyncCache(normalizeContentServerUrl(server));
  return saved ? parseWorkSyncCache(saved) : { cursor: 0, fingerprints: {}, fileVersions: {}, deleted: {} };
}
async function saveCache(server: string, cache: WorkSyncCache): Promise<void> {
  await writeWorkSyncCache(normalizeContentServerUrl(server), cache);
}
export async function getWorkSyncCursor(server: string): Promise<number> { return (await readCache(server)).cursor; }

export async function recordDeletedWorkMetadata(server: string, entry: WorkCatalogEntry): Promise<void> {
  const metadata = parseNovelMetadata(entry.metadata);
  if (!entry.deleted || await contentWorkId(metadata.identity) !== entry.id) {
    throw new Error("Server work deletion does not match its metadata.");
  }
  await recordServerWorkDeletionExclusion(server, metadata.identity, entry.sequence);
}

export async function clearDeletedWorkMetadataState(server: string, workId: string): Promise<void> {
  const cache = await readCache(server);
  if (!cache.deleted[workId]) return;
  delete cache.deleted[workId];
  await saveCache(server, cache);
}

async function rememberInstalledWork(cache: WorkSyncCache, stored: InstalledNovelMetadata, hasServerCover: boolean): Promise<void> {
  const id = await contentWorkId(stored.metadata.identity);
  const identity = identityKey(stored.metadata.identity);
  cache.fingerprints[id] = await workMetadataFingerprint(stored.metadata, stored.coverBytes);
  if (!hasServerCover && stored.coverBytes) delete cache.fileVersions[identity];
  else cache.fileVersions[identity] = workMetadataFileVersion(stored.syncFile)!;
  delete cache.deleted[id];
}

export async function recordInstalledWorkMetadata(server: string, stored: InstalledNovelMetadata, hasServerCover: boolean): Promise<void> {
  const cache = await readCache(server);
  await rememberInstalledWork(cache, stored, hasServerCover);
  if ((await readServerWorkDeletionExclusions(server)).has(serverWorkDeletionKey(stored.metadata.identity))) return;
  await saveCache(server, cache);
}

async function downloadWorkCover(server: string, id: string, token: string, signal?: AbortSignal): Promise<Uint8Array> {
  return withContentServerLookup(async deadline => {
    const response = await contentServerFetch(`${normalizeContentServerUrl(server)}/api/v1/works/${encodeURIComponent(id)}/cover`, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
      maxRedirections: 0,
      connectTimeout: 10_000,
      signal: deadline,
    });
    if (!response.ok) throw new ContentServerError(response.status);
    if (Number(response.headers.get("content-length")) > MAX_COVER_BYTES) throw new Error("Work cover exceeds the 10 MiB limit.");
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (!bytes.length || bytes.length > MAX_COVER_BYTES) throw new Error("Work cover is empty or exceeds the 10 MiB limit.");
    return bytes;
  }, 30, signal);
}

interface UploadWorkCoverRequest {
  server: string;
  id: string;
  token: string;
  body: Uint8Array;
  contentType?: string | null;
  signal?: AbortSignal;
}

async function uploadWorkCover({
  server,
  id,
  token,
  body,
  contentType,
  signal,
}: UploadWorkCoverRequest): Promise<void> {
  if (body.byteLength > MAX_COVER_BYTES) throw new Error("Work cover exceeds the 10 MiB limit.");
  signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(30_000);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const response = await nativeFetch(`${normalizeContentServerUrl(server)}/api/v1/works/${encodeURIComponent(id)}/cover`, {
    method: "PUT", headers: { Authorization: `Bearer ${token}`, "Content-Type": contentType || "application/octet-stream" },
    body: Uint8Array.from(body).buffer, maxRedirections: 0, connectTimeout: 10_000, signal: requestSignal,
  });
  if (!response.ok) throw new ContentServerError(response.status);
}

export interface WorkMetadataSyncResult {
  /** Content work IDs the server deleted. */
  deletedWorks: ReadonlySet<string>;
  /** Names of works whose metadata file changed without the cache and therefore was not uploaded. */
  changedOutsideCache: readonly string[];
}

/** Thrown after an otherwise finished sync when some works' metadata could not be uploaded safely. */
export class WorkMetadataChangedOutsideCacheError extends Error {
  constructor(readonly works: readonly string[]) {
    super(`work metadata: ${works.length} work(s) changed outside the cache were not uploaded (${works.join(", ")}); refresh them from the source, then sync again`);
    this.name = "WorkMetadataChangedOutsideCacheError";
  }
}

export interface SyncWorkMetadataOptions {
  upload: boolean;
  assertCurrent?: () => void;
  rescan?: boolean;
  signal?: AbortSignal;
}

interface PerformWorkMetadataSyncRequest {
  server: string;
  token: string;
  upload: boolean;
  assertCurrent: () => void;
  rescan: boolean;
  explicitDeletions: ReadonlySet<string>;
  deletionScope: ServerWorkDeletionScope;
  signal?: AbortSignal;
}

export async function syncWorkMetadata(
  server: string,
  token: string,
  {
    upload,
    assertCurrent = () => undefined,
    rescan = false,
    signal,
  }: SyncWorkMetadataOptions,
): Promise<WorkMetadataSyncResult> {
  return runWorkMetadataSyncOperation(server, () =>
    withServerWorkDeletionExclusions(server, (explicitDeletions, deletionScope) =>
      performWorkMetadataSync({
        server,
        token,
        upload,
        assertCurrent,
        rescan,
        explicitDeletions,
        deletionScope,
        signal,
      }),
    ),
  );
}

async function performWorkMetadataSync({
  server,
  token,
  upload,
  assertCurrent,
  rescan,
  explicitDeletions,
  deletionScope,
  signal,
}: PerformWorkMetadataSyncRequest): Promise<WorkMetadataSyncResult> {
  assertCurrent();
  let installed = false;
  const cache = await readCache(server);
  const knownWorks = new Map<string, { directory: string; identity: string }>();
  let dirty = false;
  const checkpoint = async () => {
    for (const [id, work] of knownWorks) {
      if (!explicitDeletions.has(work.directory)) continue;
      cache.deleted[id] = true;
      delete cache.fingerprints[id];
      delete cache.fileVersions[work.identity];
      dirty = true;
    }
    if (!dirty) return;
    await saveCache(server, cache);
    dirty = false;
  };
  const isCurrent = () => {
    try { assertCurrent(); return true; }
    catch { return false; }
  };
  try {
    const local = await readWorkMetadataSyncFiles(rescan);
    const byIdentity = new Map(local.map(entry => [JSON.stringify([entry.pluginId, entry.path]), entry]));
    const byDirectory = new Map(local.map(entry => [entry.directory.toLowerCase(), entry]));
    const latestById = new Map<string, WorkCatalogEntry>();
    let cursor = cache.cursor;
    let more = true;
    while (more) {
      const page = await contentServerRequest<WorkCatalogPage>(server, `/works?after=${cursor}&limit=100`, { token, ...(signal ? { signal } : {}) });
      assertCurrent();
      if (page.hasMore && page.cursor <= cursor) throw new Error("Work catalog cursor did not advance.");
      for (const entry of page.items) latestById.set(entry.id, entry);
      cursor = page.cursor;
      more = page.hasMore;
    }
    for (const entry of latestById.values()) {
      const metadata = parseNovelMetadata(entry.metadata);
      if (await contentWorkId(metadata.identity) !== entry.id) throw new Error("Server work identity does not match its metadata.");
      dirty = true;
      const identity = identityKey(metadata.identity);
      const directory = serverWorkDeletionKey(metadata.identity);
      await waitForServerWorkDeletion(server, entry.id);
      knownWorks.set(entry.id, { identity, directory });
      if (!entry.deleted && explicitDeletions.has(directory) && !await isNovelMigrationSourceHeld(server, metadata.identity)) {
        await deletionScope.clearRestoredWorkExclusion(metadata.identity, entry.sequence);
      }
      if (entry.deleted || explicitDeletions.has(directory)) {
        cache.deleted[entry.id] = true;
        delete cache.fingerprints[entry.id];
        delete cache.fileVersions[identity];
        continue;
      }
      delete cache.deleted[entry.id];
      const exactFile = byIdentity.get(identity);
      const directoryCandidate = exactFile ? undefined : byDirectory.get(directory.toLowerCase());
      const directoryMatch =
        directoryCandidate &&
        directoryCandidate.pluginId === metadata.identity.pluginId &&
        directoryCandidate.path !== metadata.identity.novelPath
          ? directoryCandidate
          : undefined;
      const file = exactFile ?? directoryMatch;
      if (!file) continue;
      const isPathMigration = Boolean(directoryMatch);
      const localIdentity = { pluginId: file.pluginId, novelPath: file.path };
      const localIdentityKey = isPathMigration ? identityKey(localIdentity) : identity;
      const localWorkId = isPathMigration ? await contentWorkId(localIdentity) : entry.id;
      const localUnchanged = cache.fileVersions[localIdentityKey] === workMetadataFileVersion(file);
      const remoteFingerprint = await storedNovelMetadataFingerprint(metadata);
      if (!isPathMigration && !localUnchanged && file.fingerprint === remoteFingerprint) continue;
      if (!isPathMigration && localUnchanged && !entry.hasCover && file.fingerprint === remoteFingerprint) continue;
      const current = await readStoredNovelMetadata(file.directory);
      if (!current) continue;
      if (
        isPathMigration &&
        (current.metadata.identity.pluginId !== metadata.identity.pluginId ||
          current.metadata.identity.novelId.toLowerCase() !== metadata.identity.novelId.toLowerCase())
      ) {
        continue;
      }
      const mayHaveChapterNumberChanges = Object.keys(current.metadata.chapters).some(
        number => !Object.hasOwn(metadata.chapters, number) || metadata.chapters[number] !== current.metadata.chapters[number],
      );
      if (!localUnchanged && !mayHaveChapterNumberChanges) continue;
      const localCover = await readStoredNovelCover(current.directory, current.metadata);
      const expectedFingerprint = await workMetadataFingerprint(current.metadata, localCover);
      if (localUnchanged) {
        if (!matchesSyncedWork(cache, localWorkId, file, expectedFingerprint)) continue;
      } else if (await storedNovelMetadataFingerprint(current.metadata) !== file.fingerprint) {
        continue;
      }
      const reconciliation = !isPathMigration && mayHaveChapterNumberChanges
        ? await (await import("./incoming-chapter-number-reconciliation")).prepareIncomingChapterNumberReconciliation({
          server,
          token,
          entry,
          current: current.metadata,
          assertCurrent,
          allowUnmappedLocalAdditions: !localUnchanged,
        })
        : undefined;
      const beforeInstall = async (latest: StoredNovelMetadata | null) => {
        if (await isNovelMigrationSourceHeld(server, metadata.identity)) return false;
        if (isPathMigration && await isNovelMigrationSourceHeld(server, current.metadata.identity)) return false;
        if (!isCurrent() || explicitDeletions.has(directory)) return false;
        const latestFingerprint = latest ? await workMetadataFingerprint(latest.metadata, await readStoredNovelCover(latest.directory, latest.metadata)) : null;
        if (!isCurrent() || latestFingerprint !== expectedFingerprint) return false;
        const latestFile = await readWorkMetadataSyncFile(localIdentity);
        if (!isCurrent() || explicitDeletions.has(directory) || workMetadataFileVersion(latestFile) !== workMetadataFileVersion(file)) return false;
      };
      if (!localUnchanged) {
        if (!reconciliation) continue;
        const stored = await reconciliation.install(reconciliation.renumberedLocalMetadata, undefined, beforeInstall);
        assertCurrent();
        if (!stored) continue;
        byIdentity.set(identity, stored.syncFile);
        byDirectory.set(stored.syncFile.directory.toLowerCase(), stored.syncFile);
        installed = true;
        continue;
      }
      const currentSyncFile = await readWorkMetadataSyncFile(localIdentity);
      if (workMetadataFileVersion(currentSyncFile) !== workMetadataFileVersion(file)) continue;
      let cover: Uint8Array | null = null;
      if (entry.hasCover) {
        try {
          cover = await downloadWorkCover(server, entry.id, token, signal);
        } catch (error) {
          await waitForServerWorkDeletion(server, entry.id);
          if (explicitDeletions.has(directory)) {
            cache.deleted[entry.id] = true;
            delete cache.fingerprints[entry.id];
            delete cache.fileVersions[identity];
            continue;
          }
          if (error instanceof ContentServerError && error.status === 404) {
            try {
              const liveEntry = await contentServerRequest<WorkCatalogEntry>(server, `/works/${entry.id}`, { token, ...(signal ? { signal } : {}) });
              if (liveEntry.deleted) {
                cache.deleted[entry.id] = true;
                delete cache.fingerprints[entry.id];
                delete cache.fileVersions[identity];
                continue;
              }
              cover = null;
            } catch (currentError) {
              if (currentError instanceof ContentServerError && currentError.status === 404) {
                cache.deleted[entry.id] = true;
                delete cache.fingerprints[entry.id];
                delete cache.fileVersions[identity];
                continue;
              }
              throw currentError;
            }
          } else {
            throw error;
          }
        }
      }
      assertCurrent();
      await waitForServerWorkDeletion(server, entry.id);
      if (explicitDeletions.has(directory)) {
        cache.deleted[entry.id] = true;
        delete cache.fingerprints[entry.id];
        delete cache.fileVersions[identity];
        continue;
      }
      const merged: NovelMetadataV1 = {
        ...mergeIncomingNovelMetadata(reconciliation?.previousMetadata ?? current.metadata, metadata),
        cover: cover ? metadata.cover : current.metadata.cover,
      };
      const nextCover = cover ?? localCover;
      if (!reconciliation && await workMetadataFingerprint(merged, nextCover) === expectedFingerprint) continue;
      const stored = reconciliation
        ? await reconciliation.install(merged, cover ?? undefined, beforeInstall)
        : isPathMigration
          ? await installStoredNovelMetadata(merged, cover ?? undefined, beforeInstall, { migrateFromPath: file.path })
          : await installStoredNovelMetadata(merged, cover ?? undefined, beforeInstall);
      assertCurrent();
      if (!stored) continue;
      if (isPathMigration) {
        byIdentity.delete(localIdentityKey);
        delete cache.fileVersions[localIdentityKey];
        delete cache.fingerprints[localWorkId];
        delete cache.deleted[localWorkId];
      }
      byIdentity.set(identity, stored.syncFile);
      byDirectory.set(stored.syncFile.directory.toLowerCase(), stored.syncFile);
      await rememberInstalledWork(cache, stored, cover !== null);
      installed = true;
    }
    for (const [identity, file] of byIdentity) {
      if (!explicitDeletions.has(file.directory)) continue;
      const id = await contentWorkId({ pluginId: file.pluginId, novelPath: file.path });
      knownWorks.set(id, { identity, directory: file.directory });
      cache.deleted[id] = true;
      delete cache.fingerprints[id];
      delete cache.fileVersions[identity];
      dirty = true;
    }
    dirty ||= cache.cursor !== cursor;
    cache.cursor = cursor;
    await checkpoint();
    if (!upload) return { deletedWorks: new Set(Object.keys(cache.deleted)), changedOutsideCache: [] };
    let uploaded = 0;
    // A file that changed without the cache is never uploaded over the server copy, but it no longer blocks the other works.
    const changedOutsideCache: string[] = [];
    for (const [identity, file] of byIdentity) {
      if (file.pluginId === LOCAL_PLUGIN_ID) continue;
      if (file.uploadEligible === false) continue;
      const version = workMetadataFileVersion(file)!;
      const id = await contentWorkId({ pluginId: file.pluginId, novelPath: file.path });
      knownWorks.set(id, { identity, directory: file.directory });
      if (explicitDeletions.has(file.directory) || (cache.deleted[id] && !rescan)) continue;
      if (!rescan && cache.fileVersions[identity] === version) continue;
      const latest = await readStoredNovelMetadata(file.directory);
      if (!latest) { cache.fileVersions[identity] = version; dirty = true; continue; }
      const { metadata } = latest;
      if (metadata.identity.pluginId === LOCAL_PLUGIN_ID || metadata.novel.isLocal) continue;
      const cover = await readStoredNovelCover(file.directory, metadata);
      const current = await workMetadataFingerprint(metadata, cover);
      const currentFile = await readWorkMetadataSyncFile(metadata.identity);
      if (workMetadataFileVersion(currentFile) !== version) continue;
      if (currentFile?.uploadEligible === false) continue;
      if (await storedNovelMetadataFingerprint(metadata) !== file.fingerprint) {
        changedOutsideCache.push(metadata.novel.name || metadata.identity.novelPath);
        continue;
      }
      assertCurrent();
      await waitForServerWorkDeletion(server, id);
      if (explicitDeletions.has(file.directory)) continue;
      let uploadMetadata = metadata;
      const seenEntry = latestById.get(id);
      if (seenEntry && !seenEntry.deleted) {
        const serverMetadata = parseNovelMetadata(seenEntry.metadata);
        uploadMetadata = mergeIncomingNovelMetadata(serverMetadata, metadata);
        if (!cover && seenEntry.hasCover) uploadMetadata.cover = serverMetadata.cover;
      }
      if (uploadMetadata.novel.status !== null && !isNovelStatus(uploadMetadata.novel.status)) {
        uploadMetadata = {
          ...uploadMetadata,
          novel: {
            ...uploadMetadata.novel,
            status: normalizeNovelStatus(uploadMetadata.novel.status),
          },
        };
      }
      try {
        await contentServerRequest<WorkCatalogEntry>(server, `/works/${id}${rescan && cache.deleted[id] ? "?restore=true" : ""}`, {
          token,
          method: "PUT",
          body: uploadMetadata,
          ...(signal ? { signal } : {}),
        });
        assertCurrent();
        await waitForServerWorkDeletion(server, id);
        if (explicitDeletions.has(file.directory)) continue;
        if (cover) {
          await uploadWorkCover({
            server,
            id,
            token,
            body: cover,
            contentType: uploadMetadata.cover?.contentType,
            signal,
          });
        }
      } catch (error) {
        await waitForServerWorkDeletion(server, id);
        if (explicitDeletions.has(file.directory) || (error instanceof ContentServerError && error.status === 410)) { cache.deleted[id] = true; dirty = true; continue; }
        throw error;
      }
      assertCurrent();
      await waitForServerWorkDeletion(server, id);
      if (explicitDeletions.has(file.directory)) continue;
      cache.fingerprints[id] = current;
      delete cache.deleted[id];
      cache.fileVersions[identity] = version;
      dirty = true;
      if (++uploaded % 25 === 0) await checkpoint();
    }
    await checkpoint();
    return { deletedWorks: new Set(Object.keys(cache.deleted)), changedOutsideCache };
  } finally {
    await checkpoint();
    if (installed && typeof window !== "undefined") window.dispatchEvent(new Event("norea-content-state-changed"));
  }
}
