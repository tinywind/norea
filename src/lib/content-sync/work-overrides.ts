import {
  readWorkOverrideSyncCache,
  writeWorkOverrideSyncCache,
  type WorkOverrideSyncCache,
} from "../../db/queries/content-sync";
import { findNovelBySource, getNovelById } from "../../db/queries/novel";
import { getNovelOverride, listNovelOverrides, mergeNovelOverride, readNovelOverrideCover } from "../../db/queries/novel-override";
import { useContentSyncStore } from "../../store/content-sync";
import { LOCAL_PLUGIN_ID } from "../plugins/types";
import { parseWorkOverride, type WorkOverrideV1 } from "../work-metadata/override";
import { isOverrideCoverFileName } from "../work-metadata/schema";
import { ContentServerError, contentServerFetch, contentServerRequest, normalizeContentServerUrl, withContentServerLookup } from "./client";
import { registerContentDevice, type ContentCapabilities } from "./device";
import { isAbortError, requestAbortedError } from "../abort";
import { isAppActive } from "../app-lifecycle";
import {
  beginContentSyncRun,
  isSyncBackgroundExecutionSuspended,
  recordBackgroundSyncFailure,
  subscribeSyncBackgroundExecutionSuspended,
} from "../tasks/sync-runtime";
import { readServerNovelSource } from "./novel-source";
import { contentWorkId } from "./works";

interface ServerWorkOverride { revision: number; override: unknown }
interface ServerWorkOverridePage { items: Array<ServerWorkOverride & { workId: string }>; cursor: number; hasMore: boolean }
interface WorkOverrideCapabilities {
  workOverride: boolean;
  workOverrideCover: boolean;
  changeOverrideCursor: boolean;
}

const PAGE_SIZE = 100;
const MAX_OVERRIDE_COVER_BYTES = 10 * 1024 * 1024;
const supportByServer = new Map<string, WorkOverrideCapabilities>();

export function parseWorkOverrideSyncCache(value: unknown): WorkOverrideSyncCache {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Stored work override sync cache is invalid.");
  }
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.cursor !== "number" || !Number.isInteger(candidate.cursor)) {
    throw new Error("Stored work override sync cache cursor is invalid.");
  }
  if (!candidate.synced || typeof candidate.synced !== "object" || Array.isArray(candidate.synced)) {
    throw new Error("Stored work override sync cache synced map is invalid.");
  }
  const synced: Record<string, string> = {};
  for (const [key, entry] of Object.entries(candidate.synced as Record<string, unknown>)) {
    if (typeof entry !== "string") {
      throw new Error("Stored work override sync cache synced map is invalid.");
    }
    synced[key] = entry;
  }
  return { cursor: candidate.cursor, synced };
}

async function readCache(server: string): Promise<WorkOverrideSyncCache> {
  const saved = await readWorkOverrideSyncCache(normalizeContentServerUrl(server));
  return saved ? parseWorkOverrideSyncCache(saved) : { cursor: 0, synced: {} };
}

export async function getWorkOverrideSyncCursor(server: string): Promise<number> {
  return (await readCache(server)).cursor;
}

function fieldsKey(override: WorkOverrideV1 | null): string {
  const fields = override?.fields ?? {};
  return JSON.stringify(Object.keys(fields).sort().map(name => [name, fields[name]!.value, fields[name]!.updatedAt]));
}

async function readWorkOverrideCapabilities(server: string, signal?: AbortSignal): Promise<WorkOverrideCapabilities> {
  const key = normalizeContentServerUrl(server);
  const known = supportByServer.get(key);
  if (known !== undefined) return known;
  const capabilities = await contentServerRequest<ContentCapabilities>(
    key,
    "/capabilities",
    signal ? { signal } : undefined,
  );
  const resolved: WorkOverrideCapabilities = {
    workOverride: capabilities.workOverrideVersion === 1,
    workOverrideCover: capabilities.workOverrideCoverVersion === 1,
    changeOverrideCursor: capabilities.changeOverrideCursorVersion === 1,
  };
  supportByServer.set(key, resolved);
  return resolved;
}

/** A server without the capability keeps overrides on this device only. */
export async function serverSupportsWorkOverrides(server: string, signal?: AbortSignal): Promise<boolean> {
  return (await readWorkOverrideCapabilities(server, signal)).workOverride;
}

export async function serverSupportsOverrideChangeCursor(server: string, signal?: AbortSignal): Promise<boolean> {
  const capabilities = await readWorkOverrideCapabilities(server, signal);
  return capabilities.workOverride && capabilities.changeOverrideCursor;
}

export function resetWorkOverrideSupportForTests(): void {
  supportByServer.clear();
}

function isMissingOnServer(error: unknown): boolean {
  return error instanceof ContentServerError && (error.status === 404 || error.status === 410);
}

function withoutCoverField(document: WorkOverrideV1): WorkOverrideV1 {
  const fields = { ...document.fields };
  delete fields.cover;
  return { ...document, fields };
}

async function fetchServerWorkOverrideCover(
  server: string,
  token: string,
  workId: string,
  signal?: AbortSignal,
): Promise<Uint8Array | null> {
  return withContentServerLookup(async deadline => {
    const response = await contentServerFetch(
      `${normalizeContentServerUrl(server)}/api/v1/works/${encodeURIComponent(workId)}/override/cover`,
      {
        headers: { Authorization: `Bearer ${token}` },
        maxRedirections: 0,
        connectTimeout: 10_000,
        signal: deadline,
      },
    );
    if (!response.ok) {
      if (response.status === 404 || response.status === 410) return null;
      if (response.status === 401 && token) {
        const { forgetContentDeviceRegistration } = await import("./device");
        forgetContentDeviceRegistration(server, token);
      }
      throw new ContentServerError(response.status);
    }
    if (Number(response.headers.get("content-length")) > MAX_OVERRIDE_COVER_BYTES) {
      throw new Error("Server override cover exceeds the size limit.");
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (!bytes.length || bytes.length > MAX_OVERRIDE_COVER_BYTES) {
      throw new Error("Server override cover is empty or exceeds the size limit.");
    }
    return bytes;
  }, 30, signal);
}

interface UploadWorkOverrideCoverRequest {
  server: string;
  workId: string;
  token: string;
  fileName: string;
  updatedAt: number;
  bytes: Uint8Array;
  contentType: string;
  signal?: AbortSignal;
}

async function uploadWorkOverrideCover({
  server,
  workId,
  token,
  fileName,
  updatedAt,
  bytes,
  contentType,
  signal,
}: UploadWorkOverrideCoverRequest): Promise<ServerWorkOverride> {
  if (!bytes.length || bytes.length > MAX_OVERRIDE_COVER_BYTES) {
    throw new Error("Work override cover exceeds the 10 MiB limit.");
  }
  return withContentServerLookup(async deadline => {
    const query = new URLSearchParams({ fileName, updatedAt: String(updatedAt) });
    const response = await contentServerFetch(
      `${normalizeContentServerUrl(server)}/api/v1/works/${encodeURIComponent(workId)}/override/cover?${query}`,
      {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": contentType || "application/octet-stream",
        },
        body: Uint8Array.from(bytes).buffer,
        maxRedirections: 0,
        connectTimeout: 10_000,
        signal: deadline,
      },
    );
    if (!response.ok) {
      if (response.status === 401 && token) {
        const { forgetContentDeviceRegistration } = await import("./device");
        forgetContentDeviceRegistration(server, token);
      }
      throw new ContentServerError(response.status);
    }
    return await response.json() as ServerWorkOverride;
  }, 30, signal);
}

interface MergeRemoteWorkOverrideRequest {
  server: string;
  token: string;
  workId: string;
  novelId: number;
  remote: WorkOverrideV1;
  supportCover: boolean;
  signal?: AbortSignal;
}

async function mergeRemoteWorkOverride({
  server,
  token,
  workId,
  novelId,
  remote,
  supportCover,
  signal,
}: MergeRemoteWorkOverrideRequest): Promise<{ document: WorkOverrideV1 | null; changed: boolean; coverUnavailable: boolean }> {
  const remoteCover = remote.fields.cover;
  const hasRemoteCover = typeof remoteCover?.value === "string" && isOverrideCoverFileName(remoteCover.value);
  if (!hasRemoteCover) {
    const result = await mergeNovelOverride(novelId, remote);
    return { ...result, coverUnavailable: false };
  }

  const local = await getNovelOverride(novelId);
  const localCover = local?.fields.cover;
  const localNeedsRemoteCover = !localCover
    || remoteCover.updatedAt > localCover.updatedAt
    || (localCover.value === remoteCover.value && localCover.updatedAt === remoteCover.updatedAt && await readNovelOverrideCover(novelId) === null);
  if (!localNeedsRemoteCover) {
    const result = await mergeNovelOverride(novelId, remote);
    return { ...result, coverUnavailable: false };
  }

  if (!supportCover) {
    const result = await mergeNovelOverride(novelId, withoutCoverField(remote));
    return { ...result, coverUnavailable: true };
  }

  const coverBytes = await fetchServerWorkOverrideCover(server, token, workId, signal);
  if (coverBytes === null) {
    const result = await mergeNovelOverride(novelId, withoutCoverField(remote));
    return { ...result, coverUnavailable: true };
  }
  const result = await mergeNovelOverride(novelId, remote, coverBytes);
  return { ...result, coverUnavailable: false };
}

const syncQueues = new Map<string, Promise<unknown>>();

/** One exchange per server at a time, so two passes never write the same cursor and agreement cache. */
function queued<T>(server: string, operation: () => Promise<T>): Promise<T> {
  const key = normalizeContentServerUrl(server);
  const next = (syncQueues.get(key) ?? Promise.resolve()).catch(() => undefined).then(operation)
    .finally(() => { if (syncQueues.get(key) === next) syncQueues.delete(key); });
  syncQueues.set(key, next);
  return next;
}

/**
 * Exchanges user-set work metadata with the server: reads the overrides changed there since the last
 * pass into the works this device has, then sends the local overrides the server has not seen.
 * The newer edit of each field wins on both sides.
 */
export function syncWorkOverrides(
  server: string, token: string, upload = true, assertCurrent: () => void = () => undefined, signal?: AbortSignal,
): Promise<void> {
  return queued(server, () => exchangeWorkOverrides(server, token, upload, assertCurrent, signal));
}

async function exchangeWorkOverrides(server: string, token: string, upload: boolean, assertCurrent: () => void, signal?: AbortSignal): Promise<void> {
  const capabilities = await readWorkOverrideCapabilities(server, signal);
  if (!capabilities.workOverride) return;
  assertCurrent();
  let localChanged = false;
  try {
    const cache = await readCache(server);
    for (;;) {
      const page = await contentServerRequest<ServerWorkOverridePage>(server, `/work-overrides?after=${cache.cursor}&limit=${PAGE_SIZE}`, { token, ...(signal ? { signal } : {}) });
      assertCurrent();
      for (const item of page.items) {
        const remote = parseWorkOverride(item.override);
        if (await contentWorkId(remote.identity) !== item.workId) throw new Error("Server work override identity does not match its work.");
        const novel = await findNovelBySource(remote.identity.pluginId, remote.identity.novelPath);
        // A work this device does not have reads its override when it is installed or opened.
        if (!novel || novel.sourceNovelId !== remote.identity.novelId) continue;
        const merged = await mergeRemoteWorkOverride({
          server,
          token,
          workId: item.workId,
          novelId: novel.id,
          remote,
          supportCover: capabilities.workOverrideCover,
          signal,
        });
        localChanged ||= merged.changed;
        if (!merged.coverUnavailable && fieldsKey(merged.document) === fieldsKey(remote)) {
          cache.synced[item.workId] = fieldsKey(remote);
        } else {
          delete cache.synced[item.workId];
        }
      }
      if (page.items.length > 0 && page.cursor <= cache.cursor) throw new Error("Server work override cursor did not advance.");
      cache.cursor = Math.max(cache.cursor, page.cursor);
      await writeWorkOverrideSyncCache(normalizeContentServerUrl(server), cache);
      if (!page.hasMore) break;
    }

    if (!upload) return;
    let dirty = false;
    for (const local of await listNovelOverrides()) {
      assertCurrent();
      const { identity } = local.document;
      if (local.isLocal || identity.pluginId === LOCAL_PLUGIN_ID || !identity.novelId) continue;
      const workId = await contentWorkId(identity);
      if (cache.synced[workId] === fieldsKey(local.document)) continue;
      let stored: ServerWorkOverride | null = null;
      let coverMissingOnDevice = false;
      try {
        const localCoverField = local.document.fields.cover;
        const hasLocalCover = typeof localCoverField?.value === "string" && isOverrideCoverFileName(localCoverField.value);
        if (hasLocalCover) {
          const localCover = capabilities.workOverrideCover
            ? await readNovelOverrideCover(local.novelId)
            : null;
          if (localCover) {
            stored = await uploadWorkOverrideCover({
              server,
              workId,
              token,
              fileName: localCover.fileName,
              updatedAt: localCoverField.updatedAt,
              bytes: localCover.bytes,
              contentType: localCover.contentType,
              signal,
            });
          } else {
            coverMissingOnDevice = true;
          }
        }
        const needsMetadataPut = !stored
          || Object.keys(local.document.fields).some(name => name !== "cover")
          || fieldsKey(parseWorkOverride(stored.override)) !== fieldsKey(local.document);
        if (needsMetadataPut) {
          stored = await contentServerRequest<ServerWorkOverride>(server, `/works/${workId}/override`, {
            token,
            method: "PUT",
            body: local.document,
            ...(signal ? { signal } : {}),
          });
        }
      } catch (error) {
        // The work itself is not on this server; its override stays on this device.
        if (isMissingOnServer(error)) continue;
        // One work the server refuses must not stop the rest of the sync.
        if (error instanceof ContentServerError && error.status === 400) {
          console.warn("[content-sync] the server refused a work override:", identity.pluginId, identity.novelPath);
          continue;
        }
        throw error;
      }
      const merged = parseWorkOverride(stored!.override);
      let coverUnavailable = coverMissingOnDevice;
      let applied: WorkOverrideV1 | null = local.document;
      if (fieldsKey(merged) !== fieldsKey(local.document)) {
        const reconciled = await mergeRemoteWorkOverride({
          server,
          token,
          workId,
          novelId: local.novelId,
          remote: merged,
          supportCover: capabilities.workOverrideCover,
          signal,
        });
        applied = reconciled.document;
        coverUnavailable ||= reconciled.coverUnavailable;
        localChanged ||= reconciled.changed;
      }
      if (!coverUnavailable && fieldsKey(applied) === fieldsKey(merged)) cache.synced[workId] = fieldsKey(merged);
      else delete cache.synced[workId];
      dirty = true;
    }
    if (dirty) await writeWorkOverrideSyncCache(normalizeContentServerUrl(server), cache);
  } finally {
    if (localChanged && typeof window !== "undefined") {
      window.dispatchEvent(new Event("norea-content-state-changed"));
    }
  }
}

export interface PullWorkOverrideResult {
  changed: boolean;
}

/** Reads one work's override from the server into the local work. */
export async function pullWorkOverride(
  server: string,
  token: string,
  novelId: number,
  workId: string,
  signal?: AbortSignal,
): Promise<PullWorkOverrideResult> {
  const capabilities = await readWorkOverrideCapabilities(server, signal);
  if (!capabilities.workOverride) return { changed: false };
  let stored: ServerWorkOverride;
  try {
    stored = await contentServerRequest<ServerWorkOverride>(server, `/works/${workId}/override`, { token, ...(signal ? { signal } : {}) });
  } catch (error) {
    if (isMissingOnServer(error)) return { changed: false };
    throw error;
  }
  const remote = parseWorkOverride(stored.override);
  if (await contentWorkId(remote.identity) !== workId) throw new Error("Server work override identity does not match its work.");
  const merged = await mergeRemoteWorkOverride({
    server,
    token,
    workId,
    novelId,
    remote,
    supportCover: capabilities.workOverrideCover,
    signal,
  });
  return { changed: merged.changed };
}

/** Opening a work reads its override from its content server, within the server lookup deadline. */
export async function pullWorkOverrideOnOpen(novelId: number, signal?: AbortSignal): Promise<PullWorkOverrideResult> {
  signal?.throwIfAborted();
  const settings = useContentSyncStore.getState();
  const source = await readServerNovelSource(novelId);
  const server = source?.serverUrl ?? settings.serverUrl;
  if (!server) return { changed: false };
  const novel = await getNovelById(novelId);
  if (!novel || novel.isLocal || novel.pluginId === LOCAL_PLUGIN_ID || !novel.sourceNovelId) return { changed: false };
  const workId = source?.workId ?? await contentWorkId({ pluginId: novel.pluginId, novelPath: novel.path });
  return withContentServerLookup(async deadline => {
    const token = await registerContentDevice(server, settings.deviceName, deadline);
    deadline.throwIfAborted();
    return pullWorkOverride(server, token, novelId, workId, deadline);
  }, settings.lookupTimeoutSeconds, signal);
}

/** Sends a just-edited override without waiting for the next content sync; failures wait for that sync. */
export async function pushWorkOverridesNow(signal?: AbortSignal): Promise<void> {
  const settings = useContentSyncStore.getState();
  if (!settings.serverUrl) return;
  const runController = new AbortController();
  const onExternalAbort = () => runController.abort(signal?.reason ?? requestAbortedError());
  if (signal) {
    if (signal.aborted) onExternalAbort();
    else signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  if (isSyncBackgroundExecutionSuspended()) {
    runController.abort(requestAbortedError());
  }
  const unsubscribeSuspended = subscribeSyncBackgroundExecutionSuspended((suspended) => {
    if (suspended) runController.abort(requestAbortedError());
  });
  const effectiveSignal = runController.signal;
  const endSyncRun = beginContentSyncRun();
  try {
    effectiveSignal.throwIfAborted();
    const token = await registerContentDevice(settings.serverUrl, settings.deviceName, effectiveSignal);
    await syncWorkOverrides(settings.serverUrl, token, true, undefined, effectiveSignal);
  } catch (error) {
    if (
      !isAbortError(error) &&
      !effectiveSignal.aborted &&
      !isAppActive() &&
      useContentSyncStore.getState().serverUrl === settings.serverUrl
    ) {
      const message = error instanceof Error ? error.message : String(error);
      const blocked = error instanceof ContentServerError && error.status === 403;
      recordBackgroundSyncFailure({
        kind: "content",
        serverUrl: settings.serverUrl,
        rawError: message,
        blocked,
      });
    }
    throw error;
  } finally {
    unsubscribeSuspended();
    signal?.removeEventListener("abort", onExternalAbort);
    endSyncRun();
  }
}
