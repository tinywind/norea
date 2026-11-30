import { invoke } from "@tauri-apps/api/core";
import { enqueueDesktopExecutorOperation } from "../http/desktop-fetch-queue";
import { activeScraperExecutorSignal } from "../tasks/scraper-queue";
import { redactUrlForLog, redactUrlsForLog } from "../url-log";
import { invokeDesktopNavigation } from "./desktop-navigation";
import type { SiteBrowserBounds, SiteBrowserPlatformApi } from "./types";

let pendingHideCompletion: Promise<void> = Promise.resolve();
let activeHide: Promise<void> | null = null;

function debugWindowsSiteBrowser(message: string, data?: unknown): void {
  console.debug(`[site-browser:windows] ${message}`, data);
}

function rectBounds(node: HTMLDivElement | null): SiteBrowserBounds | null {
  if (!node) return null;
  const rect = node.getBoundingClientRect();
  return {
    x: rect.left,
    y: rect.top,
    width: rect.width,
    height: rect.height,
  };
}

function invokeArgs(bounds: SiteBrowserBounds, url: string, sourceId: string): {
  url: string;
  x: number;
  y: number;
  width: number;
  height: number;
  userAgent: string | null;
  sourceId: string;
} {
  return {
    url,
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    userAgent: null,
    sourceId,
  };
}

export const windowsSiteBrowser: SiteBrowserPlatformApi = {
  name: "windows",
  boundsFor: rectBounds,
  currentOrigin: async (sourceId) =>
    await invoke<string | null>("scraper_current_origin", { sourceId }),
  currentUrl: async (sourceId) =>
    await invoke<string | null>("scraper_current_url", { sourceId }),
  setBounds: async (bounds, url, sourceId) => {
    if (!url || !sourceId) {
      debugWindowsSiteBrowser("setBounds skipped: source or url is empty", {
        bounds,
      });
      return;
    }
    await pendingHideCompletion;
    activeHide = null;
    const args = invokeArgs(bounds, url, sourceId);
    const logArgs = { ...args, url: redactUrlForLog(url) };
    debugWindowsSiteBrowser("setBounds invoke", logArgs);
    await invoke("scraper_set_bounds", args);
    debugWindowsSiteBrowser("setBounds complete", logArgs);
  },
  navigate: async (sourceId, url, options) => {
    await pendingHideCompletion;
    activeHide = null;
    const args = {
      url,
      userAgent: null,
      sourceId,
      timeoutMs: options?.timeoutMs ?? null,
    };
    const logArgs = { ...args, url: redactUrlForLog(url) };
    debugWindowsSiteBrowser("navigate invoke", logArgs);
    await invokeDesktopNavigation(args, options?.signal, (error) => {
      debugWindowsSiteBrowser(
        "navigate cancellation failed",
        redactUrlsForLog(error instanceof Error ? error.message : String(error)),
      );
    });
    debugWindowsSiteBrowser("navigate complete", logArgs);
  },
  hide: async () => {
    if (activeHide) {
      debugWindowsSiteBrowser("hide awaiting active hide");
      await activeHide;
      return;
    }
    debugWindowsSiteBrowser("hide invoke");
    const request = pendingHideCompletion.then(() =>
      enqueueDesktopExecutorOperation<void>(
        "immediate",
        async () => {
          await invoke("scraper_hide");
        },
        async () => false,
        {
          cancellable: false,
          priority: "interactive",
          ownerSignal: activeScraperExecutorSignal("immediate"),
        },
      ),
    );
    activeHide = request;
    pendingHideCompletion = request.catch(() => undefined);
    try {
      await request;
    } finally {
      if (activeHide === request) activeHide = null;
    }
    debugWindowsSiteBrowser("hide complete");
  },
};
