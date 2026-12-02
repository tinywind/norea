import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  androidCloseVpnDownloadWorker,
  androidConfigureVpnDownloadWorker,
  androidEnsureVpnDownloadWorker,
  androidScraperResetSiteData,
  androidShowVpnDownloadWorker,
  androidWebviewExtract,
  androidWebviewFetch,
} from "./android-scraper";

vi.mock("./tauri-runtime", () => ({ isAndroidRuntime: () => true }));
const worker = { rangeId: "range-a", slot: 0, generation: 11 } as const;
let requests: Record<string, unknown>[];
let pausedExtraction: Record<string, unknown> | null;
let pausedRequests: Map<string, Record<string, unknown>>;
let holdExtraction = false;
let manualResolution = false;
let mainExtractCalls: Record<string, unknown>[];
let mainResetSiteCalls: Record<string, unknown>[];
beforeEach(() => {
  requests = [];
  pausedExtraction = null;
  pausedRequests = new Map();
  holdExtraction = false;
  manualResolution = false;
  mainExtractCalls = [];
  mainResetSiteCalls = [];
  let nonce = 0;
  const respond = (id: string, result: unknown) => window.__noreaAndroidScraperResolve?.(id, JSON.stringify({ ok: true, result }));
  vi.stubGlobal("window", {
    setTimeout, clearTimeout,
    __NoreaAndroidBridge: {
      session: () => JSON.stringify({ sessionToken: "session", capabilities: ["vpn.worker"] }),
      nonce: () => `nonce-value-${++nonce}`,
    },
    __NoreaAndroidScraper: {
      canResetSiteData: () => true,
      resetSiteData: (raw: string) => {
        const payload = JSON.parse(raw);
        mainResetSiteCalls.push(payload);
        if (!manualResolution) respond(payload.id, true);
        else pausedRequests.set(payload.id, payload);
      },
      extract: (raw: string) => {
        const payload = JSON.parse(raw);
        mainExtractCalls.push(payload);
        if (!manualResolution) respond(payload.id, "default route");
        else pausedRequests.set(payload.id, payload);
      },
      fetch: (raw: string) => respond(JSON.parse(raw).id, { body: "default route" }),
      cancel: () => { throw new Error("Wrong cancellation route"); },
    },
    __NoreaAndroidVpnWorkers: {
      request: (raw: string) => {
        const request = JSON.parse(raw);
        if (request._bridge.capability !== "vpn.worker" || request._bridge.sessionToken !== "session") throw new Error("Missing bridge authority");
        requests.push(request);
        if (manualResolution && (request.method === "extract" || request.method === "fetch" || request.method === "resetSiteData")) {
          pausedRequests.set(request.id, request);
          return;
        }
        if (request.method === "extract" && holdExtraction) { pausedExtraction = request; return; }
        if (request.method === "extract") respond(request.id, `worker ${request.queue}`);
        else if (request.method === "fetch") respond(request.id, { status: 200, statusText: "OK", headers: {}, body: `worker ${request.queue}`, finalUrl: request.url });
        else respond(request.id, true);
      },
    },
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("Android VPN worker bridge routing", () => {
  it("checks the exact configured route before a budgeted retry can recreate a dead browser", async () => {
    await androidEnsureVpnDownloadWorker(worker, { sourceId: "source", profileId: "profile-a", profileHash: "a".repeat(64), proxyPort: 12345 });
    expect(requests[0]).toMatchObject({ method: "ensureWorker", slot: 0, generation: 11, sourceId: "source", profileId: "profile-a", profileHash: "a".repeat(64), proxyPort: 12345 });
  });
  it.each([2, 9] as const)("keeps slot %s configuration, bodies, assets and cleanup on the same isolated route", async slot => {
    const owner = { ...worker, slot };
    const queue = `vpn:${slot}:11` as const;
    await androidConfigureVpnDownloadWorker(owner, { sourceId: "source", profileId: `profile-${slot}`, profileHash: "a".repeat(64), proxyPort: 18080 + slot });
    await expect(androidWebviewExtract({ url: "https://source.test/chapter", beforeScript: "script", timeoutMs: 1000, userAgent: null, sourceId: "source", executor: queue })).resolves.toBe(`worker ${queue}`);
    await expect(androidWebviewFetch({ url: "https://source.test/image", init: {}, contextUrl: null, userAgent: null, sourceId: "source", executor: queue, timeoutMs: 1000 })).resolves.toMatchObject({ body: `worker ${queue}` });
    await androidShowVpnDownloadWorker(owner, "source");
    await androidCloseVpnDownloadWorker(owner, "source");
    expect(requests.map(value => value.queue)).toEqual([queue, queue, queue, queue, queue]);
  });

  it("configures a worker and routes both extraction and source assets away from the default bridge", async () => {
    await androidConfigureVpnDownloadWorker(worker, { sourceId: "source", profileId: "profile-a", profileHash: "a".repeat(64), proxyPort: 12345 });
    expect(requests[0]).toMatchObject({ method: "configureWorker", slot: 0, generation: 11, sourceId: "source", profileId: "profile-a", profileHash: "a".repeat(64), proxyPort: 12345 });
    await expect(androidWebviewExtract({ url: "https://source.test/chapter", beforeScript: "script", timeoutMs: 1000, userAgent: null, sourceId: "source", executor: "vpn:0:11" }))
      .resolves.toBe("worker vpn:0:11");
    await expect(androidWebviewFetch({ url: "https://source.test/image", init: {}, contextUrl: null, userAgent: null, sourceId: "source", executor: "vpn:0:11", timeoutMs: 1000 }))
      .resolves.toMatchObject({ body: "worker vpn:0:11" });
    await androidShowVpnDownloadWorker(worker, "source");
    await androidCloseVpnDownloadWorker(worker, "source");
    expect(requests.slice(-2).map(({ method, queue }) => [method, queue])).toEqual([["showWorker", "vpn:0:11"], ["closeWorker", "vpn:0:11"]]);
  });

  it("cancels the owning remote request without cancelling a default source WebView", async () => {
    holdExtraction = true;
    const controller = new AbortController();
    const extraction = androidWebviewExtract({ url: "https://source.test/chapter", beforeScript: "script", timeoutMs: 1000, userAgent: null, sourceId: "source", executor: "vpn:0:11", signal: controller.signal });
    controller.abort();
    await expect(extraction).rejects.toMatchObject({ name: "AbortError" });
    expect(requests.at(-1)).toMatchObject({ method: "cancel", id: pausedExtraction!.id, queue: "vpn:0:11", sourceId: "source" });
  });

  it("fails closed when the remote worker bridge is unavailable", async () => {
    delete window.__NoreaAndroidVpnWorkers;
    await expect(androidWebviewExtract({ url: "https://source.test/chapter", beforeScript: null, timeoutMs: 1000, userAgent: null, sourceId: "source", executor: "vpn:0:11" }))
      .rejects.toThrow(/worker/i);
  });

  it("rejects malformed physical slots, generations and proxy ports before sending native configuration", async () => {
    for (const slot of [-1, 10, 0.5]) {
      await expect(androidConfigureVpnDownloadWorker({ ...worker, slot } as never, { sourceId: "source", profileId: "profile", profileHash: "a".repeat(64), proxyPort: 12345 })).rejects.toThrow(/worker/i);
    }
    await expect(androidConfigureVpnDownloadWorker({ ...worker, generation: 0 }, { sourceId: "source", profileId: "profile", profileHash: "a".repeat(64), proxyPort: 12345 })).rejects.toThrow(/worker/i);
    await expect(androidConfigureVpnDownloadWorker(worker, { sourceId: "source", profileId: "profile", profileHash: "a".repeat(64), proxyPort: 0 })).rejects.toThrow(/port/i);
    await expect(androidConfigureVpnDownloadWorker({ ...worker, slot: 1 }, { sourceId: "source", profileId: "profile", profileHash: "a".repeat(64), proxyPort: 12345, sharedProfile: true })).rejects.toThrow(/slot 0/i);
    expect(requests).toEqual([]);
  });

  it("dispatches isolated parallel VPN workers concurrently with each other and with foreground traffic while serializing within each worker", async () => {
    const worker0 = { rangeId: "range-0", slot: 0, generation: 21 } as const;
    const worker1 = { rangeId: "range-1", slot: 1, generation: 22 } as const;
    await androidConfigureVpnDownloadWorker(worker0, { sourceId: "source-a", profileId: "profile-a", profileHash: "a".repeat(64), proxyPort: 18080, sharedProfile: false });
    await androidConfigureVpnDownloadWorker(worker1, { sourceId: "source-b", profileId: "profile-b", profileHash: "b".repeat(64), proxyPort: 18081, sharedProfile: false });

    manualResolution = true;
    const foreground = androidWebviewExtract({ url: "https://fg.test/1", beforeScript: null, timeoutMs: 1_000, userAgent: null, sourceId: "source-fg", executor: "pool:0" });
    const first0 = androidWebviewExtract({ url: "https://a.test/1", beforeScript: null, timeoutMs: 1_000, userAgent: null, sourceId: "source-a", executor: "vpn:0:21" });
    const queued0 = androidWebviewFetch({ url: "https://a.test/img.jpg", init: {}, contextUrl: null, userAgent: null, sourceId: "source-a", executor: "vpn:0:21", timeoutMs: 1_000 });
    const first1 = androidWebviewExtract({ url: "https://b.test/1", beforeScript: null, timeoutMs: 1_000, userAgent: null, sourceId: "source-b", executor: "vpn:1:22" });

    try {
      // Foreground, slot 0, and slot 1 are all in flight simultaneously; slot 0's second request waits behind slot 0's first.
      await vi.waitFor(() => {
        const workerInFlight = [...pausedRequests.values()].filter(request => typeof request.queue === "string" && request.queue.startsWith("vpn:"));
        expect(workerInFlight).toHaveLength(2);
      });
      expect(mainExtractCalls).toHaveLength(1);
      const workerInFlight = [...pausedRequests.values()].filter(request => typeof request.queue === "string" && request.queue.startsWith("vpn:"));
      expect(workerInFlight.map(request => [request.method, request.queue])).toEqual([
        ["extract", "vpn:0:21"],
        ["extract", "vpn:1:22"],
      ]);

      // Completing slot 0's extract dispatches slot 0's queued fetch even while foreground and slot 1 are still active.
      const slot0Extract = workerInFlight[0]!;
      window.__noreaAndroidScraperResolve?.(slot0Extract.id as string, JSON.stringify({ ok: true, result: "chapter-a" }));
      await expect(first0).resolves.toBe("chapter-a");
      await vi.waitFor(() => {
        expect([...pausedRequests.values()].some(request => request.method === "fetch" && request.queue === "vpn:0:21")).toBe(true);
      });
      const slot0Fetch = [...pausedRequests.values()].find(request => request.method === "fetch" && request.queue === "vpn:0:21");
      window.__noreaAndroidScraperResolve?.(slot0Fetch!.id as string, JSON.stringify({ ok: true, result: { status: 200 } }));
      await expect(queued0).resolves.toMatchObject({ status: 200 });

      const slot1Extract = workerInFlight[1]!;
      window.__noreaAndroidScraperResolve?.(slot1Extract.id as string, JSON.stringify({ ok: true, result: "chapter-b" }));
      await expect(first1).resolves.toBe("chapter-b");
      window.__noreaAndroidScraperResolve?.(mainExtractCalls[0]!.id as string, JSON.stringify({ ok: true, result: "fg-page" }));
      await expect(foreground).resolves.toBe("fg-page");
    } finally {
      manualResolution = false;
      for (const [id] of pausedRequests) {
        window.__noreaAndroidScraperResolve?.(id, JSON.stringify({ ok: true, result: "cleanup" }));
      }
      await Promise.allSettled([foreground, first0, queued0, first1]);
      await androidCloseVpnDownloadWorker(worker0, "source-a");
      await androidCloseVpnDownloadWorker(worker1, "source-b");
    }
  });

  it("serializes a shared-profile single worker on the shared main-process lane and inherits sharedProfile on ensureWorker", async () => {
    const sharedWorker = { rangeId: "range-shared", slot: 0, generation: 31 } as const;
    await androidConfigureVpnDownloadWorker(sharedWorker, { sourceId: "source-a", profileId: "profile-a", profileHash: "a".repeat(64), proxyPort: 18080, sharedProfile: true });
    await androidEnsureVpnDownloadWorker(sharedWorker, { sourceId: "source-a", profileId: "profile-a", profileHash: "a".repeat(64), proxyPort: 18080 });
    expect(requests[0]).toMatchObject({ method: "configureWorker", sharedProfile: true });
    expect(requests[1]).toMatchObject({ method: "ensureWorker", sharedProfile: true });

    manualResolution = true;
    const foreground = androidWebviewExtract({ url: "https://fg.test/1", beforeScript: null, timeoutMs: 1_000, userAgent: null, sourceId: "source-fg", executor: "pool:0" });
    const sharedWork = androidWebviewExtract({ url: "https://a.test/1", beforeScript: null, timeoutMs: 1_000, userAgent: null, sourceId: "source-a", executor: "vpn:0:31" });
    try {
      await vi.waitFor(() => expect(mainExtractCalls).toHaveLength(1));
      await Promise.resolve();
      expect(requests.filter(request => request.method === "extract")).toHaveLength(0);

      window.__noreaAndroidScraperResolve?.(mainExtractCalls[0]!.id as string, JSON.stringify({ ok: true, result: "fg-page" }));
      await expect(foreground).resolves.toBe("fg-page");
      await vi.waitFor(() => expect(requests.some(request => request.method === "extract")).toBe(true));
      const dispatched = requests.find(request => request.method === "extract");
      expect(dispatched).toMatchObject({ method: "extract", queue: "vpn:0:31" });
      window.__noreaAndroidScraperResolve?.(dispatched!.id as string, JSON.stringify({ ok: true, result: "shared-chapter" }));
      await expect(sharedWork).resolves.toBe("shared-chapter");
    } finally {
      manualResolution = false;
      for (const [id] of pausedRequests) {
        window.__noreaAndroidScraperResolve?.(id, JSON.stringify({ ok: true, result: "cleanup" }));
      }
      await Promise.allSettled([foreground, sharedWork]);
      await androidCloseVpnDownloadWorker(sharedWorker, "source-a");
    }
  });

  it("routes worker-scoped site data reset to the owning VPN worker process without touching the foreground scraper", async () => {
    const isolated = { rangeId: "range-reset", slot: 3, generation: 41 } as const;
    await androidConfigureVpnDownloadWorker(isolated, { sourceId: "source-a", profileId: "profile-c", profileHash: "c".repeat(64), proxyPort: 18083, sharedProfile: false });
    await androidScraperResetSiteData("https://example.test", "source-a", isolated);
    expect(mainResetSiteCalls).toEqual([]);
    expect(requests.at(-1)).toMatchObject({
      method: "resetSiteData",
      url: "https://example.test",
      sourceId: "source-a",
      queue: "vpn:3:41",
    });
    await androidCloseVpnDownloadWorker(isolated, "source-a");
  });
});
