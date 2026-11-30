import { invoke } from "@tauri-apps/api/core";
import { REQUEST_CANCELLED_ERROR, requestAbortedError } from "../abort";
import { cancelAndroidScraperExecutor } from "../android-scraper";
import { type ScraperExecutorId } from "../tasks/scraper-queue";
import { isAndroidRuntime } from "../tauri-runtime";
import {
  beginDesktopFetchCancellation,
  enqueueDesktopExecutorOperation,
  enqueueDesktopFetch,
} from "./desktop-fetch-queue";
import { getConfiguredSourceRequestTimeoutMs } from "./request-timeout";
import {
  type FetchInitWire,
  type FetchResultWire,
  type PluginFetchPriority,
} from "./types";

function headerUserAgent(
  headers: Record<string, string> | undefined,
): string | null {
  if (!headers) return null;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === "user-agent") {
      const trimmed = value.trim();
      return trimmed === "" ? null : trimmed;
    }
  }
  return null;
}

export function scraperUserAgent(
  headers: Record<string, string> | undefined,
): string | null {
  return headerUserAgent(headers);
}

export function requestTimeoutMs(timeoutMs: number | undefined): number {
  const numeric =
    typeof timeoutMs === "number"
      ? timeoutMs
      : getConfiguredSourceRequestTimeoutMs();
  if (!Number.isFinite(numeric)) return getConfiguredSourceRequestTimeoutMs();
  return Math.max(1, Math.round(numeric));
}

export async function awaitScraperInvoke<T>(
  request: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) return request;
  if (signal.aborted) throw requestAbortedError();
  let abortListener: (() => void) | undefined;
  const abort = new Promise<never>((_resolve, reject) => {
    abortListener = () => {
      reject(requestAbortedError());
    };
    signal.addEventListener("abort", abortListener, { once: true });
    if (signal.aborted) abortListener();
  });
  try {
    return await Promise.race([request, abort]);
  } finally {
    if (abortListener) signal.removeEventListener("abort", abortListener);
    request.catch(() => undefined);
  }
}

export async function cancelScraperExecutor(
  executor: ScraperExecutorId,
  message: string = REQUEST_CANCELLED_ERROR,
  onError?: (error: unknown) => void,
): Promise<boolean> {
  if (isAndroidRuntime()) {
    return cancelAndroidScraperExecutor(message, executor);
  }
  const finishCancellation = beginDesktopFetchCancellation(executor);
  try {
    return await invoke<boolean>("scraper_cancel_executor", {
      message,
      queue: executor,
    });
  } catch (error) {
    onError?.(error);
    console.warn("[plugin-fetch] cancel failed", {
      error,
      scraperExecutor: executor,
    });
    return false;
  } finally {
    finishCancellation();
  }
}

interface DesktopWebviewFetchRequest {
  readonly url: string;
  readonly init: FetchInitWire;
  readonly contextUrl: string | null;
  readonly userAgent: string | null;
  readonly sourceId: string | undefined;
  readonly scraperExecutor: ScraperExecutorId;
  readonly timeoutMs: number;
  readonly signal: AbortSignal | undefined;
  readonly ownerSignal?: AbortSignal;
  readonly priority?: PluginFetchPriority;
}

export async function desktopWebviewFetch({
  url,
  init,
  contextUrl,
  userAgent,
  sourceId,
  scraperExecutor,
  timeoutMs,
  signal,
  priority,
  ownerSignal,
}: DesktopWebviewFetchRequest): Promise<FetchResultWire> {
  if (signal?.aborted) {
    throw requestAbortedError();
  }

  return enqueueDesktopFetch(
    scraperExecutor,
    priority,
    signal,
    () =>
      invoke<FetchResultWire>("webview_fetch", {
        url,
        init,
        contextUrl,
        userAgent,
        queue: scraperExecutor,
        ...(sourceId ? { sourceId } : {}),
        timeoutMs,
      }),
    () => cancelScraperExecutor(scraperExecutor),
    ownerSignal,
  );
}

interface DesktopWebviewExtractRequest {
  readonly url: string;
  readonly beforeScript: string | null;
  readonly timeoutMs: number;
  readonly userAgent: string | null;
  readonly sourceId: string | undefined;
  readonly scraperExecutor: ScraperExecutorId;
  readonly signal: AbortSignal | undefined;
  readonly ownerSignal?: AbortSignal;
  readonly captureResources: boolean;
  readonly chapterNavigationScript?: string;
}

export async function desktopWebviewExtract({
  url,
  beforeScript,
  timeoutMs,
  userAgent,
  sourceId,
  scraperExecutor,
  signal,
  ownerSignal,
  captureResources,
  chapterNavigationScript,
}: DesktopWebviewExtractRequest): Promise<string> {
  if (signal?.aborted) {
    throw requestAbortedError();
  }

  return enqueueDesktopExecutorOperation<string>(
    scraperExecutor,
    () =>
      invoke<string>("webview_extract", {
        url,
        beforeScript,
        timeoutMs,
        userAgent,
        queue: scraperExecutor,
        ...(sourceId ? { sourceId } : {}),
        ...(captureResources ? { captureResources: true } : {}),
        ...(chapterNavigationScript ? { chapterNavigationScript } : {}),
      }),
    () => cancelScraperExecutor(scraperExecutor),
    {
      ownerSignal: ownerSignal ?? signal,
      priority: "normal",
      signal,
    },
  );
}
