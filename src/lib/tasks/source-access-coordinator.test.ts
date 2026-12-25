import { afterEach, describe, expect, it, vi } from "vitest";

import * as chapterQueries from "../../db/queries/chapter";
import * as novelQueries from "../../db/queries/novel";
import { useSiteBrowserStore } from "../../store/site-browser";
import * as pluginVpn from "../plugin-vpn";
import { getPluginInputValue, setPluginInputValue } from "../plugins/inputs";
import { pluginManager } from "../plugins/manager";
import * as tauriRuntime from "../tauri-runtime";
import { downloadRecovery } from "./download-recovery";
import { taskScheduler, type SourceAccessBlock } from "./scheduler";
import {
  SOURCE_ACCESS_STORAGE_KEY,
  applySourceAccessBrowserOutcome,
  cancelSourceAccessWait,
  initializeSourceAccessCoordinator,
  loadPersistedSourceAccessBlocks,
  openSourceAccessBrowser,
  reconcileInstalledPluginSourceOrigins,
  reconcilePluginSourceOrigin,
  reconcilePluginVpnRouteChange,
  resetSourceAccessCoordinatorForTests,
  resolveRedactedSourceAccessFallbackUrl,
  startSourceAccessPersistence,
} from "./source-access-coordinator";

function sourceAccessBlock(
  overrides: Partial<SourceAccessBlock> = {},
): SourceAccessBlock {
  return {
    challenge: {
      kind: "captcha",
      url: "https://source.test/signed/path-token/chapter/1?token=secret#proof",
    },
    detectedAt: 1_700_000_000_000,
    originTaskKey: "chapter.download:source-a:1",
    revision: 3,
    scopeKey: "plugin:source-a:site:source.test",
    sourceId: "source-a",
    verificationRequested: false,
    ...overrides,
  };
}

function memoryStorage(initialValue: string | null = null) {
  let value = initialValue;
  return {
    getItem: vi.fn((key: string) =>
      key === SOURCE_ACCESS_STORAGE_KEY ? value : null,
    ),
    setItem: vi.fn((key: string, nextValue: string) => {
      if (key === SOURCE_ACCESS_STORAGE_KEY) value = nextValue;
    }),
    value: () => value,
  };
}

describe("source access persistence", () => {
  it("restores separate plugin blocks for the same hostname", () => {
    const blocks = [sourceAccessBlock(), sourceAccessBlock({
      sourceId: "source-b", scopeKey: "plugin:source-b:site:source.test", revision: 4,
      originTaskKey: "chapter.download:source-b:1",
    })];
    const storage = memoryStorage();
    startSourceAccessPersistence({
      getSnapshot: () => ({ sourceAccessBlocks: blocks }),
      hydrateSourceAccessBlocks: () => {},
      subscribe: () => () => {},
    }, storage);
    const restored = loadPersistedSourceAccessBlocks(storage);
    expect(restored.map(block => block.sourceId)).toEqual(["source-a", "source-b"]);
    expect(restored.map(block => block.scopeKey)).toEqual([
      "plugin:source-a:site:source.test", "plugin:source-b:site:source.test",
    ]);
  });

  it("loads valid blocks without restoring runtime state or URL secrets", () => {
    const storage = memoryStorage(
      JSON.stringify({
        version: 1,
        blocks: [
          {
            ...sourceAccessBlock(),
            originTaskId: "stale-origin",
            verificationRequested: true,
            verificationTaskId: "stale-verification",
          },
        ],
      }),
    );

    expect(loadPersistedSourceAccessBlocks(storage)).toEqual([
      sourceAccessBlock({
        challenge: {
          kind: "captcha",
          url: "https://source.test",
        },
        challengeUrlRedacted: true,
      }),
    ]);
  });

  it("strips query and fragment while persisting without mutating runtime state", () => {
    const runtimeBlock = sourceAccessBlock();
    const storage = memoryStorage();
    const scheduler = {
      getSnapshot: () => ({ sourceAccessBlocks: [runtimeBlock] }),
      hydrateSourceAccessBlocks: vi.fn(),
      subscribe: vi.fn(() => () => undefined),
    };

    startSourceAccessPersistence(scheduler, storage);

    const persisted = JSON.parse(storage.value() ?? "null");
    expect(persisted.blocks[0].challenge.url).toBe(
      "https://source.test",
    );
    expect(persisted.blocks[0].challengeUrlRedacted).toBe(true);
    expect(runtimeBlock.challenge.url).toBe(
      "https://source.test/signed/path-token/chapter/1?token=secret#proof",
    );
  });

  it("persists safe novel origin task keys and drops untrusted keys", () => {
    const storage = memoryStorage(
      JSON.stringify({
        version: 1,
        blocks: [
          sourceAccessBlock({
            originTaskKey: "novel:source-a:42",
          }),
          sourceAccessBlock({
            originTaskKey: "https://source.test/?token=secret",
            scopeKey: "plugin:source-b:site:source.test",
            sourceId: "source-b",
          }),
        ],
      }),
    );

    const [novelBlock, untrustedBlock] = loadPersistedSourceAccessBlocks(storage);
    expect(novelBlock?.originTaskKey).toBe("novel:source-a:42");
    expect(untrustedBlock).toBeDefined();
    expect(untrustedBlock).not.toHaveProperty("originTaskKey");
  });

  it("persists every blocked scope", () => {
    const blocks = Array.from({ length: 102 }, (_, index) =>
      sourceAccessBlock({
        challenge: {
          kind: "captcha",
          url: `https://source-${index}.test/chapter/1`,
        },
        detectedAt: index,
        revision: index + 1,
        scopeKey: `plugin:source-a:site:source-${index}.test`,
      }),
    );
    const storage = memoryStorage();
    const scheduler = {
      getSnapshot: () => ({ sourceAccessBlocks: blocks }),
      hydrateSourceAccessBlocks: vi.fn(),
      subscribe: vi.fn(() => () => undefined),
    };

    startSourceAccessPersistence(scheduler, storage);

    const persisted = JSON.parse(storage.value() ?? "null") as {
      blocks: SourceAccessBlock[];
    };
    expect(persisted.blocks).toHaveLength(102);
    expect(persisted.blocks[0]?.scopeKey).toBe("plugin:source-a:site:source-0.test");
    expect(persisted.blocks.at(-1)?.scopeKey).toBe("plugin:source-a:site:source-101.test");

    const restored = loadPersistedSourceAccessBlocks(storage);
    expect(restored).toHaveLength(102);
    expect(restored[0]?.scopeKey).toBe("plugin:source-a:site:source-0.test");
    expect(restored.at(-1)?.scopeKey).toBe("plugin:source-a:site:source-101.test");
  });

  it("fails closed to an empty list for unknown or invalid persisted data", () => {
    const unknownVersion = memoryStorage(
      JSON.stringify({ version: 2, blocks: [sourceAccessBlock()] }),
    );
    const mismatchedScope = memoryStorage(
      JSON.stringify({
        version: 1,
        blocks: [sourceAccessBlock({ scopeKey: "plugin:source-a:site:other.test" })],
      }),
    );

    expect(loadPersistedSourceAccessBlocks(unknownVersion)).toEqual([]);
    expect(loadPersistedSourceAccessBlocks(mismatchedScope)).toEqual([]);
  });

  it("hydrates before subscribing and persists later scheduler updates", () => {
    const persistedBlock = sourceAccessBlock();
    const hydratedBlock = sourceAccessBlock({
      challenge: {
        kind: "captcha",
        url: "https://source.test",
      },
      challengeUrlRedacted: true,
    });
    const storage = memoryStorage(
      JSON.stringify({ version: 1, blocks: [persistedBlock] }),
    );
    let blocks: SourceAccessBlock[] = [];
    let listener: () => void = () => undefined;
    const scheduler = {
      getSnapshot: () => ({ sourceAccessBlocks: blocks }),
      hydrateSourceAccessBlocks: vi.fn(
        (nextBlocks: Iterable<SourceAccessBlock>) => {
          blocks = [...nextBlocks];
        },
      ),
      subscribe: vi.fn((nextListener: () => void) => {
        listener = nextListener;
        return () => undefined;
      }),
    };

    startSourceAccessPersistence(scheduler, storage);

    expect(scheduler.hydrateSourceAccessBlocks).toHaveBeenCalledWith([
      hydratedBlock,
    ]);
    blocks = [];
    listener();
    expect(JSON.parse(storage.value() ?? "null")).toEqual({
      blocks: [],
      version: 1,
    });
  });

  it("does not crash when browser storage is unavailable", () => {
    const storage = {
      getItem: vi.fn(() => {
        throw new Error("storage unavailable");
      }),
      setItem: vi.fn(() => {
        throw new Error("storage unavailable");
      }),
    };

    expect(loadPersistedSourceAccessBlocks(storage)).toEqual([]);
  });

  it("applies browser outcomes only to the matching block revision", () => {
    const current = sourceAccessBlock();
    const scheduler = {
      beginSourceAccessVerification: vi.fn(() => true),
      getSnapshot: () => ({ sourceAccessBlocks: [current] }),
      keepSourceAccessBlocked: vi.fn(() => true),
    };

    expect(
      applySourceAccessBrowserOutcome(
        scheduler,
        sourceAccessBlock({ revision: current.revision - 1 }),
        "verify",
      ),
    ).toBe(false);
    expect(scheduler.beginSourceAccessVerification).not.toHaveBeenCalled();

    expect(
      applySourceAccessBrowserOutcome(scheduler, current, "keep-paused"),
    ).toBe(true);
    expect(scheduler.keepSourceAccessBlocked).toHaveBeenCalledWith(
      current.scopeKey,
    );

    expect(
      applySourceAccessBrowserOutcome(scheduler, current, "verify"),
    ).toBe(true);
    expect(scheduler.beginSourceAccessVerification).toHaveBeenCalledWith(
      current.scopeKey,
      { clearIfIdle: true },
    );
  });

  it("accepts a verification outcome that already reserved its canary", () => {
    const current = sourceAccessBlock({ verificationRequested: true });
    const scheduler = {
      beginSourceAccessVerification: vi.fn(() => false),
      getSnapshot: () => ({ sourceAccessBlocks: [current] }),
      keepSourceAccessBlocked: vi.fn(() => true),
    };

    expect(
      applySourceAccessBrowserOutcome(scheduler, current, "verify"),
    ).toBe(true);
    expect(scheduler.beginSourceAccessVerification).not.toHaveBeenCalled();
  });
});

describe("cancelSourceAccessWait", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    useSiteBrowserStore.getState().hide();
  });

  function queueBrowser(revision: number) {
    const block = sourceAccessBlock({ revision });
    useSiteBrowserStore.getState().queueAt(
      "source-a",
      block.challenge.url,
      "browser-task",
      {
        mode: "source-access",
        challenge: block.challenge,
        revision,
        scopeKey: block.scopeKey,
        sourceName: "Source A",
      },
    );
    return block;
  }

  it.each(["queued", "loading", "ready"] as const)("closes only the cancelled block's %s browser", (phase) => {
    const block = queueBrowser(3);
    useSiteBrowserStore.setState({ phase });
    vi.spyOn(taskScheduler, "cancelSourceAccessBlock").mockReturnValue(true);
    const cancelBrowser = vi.spyOn(taskScheduler, "cancel").mockReturnValue(true);

    expect(cancelSourceAccessWait(block.scopeKey, block.revision)).toBe(true);
    expect(taskScheduler.cancelSourceAccessBlock).toHaveBeenCalledWith(block.scopeKey, 3);
    expect(cancelBrowser).toHaveBeenCalledWith("browser-task");
    expect(useSiteBrowserStore.getState()).toMatchObject({
      completion: null,
      phase: "closed",
      visible: false,
    });
  });

  it("ignores stale force-stop actions", () => {
    const block = queueBrowser(4);
    vi.spyOn(taskScheduler, "cancelSourceAccessBlock").mockReturnValue(false);
    const cancelBrowser = vi.spyOn(taskScheduler, "cancel");

    expect(cancelSourceAccessWait(block.scopeKey, 3)).toBe(false);
    expect(cancelBrowser).not.toHaveBeenCalled();
    expect(useSiteBrowserStore.getState().visible).toBe(true);
  });

  it("does not close another source's browser", () => {
    queueBrowser(3);
    vi.spyOn(taskScheduler, "cancelSourceAccessBlock").mockReturnValue(true);
    const cancelBrowser = vi.spyOn(taskScheduler, "cancel");

    expect(cancelSourceAccessWait("plugin:source-a:site:other.test", 3)).toBe(true);
    expect(cancelBrowser).not.toHaveBeenCalled();
    expect(useSiteBrowserStore.getState().visible).toBe(true);
  });
});

describe("plugin base URL origin reconciliation", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    taskScheduler.cancelActiveTasks({ discardQueued: true });
    taskScheduler.hydrateSourceAccessBlocks([]);
    taskScheduler.hydrateDownloadFailureStops({ sourceErrors: {} });
    useSiteBrowserStore.getState().hide();
  });

  it("clears stale blocks, closes the stale source browser, and releases old-origin recovery holds", () => {
    const staleBlock = sourceAccessBlock({
      challenge: { kind: "cloudflare", url: "https://old-host.example" },
      challengeUrlRedacted: true,
      revision: 5,
      scopeKey: "plugin:source-a:site:old-host.example",
      sourceId: "source-a",
    });
    const otherBlock = sourceAccessBlock({
      challenge: { kind: "captcha", url: "https://old-host.example" },
      revision: 6,
      scopeKey: "plugin:source-b:site:old-host.example",
      sourceId: "source-b",
    });
    taskScheduler.hydrateSourceAccessBlocks([staleBlock, otherBlock]);
    taskScheduler.hydrateDownloadFailureStops({
      sourceErrors: { "source-a": "HTTP 403", "source-b": "HTTP 403" },
    });
    useSiteBrowserStore.getState().queueAt(
      "source-a",
      staleBlock.challenge.url,
      "browser-stale",
      {
        mode: "source-access",
        challenge: staleBlock.challenge,
        revision: staleBlock.revision,
        scopeKey: staleBlock.scopeKey,
        sourceName: "Source A",
      },
    );
    const reconcileRecoverySpy = vi
      .spyOn(downloadRecovery, "reconcileSourceOrigin")
      .mockImplementation((sourceId, url) =>
        sourceId === "source-a" && new URL(url).origin === "https://new-host.example" ? 2 : 0,
      );
    const cancelSpy = vi.spyOn(taskScheduler, "cancel").mockReturnValue(true);

    // Same base URL preserves both block and failure stop.
    expect(
      reconcilePluginSourceOrigin({
        id: "source-a",
        getBaseUrl: () => "https://old-host.example",
      }),
    ).toEqual({ clearedBlocks: 0, releasedRecoveryEpisodes: 0 });
    expect(taskScheduler.getSnapshot().sourceAccessBlocks).toHaveLength(2);
    expect(useSiteBrowserStore.getState().visible).toBe(true);

    // Changing base URL clears stale block, closes stale browser, releases recovery holds, and clears source failure stop.
    expect(
      reconcilePluginSourceOrigin({
        id: "source-a",
        getBaseUrl: () => "https://new-host.example",
      }),
    ).toEqual({ clearedBlocks: 1, releasedRecoveryEpisodes: 2 });
    expect(reconcileRecoverySpy).toHaveBeenCalledWith("source-a", "https://new-host.example/");
    expect(cancelSpy).toHaveBeenCalledWith("browser-stale");
    expect(useSiteBrowserStore.getState().visible).toBe(false);
    expect(taskScheduler.getSnapshot().sourceAccessBlocks.map((block) => block.sourceId)).toEqual(["source-b"]);
    expect(taskScheduler.getDownloadFailureStops()).toEqual({
      sourceErrors: { "source-b": "HTTP 403" },
    });
  });

  it("reconciles only plugins with active blocks or recovery episodes without eagerly compiling healthy lazy plugins", () => {
    taskScheduler.hydrateSourceAccessBlocks([
      sourceAccessBlock({
        challenge: { kind: "cloudflare", url: "https://old-host.example" },
        scopeKey: "plugin:source-a:site:old-host.example",
        sourceId: "source-a",
      }),
    ]);
    vi.spyOn(downloadRecovery, "getSnapshot").mockReturnValue([]);
    vi.spyOn(downloadRecovery, "reconcileSourceOrigin").mockReturnValue(0);

    const healthyBaseUrl = vi.fn(() => "https://healthy.example");
    const staleBaseUrl = vi.fn(() => "https://new-host.example");

    reconcileInstalledPluginSourceOrigins([
      { id: "source-healthy", getBaseUrl: healthyBaseUrl },
      { id: "source-a", getBaseUrl: staleBaseUrl },
    ]);

    expect(healthyBaseUrl).not.toHaveBeenCalled();
    expect(staleBaseUrl).toHaveBeenCalledOnce();
    expect(taskScheduler.getSnapshot().sourceAccessBlocks).toEqual([]);
  });

  it("automatically clears stale blocks when setPluginInputValue updates a configurable plugin base URL", () => {
    const store = new Map<string, string>();
    const previousStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        get length() {
          return store.size;
        },
        key: (index: number) => [...store.keys()][index] ?? null,
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
          store.set(key, value);
        },
        removeItem: (key: string) => {
          store.delete(key);
        },
      } as Storage,
    });
    const staleBlock = sourceAccessBlock({
      challenge: { kind: "cloudflare", url: "https://old-host.example" },
      challengeUrlRedacted: true,
      scopeKey: "plugin:source-a:site:old-host.example",
      sourceId: "source-a",
    });
    store.set(
      SOURCE_ACCESS_STORAGE_KEY,
      JSON.stringify({ version: 1, blocks: [staleBlock] }),
    );
    store.set("plugin-v2:source-a:url", "https://old-host.example");

    vi.spyOn(pluginManager, "list").mockReturnValue([]);
    vi.spyOn(pluginManager, "getPlugin").mockImplementation((id) =>
      id === "source-a"
        ? ({
            id: "source-a",
            getBaseUrl: () => getPluginInputValue("source-a", "url") ?? "https://old-host.example",
          } as ReturnType<typeof pluginManager.getPlugin>)
        : undefined,
    );
    const reconcileRecoverySpy = vi
      .spyOn(downloadRecovery, "reconcileSourceOrigin")
      .mockReturnValue(0);

    try {
      initializeSourceAccessCoordinator();
      expect(taskScheduler.getSnapshot().sourceAccessBlocks).toHaveLength(1);

      setPluginInputValue("source-a", "url", "https://new-host.example");
      expect(taskScheduler.getSnapshot().sourceAccessBlocks).toEqual([]);
      expect(reconcileRecoverySpy).toHaveBeenCalledWith(
        "source-a",
        "https://new-host.example/",
      );
    } finally {
      resetSourceAccessCoordinatorForTests();
      if (previousStorage) {
        Object.defineProperty(globalThis, "localStorage", previousStorage);
      }
    }
  });
});

describe("redacted challenge URL fallback resolution", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    taskScheduler.cancelActiveTasks({ discardQueued: true });
    taskScheduler.hydrateSourceAccessBlocks([]);
    useSiteBrowserStore.getState().hide();
  });

  it("resolves a library work subpage when challengeUrlRedacted is true and queue & originTaskKey are empty", async () => {
    vi.spyOn(tauriRuntime, "isTauriRuntime").mockReturnValue(true);
    vi.spyOn(pluginManager, "getPlugin").mockReturnValue({
      id: "source-a",
      getBaseUrl: () => "https://source.test",
      resolveUrl: (path: string) => `https://source.test/${path.replace(/^\//, "")}`,
    } as unknown as ReturnType<typeof pluginManager.getPlugin>);
    vi.spyOn(novelQueries, "listLibraryNovelPage").mockResolvedValue({
      hasMore: false,
      nextCursor: null,
      novels: [
        {
          id: 11,
          pluginId: "source-a",
          sourceNovelId: null,
          path: "works/example-work",
          name: "Example Work",
          cover: null,
          author: null,
          inLibrary: true,
          isLocal: false,
          totalChapters: 10,
          chaptersDownloaded: 0,
          chaptersUnread: 10,
          readingProgress: 0,
          lastReadAt: null,
          lastUpdatedAt: 100,
        },
      ],
    });

    const redacted = sourceAccessBlock({
      challenge: { kind: "captcha", url: "https://source.test" },
      challengeUrlRedacted: true,
      originTaskKey: undefined,
    });
    taskScheduler.hydrateSourceAccessBlocks([redacted]);

    expect(await openSourceAccessBrowser(redacted, {
      sourceName: "Source A",
      title: "Complete CAPTCHA",
    })).toBe(true);
    expect(useSiteBrowserStore.getState()).toMatchObject({
      visible: true,
      sourceId: "source-a",
      currentUrl: "https://source.test/works/example-work",
    });
  });

  it("prefers persisted chapter and novel originTaskKey targets before falling back to library novels", async () => {
    vi.spyOn(tauriRuntime, "isTauriRuntime").mockReturnValue(true);
    vi.spyOn(pluginManager, "getPlugin").mockReturnValue({
      id: "source-a",
      getBaseUrl: () => "https://source.test",
      getChapterAcquisitionPlan: (path: string) => ({
        type: "page" as const,
        url: `https://source.test/${path.replace(/^\//, "")}`,
        contentType: "html" as const,
      }),
      resolveUrl: (path: string) => `https://source.test/${path.replace(/^\//, "")}`,
    } as unknown as ReturnType<typeof pluginManager.getPlugin>);
    vi.spyOn(chapterQueries, "getChapterById").mockResolvedValue({
      id: 99,
      novelId: 7,
      path: "chapters/99",
      name: "Chapter 99",
      contentType: "html",
      sourceContentType: "html",
    } as Awaited<ReturnType<typeof chapterQueries.getChapterById>>);
    vi.spyOn(novelQueries, "getNovelById").mockResolvedValue({
      id: 7,
      pluginId: "source-a",
      path: "works/novel-7",
      name: "Novel 7",
      isLocal: false,
    } as Awaited<ReturnType<typeof novelQueries.getNovelById>>);

    const chapterBlock = sourceAccessBlock({
      challenge: { kind: "captcha", url: "https://source.test" },
      challengeUrlRedacted: true,
      originTaskKey: "chapter.download:source-a:99",
    });
    const novelBlock = sourceAccessBlock({
      challenge: { kind: "captcha", url: "https://source.test" },
      challengeUrlRedacted: true,
      originTaskKey: "novel:source-a:7",
    });

    await expect(resolveRedactedSourceAccessFallbackUrl(chapterBlock)).resolves.toBe(
      "https://source.test/chapters/99",
    );
    await expect(resolveRedactedSourceAccessFallbackUrl(novelBlock)).resolves.toBe(
      "https://source.test/works/novel-7",
    );
  });

  it("rejects cross-host or root-only fallback URLs", async () => {
    vi.spyOn(tauriRuntime, "isTauriRuntime").mockReturnValue(true);
    vi.spyOn(pluginManager, "getPlugin").mockReturnValue({
      id: "source-a",
      getBaseUrl: () => "https://other.test",
      resolveUrl: () => "https://other.test/works/cross-host",
    } as unknown as ReturnType<typeof pluginManager.getPlugin>);
    vi.spyOn(novelQueries, "listLibraryNovelPage").mockResolvedValue({
      hasMore: false,
      nextCursor: null,
      novels: [
        {
          id: 12,
          pluginId: "source-a",
          sourceNovelId: null,
          path: "works/cross-host",
          name: "Cross Host",
          cover: null,
          author: null,
          inLibrary: true,
          isLocal: false,
          totalChapters: 1,
          chaptersDownloaded: 0,
          chaptersUnread: 1,
          readingProgress: 0,
          lastReadAt: null,
          lastUpdatedAt: 100,
        },
      ],
    });

    const redacted = sourceAccessBlock({
      challenge: { kind: "captcha", url: "https://source.test" },
      challengeUrlRedacted: true,
      originTaskKey: undefined,
    });
    await expect(resolveRedactedSourceAccessFallbackUrl(redacted)).resolves.toBeNull();
  });
});

describe("VPN browsing route change reconciliation", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetSourceAccessCoordinatorForTests();
    pluginVpn.resetPluginVpnRouteTrackingForTests();
    taskScheduler.cancelActiveTasks({ discardQueued: true });
    taskScheduler.hydrateSourceAccessBlocks([]);
    useSiteBrowserStore.getState().hide();
  });

  it("clears stale ordinary blocks and closes their browser while keeping VPN-worker blocks intact", () => {
    const ordinary = sourceAccessBlock({
      challenge: { kind: "captcha", url: "https://source.test" },
      challengeUrlRedacted: true,
      revision: 4,
    });
    const vpnWorker = sourceAccessBlock({
      challenge: { kind: "captcha", url: "https://source.test/chapter/2" },
      rangeId: "range-1",
      workerGeneration: 1,
      revision: 5,
      scopeKey: "plugin:source-a:site:source.test:range:range-1",
    });
    taskScheduler.hydrateSourceAccessBlocks([ordinary, vpnWorker]);
    useSiteBrowserStore.getState().queueAt(
      "source-a",
      ordinary.challenge.url,
      "browser-ordinary",
      {
        mode: "source-access",
        challenge: ordinary.challenge,
        revision: ordinary.revision,
        scopeKey: ordinary.scopeKey,
        sourceName: "Source A",
      },
    );
    const cancelSpy = vi.spyOn(taskScheduler, "cancel").mockReturnValue(true);

    expect(reconcilePluginVpnRouteChange()).toBe(1);
    expect(cancelSpy).toHaveBeenCalledWith("browser-ordinary");
    expect(useSiteBrowserStore.getState().visible).toBe(false);
    expect(taskScheduler.getSnapshot().sourceAccessBlocks).toEqual([vpnWorker]);
  });
});
