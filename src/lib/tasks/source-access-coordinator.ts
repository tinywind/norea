import { getChapterById } from "../../db/queries/chapter";
import { getNovelById, listLibraryNovelPage } from "../../db/queries/novel";
import { normalizeChapterContentType } from "../chapter-content";
import { subscribePluginVpnRouteChanges } from "../plugin-vpn";
import { getPluginBaseUrl } from "../plugins/base-url";
import { validateChapterAcquisitionPlan } from "../plugins/chapter-acquisition";
import { subscribePluginInputChanges } from "../plugins/inputs";
import { pluginManager } from "../plugins/manager";
import {
  isSourceAccessRequiredError,
  sourceAccessScopeKey,
} from "../plugins/source-access";
import { SourceAccessErrorCodes, type Plugin } from "../plugins/types";
import { isTauriRuntime } from "../tauri-runtime";
import {
  useSiteBrowserStore,
  type SiteBrowserOutcome,
} from "../../store/site-browser";
import { downloadRecovery } from "./download-recovery";
import { enqueueSourceAccessBrowserTask } from "./source-tasks";
import { normalizedSourceAccessUrl } from "./source-access-gate";
import {
  taskScheduler,
  type SourceAccessBlock,
  type TaskSnapshot,
} from "./scheduler";

export const SOURCE_ACCESS_STORAGE_KEY = "source-access-blocks";
const SOURCE_ACCESS_STORAGE_VERSION = 1;

interface SourceAccessStorage {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
}

interface SourceAccessPersistenceScheduler {
  getSnapshot: () => Pick<TaskSnapshot, "sourceAccessBlocks">;
  hydrateSourceAccessBlocks: (blocks: Iterable<SourceAccessBlock>) => void;
  subscribe: (listener: () => void) => () => void;
}

interface SourceAccessOutcomeScheduler {
  beginSourceAccessVerification: (scopeKey: string, options?: { clearIfIdle?: boolean }) => boolean;
  getSnapshot: () => Pick<TaskSnapshot, "sourceAccessBlocks">;
  keepSourceAccessBlocked: (scopeKey: string) => boolean;
}

interface OpenSourceAccessBrowserOptions {
  isRequestCurrent?: () => boolean;
  sourceName: string;
  title: string;
}

interface PersistedSourceAccessState {
  blocks: SourceAccessBlock[];
  version: typeof SOURCE_ACCESS_STORAGE_VERSION;
}

function sourceAccessStorage(): SourceAccessStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function challengeUrlForPersistence(value: string): {
  redacted: boolean;
  url: string;
} {
  const url = new URL(value);
  return {
    redacted:
      url.pathname !== "/" || url.search !== "" || url.hash !== "",
    url: url.origin,
  };
}

const PERSISTED_ORIGIN_TASK_KEY_PATTERN =
  /^(chapter\.download|novel):([a-z0-9]+(?:-[a-z0-9]+)*):([1-9]\d*)$/;

function persistedOriginTaskKey(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const key = value.trim();
  return PERSISTED_ORIGIN_TASK_KEY_PATTERN.test(key) ? key : undefined;
}

function isOriginRootUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.pathname === "/" && url.search === "" && url.hash === "";
  } catch {
    return false;
  }
}

function acceptSameScopeSubpageUrl(
  candidate: string | null | undefined,
  block: Pick<SourceAccessBlock, "scopeKey" | "sourceId">,
): string | null {
  if (!candidate) return null;
  const normalized = normalizedSourceAccessUrl(
    candidate,
    block.scopeKey,
    block.sourceId,
  );
  if (!normalized || isOriginRootUrl(normalized)) return null;
  return normalized;
}

function resolvePluginPathUrl(
  plugin: Pick<Plugin, "id" | "getBaseUrl"> & Partial<Pick<Plugin, "resolveUrl">>,
  path: string,
  isNovel: boolean,
): string | null {
  const candidates: string[] = [];
  if (plugin.resolveUrl) {
    try {
      const resolved = plugin.resolveUrl(path, isNovel);
      if (resolved) candidates.push(resolved);
    } catch {
      // Fall back to resolving the raw path against the plugin base URL.
    }
  }
  candidates.push(path);
  let baseUrl: string;
  try {
    baseUrl = getPluginBaseUrl(plugin);
  } catch {
    return null;
  }
  for (const candidate of candidates) {
    try {
      return new URL(candidate).href;
    } catch {
      try {
        return new URL(candidate, baseUrl).href;
      } catch {
        continue;
      }
    }
  }
  return null;
}

/**
 * Rebuilds a real work/chapter verification URL for a persisted block whose
 * challenge URL was redacted to the site origin and has no queued tasks.
 */
export async function resolveRedactedSourceAccessFallbackUrl(
  block: SourceAccessBlock,
): Promise<string | null> {
  if (!block.challengeUrlRedacted || block.rangeId !== undefined || !isTauriRuntime()) {
    return null;
  }
  try {
    let plugin = pluginManager.getPlugin(block.sourceId);
    if (!plugin) {
      await pluginManager.loadInstalledFromDb();
      plugin = pluginManager.getPlugin(block.sourceId);
    }
    if (!plugin) return null;

    const originMatch = block.originTaskKey
      ? PERSISTED_ORIGIN_TASK_KEY_PATTERN.exec(block.originTaskKey)
      : null;
    if (originMatch && originMatch[2] === block.sourceId) {
      const targetId = Number(originMatch[3]);
      if (originMatch[1] === "chapter.download") {
        const chapter = await getChapterById(targetId, "committed");
        if (chapter && !chapter.path.startsWith("norea-folder:")) {
          let chapterUrl: string | null = null;
          if (typeof plugin.getChapterAcquisitionPlan === "function") {
            try {
              const plan = validateChapterAcquisitionPlan(
                plugin.getChapterAcquisitionPlan(
                  chapter.path,
                  normalizeChapterContentType(
                    chapter.sourceContentType ?? chapter.contentType,
                  ),
                ),
              );
              if (plan.type === "page") chapterUrl = plan.url;
            } catch {
              // Fall back to resolving chapter.path below.
            }
          }
          const accepted = acceptSameScopeSubpageUrl(
            chapterUrl ?? resolvePluginPathUrl(plugin, chapter.path, false),
            block,
          );
          if (accepted) return accepted;
        }
      } else if (originMatch[1] === "novel") {
        const novel = await getNovelById(targetId, "committed");
        if (novel && !novel.isLocal && !novel.path.startsWith("norea-folder:")) {
          const accepted = acceptSameScopeSubpageUrl(
            resolvePluginPathUrl(plugin, novel.path, true),
            block,
          );
          if (accepted) return accepted;
        }
      }
    }

    const page = await listLibraryNovelPage(
      { sourceId: block.sourceId, limit: 5, sortOrder: "lastUpdatedDesc" },
      "committed",
    );
    for (const novel of page.novels) {
      if (novel.isLocal || novel.path.startsWith("norea-folder:")) continue;
      const accepted = acceptSameScopeSubpageUrl(
        resolvePluginPathUrl(plugin, novel.path, true),
        block,
      );
      if (accepted) return accepted;
    }
  } catch {
    return null;
  }
  return null;
}

function persistedSourceAccessBlock(value: unknown): SourceAccessBlock | null {
  if (value === null || typeof value !== "object") return null;
  const block = value as Record<string, unknown>;
  const scopeKey = typeof block.scopeKey === "string" ? block.scopeKey.trim() : "";
  const sourceId = typeof block.sourceId === "string" ? block.sourceId.trim() : "";
  const rangeId = typeof block.rangeId === "string" ? block.rangeId : undefined;
  const workerGeneration = typeof block.workerGeneration === "number" ? block.workerGeneration : undefined;
  if (block.rangeId !== undefined && (!rangeId || !Number.isSafeInteger(workerGeneration) || workerGeneration! <= 0)) return null;
  const revision =
    typeof block.revision === "number" ? Math.floor(block.revision) : 0;
  const detectedAt =
    typeof block.detectedAt === "number" ? block.detectedAt : Number.NaN;
  const accessError = {
    challenge: block.challenge,
    code: SourceAccessErrorCodes.SourceAccessRequired,
  };
  if (
    !scopeKey ||
    !sourceId ||
    !Number.isFinite(detectedAt) ||
    !Number.isFinite(revision) ||
    revision <= 0 ||
    !isSourceAccessRequiredError(accessError)
  ) {
    return null;
  }
  const challenge = accessError.challenge;

  try {
    if (sourceAccessScopeKey(challenge.url, sourceId, rangeId) !== scopeKey) return null;
  } catch {
    return null;
  }

  const persistedChallengeUrl = challengeUrlForPersistence(challenge.url);
  const challengeUrlRedacted =
    block.challengeUrlRedacted === true || persistedChallengeUrl.redacted;
  const originTaskKey = persistedOriginTaskKey(block.originTaskKey);
  return {
    ...(rangeId ? { rangeId, workerGeneration } : {}),
    challenge: {
      kind: challenge.kind,
      url: persistedChallengeUrl.url,
    },
    ...(challengeUrlRedacted ? { challengeUrlRedacted: true } : {}),
    detectedAt,
    ...(originTaskKey ? { originTaskKey } : {}),
    revision,
    scopeKey,
    sourceId,
    verificationRequested: false,
  };
}

function normalizedSourceAccessBlocks(value: unknown): SourceAccessBlock[] {
  if (!Array.isArray(value)) return [];
  const blocksByScope = new Map<string, SourceAccessBlock>();
  for (const candidate of value) {
    const block = persistedSourceAccessBlock(candidate);
    if (!block) continue;
    const current = blocksByScope.get(block.scopeKey);
    if (!current || block.revision >= current.revision) {
      blocksByScope.set(block.scopeKey, block);
    }
  }
  return [...blocksByScope.values()].sort(
    (left, right) => left.detectedAt - right.detectedAt,
  );
}

function serializedSourceAccessState(blocks: unknown): string {
  const state: PersistedSourceAccessState = {
    blocks: normalizedSourceAccessBlocks(blocks),
    version: SOURCE_ACCESS_STORAGE_VERSION,
  };
  return JSON.stringify(state);
}

export function loadPersistedSourceAccessBlocks(
  storage: SourceAccessStorage | null = sourceAccessStorage(),
): SourceAccessBlock[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(SOURCE_ACCESS_STORAGE_KEY);
    if (!raw) return [];
    const value: unknown = JSON.parse(raw);
    if (value === null || typeof value !== "object") return [];
    const state = value as Record<string, unknown>;
    if (state.version !== SOURCE_ACCESS_STORAGE_VERSION) return [];
    return normalizedSourceAccessBlocks(state.blocks);
  } catch {
    return [];
  }
}

export function startSourceAccessPersistence(
  scheduler: SourceAccessPersistenceScheduler = taskScheduler,
  storage: SourceAccessStorage | null = sourceAccessStorage(),
): () => void {
  scheduler.hydrateSourceAccessBlocks(loadPersistedSourceAccessBlocks(storage));
  let previous = "";
  const persist = () => {
    if (!storage) return;
    const serialized = serializedSourceAccessState(
      scheduler.getSnapshot().sourceAccessBlocks,
    );
    if (serialized === previous) return;
    try {
      storage.setItem(SOURCE_ACCESS_STORAGE_KEY, serialized);
      previous = serialized;
    } catch {
      // Source access still remains enforced in memory when storage is unavailable.
    }
  };
  persist();
  return scheduler.subscribe(persist);
}

let stopSourceAccessPersistence: (() => void) | null = null;
let stopPluginOriginListeners: (() => void) | null = null;

function closeBrowserForClearedBlocks(
  clearedBlocks: readonly SourceAccessBlock[],
): void {
  if (clearedBlocks.length === 0) return;
  const browser = useSiteBrowserStore.getState();
  if (
    !browser.visible ||
    !browser.taskId ||
    browser.context?.mode !== "source-access"
  ) {
    return;
  }
  const { scopeKey, revision } = browser.context;
  if (
    clearedBlocks.some(
      (block) => block.scopeKey === scopeKey && block.revision === revision,
    )
  ) {
    taskScheduler.cancel(browser.taskId);
    if (useSiteBrowserStore.getState().taskId === browser.taskId) {
      browser.hide();
    }
  }
}

/**
 * Clears stale old-origin source-access blocks and download-recovery holds for
 * `plugin` whenever its current Base URL origin differs from persisted state.
 */
export function reconcilePluginSourceOrigin(
  plugin: Pick<Plugin, "id" | "getBaseUrl">,
): { clearedBlocks: number; releasedRecoveryEpisodes: number } {
  let currentBaseUrl: string;
  try {
    currentBaseUrl = getPluginBaseUrl(plugin);
  } catch {
    return { clearedBlocks: 0, releasedRecoveryEpisodes: 0 };
  }

  const clearedBlocks = taskScheduler.reconcileSourceOrigin(
    plugin.id,
    currentBaseUrl,
  );
  closeBrowserForClearedBlocks(clearedBlocks);

  let releasedRecoveryEpisodes = 0;
  try {
    releasedRecoveryEpisodes = downloadRecovery.reconcileSourceOrigin(
      plugin.id,
      currentBaseUrl,
    );
  } catch (error) {
    console.warn(
      `[source-access] failed to reconcile download recovery for '${plugin.id}':`,
      error,
    );
  }

  if (releasedRecoveryEpisodes > 0) {
    taskScheduler.clearSourceDownloadFailureStop(plugin.id);
  }

  return {
    clearedBlocks: clearedBlocks.length,
    releasedRecoveryEpisodes,
  };
}

/**
 * Reconciles persisted blocks and recovery episodes for installed plugins without
 * eagerly compiling lazy plugins that have no active block or recovery episode.
 */
export function reconcileInstalledPluginSourceOrigins(
  plugins: Iterable<Pick<Plugin, "id" | "getBaseUrl">>,
): void {
  const candidateSourceIds = new Set<string>();
  for (const block of taskScheduler.getSnapshot().sourceAccessBlocks) {
    candidateSourceIds.add(block.sourceId);
  }
  try {
    for (const episode of downloadRecovery.getSnapshot()) {
      candidateSourceIds.add(episode.sourceId);
    }
  } catch {
    // Recovery storage errors should not prevent source-access reconciliation.
  }
  if (candidateSourceIds.size === 0) return;

  for (const plugin of plugins) {
    if (!candidateSourceIds.has(plugin.id)) continue;
    reconcilePluginSourceOrigin(plugin);
  }
}

/**
 * Clears stale ordinary source-access blocks when the foreground browsing VPN
 * route switches to a different profile or toggles between VPN and direct access.
 */
export function reconcilePluginVpnRouteChange(): number {
  const cleared = taskScheduler.clearOrdinarySourceAccessBlocks(
    "plugin VPN route changed",
  );
  closeBrowserForClearedBlocks(cleared);
  return cleared.length;
}

export function initializeSourceAccessCoordinator(): void {
  if (stopSourceAccessPersistence) return;
  stopSourceAccessPersistence = startSourceAccessPersistence();
  const stopInputChanges = subscribePluginInputChanges((pluginId) => {
    const plugin = pluginManager.getPlugin(pluginId);
    if (plugin) reconcilePluginSourceOrigin(plugin);
  });
  const stopPluginsLoaded = pluginManager.subscribePluginsLoaded((plugins) => {
    reconcileInstalledPluginSourceOrigins(plugins);
  });
  const stopVpnRouteChanges = subscribePluginVpnRouteChanges(() => {
    reconcilePluginVpnRouteChange();
  });
  stopPluginOriginListeners = () => {
    stopInputChanges();
    stopPluginsLoaded();
    stopVpnRouteChanges();
  };
  reconcileInstalledPluginSourceOrigins(pluginManager.list());
}

/** Test hook to tear down coordinator listeners when needed. */
export function resetSourceAccessCoordinatorForTests(): void {
  stopSourceAccessPersistence?.();
  stopSourceAccessPersistence = null;
  stopPluginOriginListeners?.();
  stopPluginOriginListeners = null;
}

function currentSourceAccessBlock(
  scheduler: Pick<SourceAccessOutcomeScheduler, "getSnapshot">,
  block: SourceAccessBlock,
): SourceAccessBlock | null {
  return (
    scheduler
      .getSnapshot()
      .sourceAccessBlocks.find(
        (candidate) =>
          candidate.scopeKey === block.scopeKey &&
          candidate.revision === block.revision,
      ) ?? null
  );
}

export function applySourceAccessBrowserOutcome(
  scheduler: SourceAccessOutcomeScheduler,
  block: SourceAccessBlock,
  outcome: SiteBrowserOutcome,
): boolean {
  const current = currentSourceAccessBlock(scheduler, block);
  if (!current) return false;
  if (outcome === "keep-paused") {
    return scheduler.keepSourceAccessBlocked(block.scopeKey);
  }
  if (current.verificationRequested || current.verificationTaskId) return true;
  return scheduler.beginSourceAccessVerification(block.scopeKey, { clearIfIdle: true });
}

let activeSourceAccessBrowserTaskId: string | null = null;
let activeSourceAccessBrowserCompletion: Promise<unknown> | null = null;
let sourceAccessBrowserOpening = false;

export function cancelSourceAccessWait(
  scopeKey: string,
  revision: number,
): boolean {
  return taskScheduler.batch(() => {
    if (!taskScheduler.cancelSourceAccessBlock(scopeKey, revision)) return false;
    const browser = useSiteBrowserStore.getState();
    if (
      browser.visible &&
      browser.taskId &&
      browser.context?.mode === "source-access" &&
      browser.context.scopeKey === scopeKey &&
      browser.context.revision === revision
    ) {
      taskScheduler.cancel(browser.taskId);
      if (useSiteBrowserStore.getState().taskId === browser.taskId) browser.hide();
    }
    return true;
  });
}

export async function openSourceAccessBrowser(
  block: SourceAccessBlock,
  options: OpenSourceAccessBrowserOptions,
): Promise<boolean> {
  if (options.isRequestCurrent?.() === false || sourceAccessBrowserOpening || !currentSourceAccessBlock(taskScheduler, block)) return false;
  const browser = useSiteBrowserStore.getState();
  if (browser.visible && browser.sourceId === block.sourceId &&
      browser.context?.mode === "source-access" && browser.context.scopeKey === block.scopeKey &&
      browser.context.revision === block.revision) return true;

  sourceAccessBrowserOpening = true;
  try {
    const previousCompletion = activeSourceAccessBrowserCompletion;
    if (browser.visible) {
      if (browser.taskId && browser.context?.mode === "source-access") {
        browser.complete(browser.taskId, browser.context.revision, "keep-paused");
      } else {
        if (browser.taskId) taskScheduler.cancel(browser.taskId);
        browser.hide();
      }
    }
    if (previousCompletion) await previousCompletion;
    if (options.isRequestCurrent?.() === false || !taskScheduler.canOpenSourceAccessBrowser(block.scopeKey)) return false;
    const target = await taskScheduler.resolveSourceAccessBrowserUrl(
      block.scopeKey,
      block.revision,
    );
    const current = target
      ? taskScheduler
          .getSnapshot()
          .sourceAccessBlocks.find(
            (candidate) =>
              candidate.scopeKey === target.scopeKey &&
              candidate.revision === target.revision,
          )
      : undefined;
    if (
      options.isRequestCurrent?.() === false ||
      !target ||
      !current ||
      activeSourceAccessBrowserTaskId ||
      useSiteBrowserStore.getState().visible ||
      !taskScheduler.canOpenSourceAccessBrowser(target.scopeKey)
    ) {
      return false;
    }

    let browserUrl = target.url;
    let activeBlock = current;
    if (current.challengeUrlRedacted && isOriginRootUrl(browserUrl)) {
      const fallbackUrl = await resolveRedactedSourceAccessFallbackUrl(current);
      const latestCurrent = taskScheduler
        .getSnapshot()
        .sourceAccessBlocks.find(
          (candidate) =>
            candidate.scopeKey === target.scopeKey &&
            candidate.revision === target.revision,
        );
      if (
        options.isRequestCurrent?.() === false ||
        !latestCurrent ||
        activeSourceAccessBrowserTaskId ||
        useSiteBrowserStore.getState().visible ||
        !taskScheduler.canOpenSourceAccessBrowser(target.scopeKey)
      ) {
        return false;
      }
      activeBlock = latestCurrent;
      if (fallbackUrl) browserUrl = fallbackUrl;
    }

    const resolvedBlock: SourceAccessBlock = {
      ...activeBlock,
      challenge: { ...activeBlock.challenge, url: browserUrl },
    };
    const sourceId = target.sourceId;
    const sourceName = options.sourceName.trim() || sourceId;
    const handle = enqueueSourceAccessBrowserTask(
      {
        getBaseUrl: () => browserUrl,
        id: sourceId,
        name: sourceName,
      },
      resolvedBlock,
      options.title,
    );
    activeSourceAccessBrowserTaskId = handle.id;
    activeSourceAccessBrowserCompletion = handle.promise
      .then((outcome) =>
        applySourceAccessBrowserOutcome(
          taskScheduler,
          resolvedBlock,
          outcome,
        ),
      )
      .catch(() => undefined)
      .finally(() => {
        if (activeSourceAccessBrowserTaskId === handle.id) {
          activeSourceAccessBrowserTaskId = null;
          activeSourceAccessBrowserCompletion = null;
        }
      });
    return true;
  } finally {
    sourceAccessBrowserOpening = false;
  }
}

export function sourceAccessBlockSourceNames(
  block: SourceAccessBlock,
  snapshot: Pick<TaskSnapshot, "records"> = taskScheduler.getSnapshot(),
): string[] {
  const source = snapshot.records.find(record => record.source?.id === block.sourceId)?.source;
  return [source?.name ?? block.sourceId];
}
