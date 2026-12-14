import { isAbortError, throwIfAborted } from "./abort";
import { describeError } from "./errors";

const DEFAULT_TRANSIENT_DB_MAX_RETRIES = 3;
const DEFAULT_TRANSIENT_DB_BASE_DELAY_MS = 150;

const TRANSIENT_DATABASE_CONTENTION =
  /(?:pool timed out|database (?:table )?is (?:locked|busy)|SQLITE_(?:BUSY|LOCKED)|code:\s*(?:5|6)\b)/i;

const FATAL_STORAGE_IO_FAILURE =
  /\b(?:no space left on device|disk (?:i\/o error|is full)|input\/output error|permission denied|database or disk is full|database disk image is malformed|SQLITE_(?:FULL|IOERR|CORRUPT|READONLY|CANTOPEN)|read-only file system|os error (?:5|13|28|30)|storage (?:root|folder) (?:is )?(?:unavailable|not available))\b/i;

const DOWNLOAD_QUEUE_OWNERSHIP_CONFLICT =
  /ordinary enqueue cannot overwrite VPN download ownership/i;

export class DownloadQueueOwnershipConflictError extends Error {
  readonly code = "download-queue-ownership-conflict" as const;

  constructor(readonly cause?: unknown) {
    super(
      cause !== undefined
        ? describeError(cause)
        : "ordinary enqueue cannot overwrite VPN download ownership",
    );
    this.name = "DownloadQueueOwnershipConflictError";
  }
}

export class ChapterStorageError extends Error {
  readonly code = "chapter-storage-failed" as const;

  constructor(readonly operation: string, readonly cause: unknown) {
    super(`Chapter storage failed during ${operation}: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "ChapterStorageError";
  }
}

function collectErrorMessages(error: unknown): string[] {
  const messages: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    const message = describeError(current);
    if (message) messages.push(message);
    current = current instanceof Error ? current.cause : undefined;
  }
  return messages;
}

/**
 * Recognizes transient SQLite pool acquire timeouts and busy/locked contention
 * across wrapped error chains while excluding genuine disk, permission, or corruption errors.
 */
export function isTransientDatabaseContentionError(error: unknown): boolean {
  const messages = collectErrorMessages(error);
  if (messages.length === 0) return false;
  if (messages.some((message) => FATAL_STORAGE_IO_FAILURE.test(message))) {
    return false;
  }
  return messages.some((message) => TRANSIENT_DATABASE_CONTENTION.test(message));
}

/**
 * Recognizes queue ownership conflicts where an ordinary enqueue collided with
 * an existing VPN-owned chapter row. This is not a storage outage.
 */
export function isDownloadQueueOwnershipConflictError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    if (
      typeof current === "object" &&
      "code" in current &&
      (current as { code?: unknown }).code === "download-queue-ownership-conflict"
    ) {
      return true;
    }
    if (DOWNLOAD_QUEUE_OWNERSHIP_CONFLICT.test(describeError(current))) {
      return true;
    }
    current = current instanceof Error ? current.cause : undefined;
  }
  return false;
}

function sleepWithAbort(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(
      signal.reason instanceof Error
        ? signal.reason
        : new DOMException("The operation was aborted.", "AbortError"),
    );
  }
  if (delayMs <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        signal?.reason instanceof Error
          ? signal.reason
          : new DOMException("The operation was aborted.", "AbortError"),
      );
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface TransientDatabaseRetryOptions {
  signal?: AbortSignal;
  maxRetries?: number;
  baseDelayMs?: number;
}

/**
 * Waits with bounded exponential backoff if `error` is a retryable transient SQLite contention
 * failure and retry budget remains; returns false when the caller should rethrow `error`.
 */
export function waitForTransientDatabaseRetry(
  error: unknown,
  attempt: number,
  options: TransientDatabaseRetryOptions = {},
): Promise<boolean> {
  const maxRetries = Math.max(0, Math.floor(options.maxRetries ?? DEFAULT_TRANSIENT_DB_MAX_RETRIES));
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? DEFAULT_TRANSIENT_DB_BASE_DELAY_MS);
  if (
    isAbortError(error) ||
    options.signal?.aborted ||
    !isTransientDatabaseContentionError(error) ||
    attempt >= maxRetries
  ) {
    return Promise.resolve(false);
  }
  return sleepWithAbort(baseDelayMs * 2 ** attempt, options.signal).then(() => true);
}

/** Retries transient SQLite pool/lock contention with bounded exponential backoff. */
export async function retryTransientDatabaseOperation<T>(
  access: () => Promise<T>,
  options: TransientDatabaseRetryOptions = {},
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    throwIfAborted(options.signal, "The operation was aborted.");
    try {
      return await access();
    } catch (error) {
      if (!(await waitForTransientDatabaseRetry(error, attempt, options))) {
        throw error;
      }
    }
  }
}

/** Adds local storage context without changing cancellation or an existing storage cause. */
export async function withChapterStorageOperation<T>(
  operation: string,
  access: () => Promise<T>,
  options?: TransientDatabaseRetryOptions,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    if (options?.signal) {
      throwIfAborted(options.signal, "The operation was aborted.");
    }
    try {
      return await access();
    } catch (error) {
      if (await waitForTransientDatabaseRetry(error, attempt, options)) {
        continue;
      }
      if (
        isAbortError(error) ||
        isChapterStorageError(error) ||
        isDownloadQueueOwnershipConflictError(error)
      ) {
        throw error;
      }
      throw new ChapterStorageError(operation, error);
    }
  }
}

export function isChapterStorageError(value: unknown): value is ChapterStorageError {
  return value !== null && typeof value === "object"
    && "code" in value && value.code === "chapter-storage-failed";
}
