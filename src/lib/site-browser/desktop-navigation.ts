import { invoke } from "@tauri-apps/api/core";
import { enqueueDesktopExecutorOperation } from "../http/desktop-fetch-queue";
import { cancelScraperExecutor } from "../http/scraper-transport";
import { activeScraperExecutorSignal } from "../tasks/scraper-queue";

export interface DesktopNavigationArgs {
  url: string;
  userAgent: string | null;
  sourceId: string;
  timeoutMs: number | null;
}

export async function invokeDesktopNavigation(
  args: DesktopNavigationArgs,
  signal?: AbortSignal,
  onCancellationError?: (error: unknown) => void,
): Promise<void> {
  return enqueueDesktopExecutorOperation<void>(
    "immediate",
    () => invoke<void>("scraper_navigate", { ...args }),
    () => cancelScraperExecutor("immediate", undefined, onCancellationError),
    {
      priority: "interactive",
      signal,
      ownerSignal: activeScraperExecutorSignal("immediate") ?? signal,
    },
  );
}
