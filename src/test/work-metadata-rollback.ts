import { base64ToBytes, bytesToBase64 } from "../lib/base64";
import {
  notifyWorkMetadataChanges,
  parseNovelMetadata,
  workMetadataOperation,
  type NovelMetadataV1,
  type StoredNovelMetadata,
  type WorkMetadataChange,
  type WorkMetadataOperation,
  type WorkMetadataOperationResult,
} from "../lib/work-metadata";
import {
  canonicalMetadataValue,
  MAX_NOVEL_COVER_BYTES,
  safeMetadataChild,
} from "../lib/work-metadata/schema";

let publicationSnapshots: Map<string, string | null> | null = null;
let publicationChanges: Array<WorkMetadataChange | undefined> | null = null;
let publicationRollbackGuards: Map<string, () => Promise<void>> | null = null;

function notifyBufferedWorkMetadataChanges(identity?: WorkMetadataChange): void {
  if (publicationChanges) {
    publicationChanges.push(identity);
    return;
  }
  notifyWorkMetadataChanges(identity);
}

export function setWorkMetadataRollbackGuard(
  path: string,
  guard: () => Promise<void>,
): void {
  publicationRollbackGuards?.set(path, guard);
}

function hasWorkIdentity(
  value: unknown,
  expected: NovelMetadataV1["identity"],
  previousNovelPath?: string,
): boolean {
  if (!value || typeof value !== "object" || !("identity" in value)) return false;
  const identity = value.identity;
  return Boolean(
    identity &&
      typeof identity === "object" &&
      "pluginId" in identity &&
      "novelPath" in identity &&
      identity.pluginId === expected.pluginId &&
      (identity.novelPath === expected.novelPath ||
        (previousNovelPath !== undefined &&
          identity.novelPath === previousNovelPath)) &&
      "novelId" in identity &&
      identity.novelId === expected.novelId,
  );
}

async function readNovelMetadataForReplacement(
  directory: string,
  identity: NovelMetadataV1["identity"],
  previousNovelPath?: string,
): Promise<(StoredNovelMetadata & { document: unknown }) | null> {
  const { body } = await workMetadataOperation({
    operation: "read",
    path: `${directory}/novel.json`,
  });
  if (!body) return null;
  const value: unknown = JSON.parse(new TextDecoder().decode(base64ToBytes(body)));
  if (!hasWorkIdentity(value, identity, previousNovelPath)) {
    throw new Error(
      "work metadata: replacement identity does not match the existing file",
    );
  }
  return { directory, metadata: parseNovelMetadata(value), document: value };
}

export async function workMetadataOperationWithRollback(
  input: WorkMetadataOperation,
): Promise<WorkMetadataOperationResult> {
  if (input.path) {
    const segments = input.path.split("/");
    if (
      segments.length !== 4 ||
      segments[0] !== "contents" ||
      !segments.every(safeMetadataChild)
    ) {
      throw new Error("work metadata: invalid storage path");
    }
  }
  if (
    publicationSnapshots &&
    input.path &&
    (input.operation === "write" || input.operation === "remove") &&
    !publicationSnapshots.has(input.path)
  ) {
    const previous = await workMetadataOperation({
      operation: "read",
      path: input.path,
    });
    if (input.operation === "write" && previous.body === input.body) {
      return { changed: false };
    }
    publicationSnapshots.set(input.path, previous.body ?? null);
  }
  return workMetadataOperation(input);
}

export async function withWorkMetadataRollback<T>(
  run: () => Promise<T>,
  options: { preserveCoverSourcesOnRollback?: boolean } = {},
): Promise<T> {
  if (publicationSnapshots) return run();
  const snapshots = new Map<string, string | null>();
  const changes: Array<WorkMetadataChange | undefined> = [];
  publicationSnapshots = snapshots;
  publicationChanges = changes;
  publicationRollbackGuards = new Map();
  let result: T;
  try {
    result = await run();
  } catch (error) {
    const failures: unknown[] = [error];
    for (const [path, body] of [...snapshots].reverse()) {
      try {
        const current = await workMetadataOperation({ operation: "read", path });
        if ((current.body ?? null) === body) continue;
        await publicationRollbackGuards?.get(path)?.();
        await workMetadataOperation(
          body === null
            ? { operation: "remove", path }
            : { operation: "write", path, body },
        );
      } catch (restoreError) {
        failures.push(restoreError);
      }
    }
    if (
      snapshots.size &&
      (!options.preserveCoverSourcesOnRollback || failures.length > 1)
    ) {
      const { invalidateAllNovelCoverSources } = await import(
        "../lib/novel-cover-storage"
      );
      invalidateAllNovelCoverSources();
    }
    if (failures.length > 1) {
      throw new AggregateError(
        failures,
        "work metadata: publication and rollback failed",
      );
    }
    throw error;
  } finally {
    publicationSnapshots = null;
    publicationChanges = null;
    publicationRollbackGuards = null;
  }
  for (const identity of changes) notifyWorkMetadataChanges(identity);
  return result;
}

export async function writeStoredNovelMetadata(
  directory: string,
  input: NovelMetadataV1,
  notifyChanges = true,
  previousNovelPath?: string,
): Promise<void> {
  const metadata = parseNovelMetadata(input);
  const current = await readNovelMetadataForReplacement(
    directory,
    metadata.identity,
    previousNovelPath,
  );
  if (
    current &&
    JSON.stringify(canonicalMetadataValue(current.document)) ===
      JSON.stringify(canonicalMetadataValue(metadata))
  ) {
    return;
  }
  const { changed } = await workMetadataOperationWithRollback({
    operation: "write",
    path: `${directory}/novel.json`,
    body: bytesToBase64(
      new TextEncoder().encode(JSON.stringify(metadata, null, 2)),
    ),
  });
  if (notifyChanges && changed) {
    notifyBufferedWorkMetadataChanges(metadata.identity);
  }
}

export async function writeStoredNovelCover(
  directory: string,
  metadata: NovelMetadataV1,
  bytes: Uint8Array,
  notifyChanges = true,
): Promise<boolean> {
  parseNovelMetadata(metadata);
  if (!metadata.cover || !bytes.length || bytes.length > MAX_NOVEL_COVER_BYTES) {
    throw new Error("work metadata: invalid cover bytes");
  }
  const cover = await workMetadataOperationWithRollback({
    operation: "write",
    path: `${directory}/${metadata.cover.fileName}`,
    body: bytesToBase64(bytes),
  });
  const changed = Boolean(cover.changed);
  if (notifyChanges && changed) {
    const { notifyNovelCoverChangedByIdentity } = await import(
      "../lib/novel-cover-storage"
    );
    notifyNovelCoverChangedByIdentity({
      pluginId: metadata.identity.pluginId,
      path: metadata.identity.novelPath,
    });
    notifyBufferedWorkMetadataChanges(metadata.identity);
  }
  return changed;
}

export async function removeStoredNovelCover(
  directory: string,
  cover: NovelMetadataV1["cover"],
  notifyChanges = true,
  identity?: WorkMetadataChange,
): Promise<void> {
  if (cover) {
    await workMetadataOperationWithRollback({
      operation: "remove",
      path: `${directory}/${cover.fileName}`,
    });
  }
  if (notifyChanges) {
    if (identity) {
      const { notifyNovelCoverChangedByIdentity } = await import(
        "../lib/novel-cover-storage"
      );
      notifyNovelCoverChangedByIdentity({
        pluginId: identity.pluginId,
        path: identity.novelPath,
      });
    } else {
      const { invalidateAllNovelCoverSources } = await import(
        "../lib/novel-cover-storage"
      );
      invalidateAllNovelCoverSources();
    }
    notifyBufferedWorkMetadataChanges(identity);
  }
}
