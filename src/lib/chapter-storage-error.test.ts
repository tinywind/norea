import { expect, it, vi } from "vitest";
import {
  ChapterStorageError,
  DownloadQueueOwnershipConflictError,
  isDownloadQueueOwnershipConflictError,
  isTransientDatabaseContentionError,
  retryTransientDatabaseOperation,
  withChapterStorageOperation,
} from "./chapter-storage-error";

it("classifies local read failures while preserving the original cause", async () => {
  const cause = new Error("Database unavailable");
  await expect(withChapterStorageOperation("Read novel", async () => {throw cause;})).rejects.toMatchObject({code:"chapter-storage-failed", cause});
});

it("keeps cancellations and already classified storage failures intact", async () => {
  for(const error of [new DOMException("Cancelled","AbortError"), new ChapterStorageError("Read",new Error("Unreadable"))]) {
    await expect(withChapterStorageOperation("Read",async()=>{throw error;})).rejects.toBe(error);
  }
});

it.each([
  "db novel: acquire connection: pool timed out while waiting for an open connection",
  "error returned from database: (code: 5) database is locked",
  "error returned from database: (code: 6) database table is locked",
  "database is busy",
  "SQLITE_BUSY: retry later",
  "SQLITE_LOCKED: table busy",
])("recognizes transient SQLite contention errors: %s", (message) => {
  const raw = new Error(message);
  expect(isTransientDatabaseContentionError(raw)).toBe(true);
  expect(isTransientDatabaseContentionError(new ChapterStorageError("Read chapter novel", raw))).toBe(true);
  expect(isTransientDatabaseContentionError(`Chapter storage failed during Read chapter novel: ${message}`)).toBe(true);
});

it.each([
  "Database unavailable",
  "No space left on device (os error 28)",
  "error returned from database: (code: 13) database or disk is full",
  "database disk image is malformed",
  "SQLITE_IOERR: disk I/O error",
  "SQLITE_CORRUPT: page invalid",
  "SQLITE_READONLY: attempt to write a readonly database",
  "Permission denied (os error 13)",
  "Input/output error (os error 5)",
  "pool timed out while disk is full (SQLITE_FULL)",
])("never treats genuine storage or IO errors as transient contention: %s", (message) => {
  const raw = new Error(message);
  expect(isTransientDatabaseContentionError(raw)).toBe(false);
  expect(isTransientDatabaseContentionError(new ChapterStorageError("Write chapter", raw))).toBe(false);
});

it("retries transient SQLite pool timeout and busy errors with bounded backoff until recovery", async () => {
  const access = vi
    .fn<() => Promise<string>>()
    .mockRejectedValueOnce(new Error("db novel: acquire connection: pool timed out while waiting for an open connection"))
    .mockRejectedValueOnce(new Error("error returned from database: (code: 5) database is locked"))
    .mockResolvedValueOnce("recovered");

  const result = await withChapterStorageOperation("Read chapter novel", access, {
    baseDelayMs: 0,
    maxRetries: 3,
  });

  expect(result).toBe("recovered");
  expect(access).toHaveBeenCalledTimes(3);
});

it("stops retrying transient contention after maxRetries and wraps the final cause", async () => {
  const finalError = new Error("db novel: acquire connection: pool timed out while waiting for an open connection");
  const access = vi.fn<() => Promise<string>>().mockRejectedValue(finalError);

  await expect(
    withChapterStorageOperation("Read chapter novel", access, {
      baseDelayMs: 0,
      maxRetries: 2,
    }),
  ).rejects.toMatchObject({
    code: "chapter-storage-failed",
    operation: "Read chapter novel",
    cause: finalError,
  });
  expect(access).toHaveBeenCalledTimes(3);
});

it("does not retry fatal storage errors", async () => {
  const diskFull = new Error("No space left on device (os error 28)");
  const access = vi.fn<() => Promise<string>>().mockRejectedValue(diskFull);

  await expect(
    withChapterStorageOperation("Save chapter", access, { baseDelayMs: 0, maxRetries: 3 }),
  ).rejects.toMatchObject({ code: "chapter-storage-failed", cause: diskFull });
  expect(access).toHaveBeenCalledTimes(1);
});

it("aborts transient retry backoff immediately when cancelled", async () => {
  const controller = new AbortController();
  const access = vi.fn<() => Promise<string>>().mockRejectedValue(
    new Error("pool timed out while waiting for an open connection"),
  );

  const pending = retryTransientDatabaseOperation(access, {
    signal: controller.signal,
    baseDelayMs: 60_000,
    maxRetries: 3,
  });
  await vi.waitFor(() => expect(access).toHaveBeenCalledTimes(1));
  controller.abort(new DOMException("Cancelled", "AbortError"));

  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(access).toHaveBeenCalledTimes(1);
});

it("recognizes VPN download ownership conflicts and never wraps them as ChapterStorageError", async () => {
  const raw = new Error(
    "download queue: upsert job: encountered unexpected or invalid data: ordinary enqueue cannot overwrite VPN download ownership",
  );
  const typed = new DownloadQueueOwnershipConflictError(raw);
  const wrapped = new ChapterStorageError("queue chapter downloads", raw);

  expect(isDownloadQueueOwnershipConflictError(raw)).toBe(true);
  expect(isDownloadQueueOwnershipConflictError(typed)).toBe(true);
  expect(isDownloadQueueOwnershipConflictError(wrapped)).toBe(true);
  expect(isDownloadQueueOwnershipConflictError(new Error("No space left on device"))).toBe(false);

  await expect(
    withChapterStorageOperation("queue chapter downloads", async () => {
      throw raw;
    }),
  ).rejects.toBe(raw);
  await expect(
    withChapterStorageOperation("queue chapter downloads", async () => {
      throw typed;
    }),
  ).rejects.toBe(typed);
});
