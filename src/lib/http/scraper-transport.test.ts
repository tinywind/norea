import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../tauri-runtime", () => ({
  isAndroidRuntime: () => false,
  isWindowsRuntime: () => true,
}));

import { invoke } from "@tauri-apps/api/core";
import { invokeDesktopNavigation } from "../site-browser/desktop-navigation";
import { windowsSiteBrowser } from "../site-browser/windows";
import { runWithScraperExecutor } from "../tasks/scraper-queue";
import { takeCapturedMediaHandle } from "./captured-media";
import { pluginFetch } from "./plugin-fetch";
import {
  cancelScraperExecutor,
  desktopWebviewExtract,
  desktopWebviewFetch,
} from "./scraper-transport";
import type { TaskPriority } from "../tasks/task-types";
import type { FetchResultWire } from "./types";

const invokeMock = vi.mocked(invoke);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function response(url: string): FetchResultWire {
  return { status: 200, statusText: "OK", headers: {}, body: url, finalUrl: url };
}

function fetchRequest(
  url: string,
  options: {
    priority?: TaskPriority;
    signal?: AbortSignal;
    scraperExecutor?: "immediate" | "pool:0";
  } = {},
) {
  return desktopWebviewFetch({
    url,
    init: {},
    contextUrl: "https://source.test/",
    sourceId: "source",
    userAgent: null,
    scraperExecutor: "immediate",
    timeoutMs: 30_000,
    signal: undefined,
    ...options,
  });
}

function fetchUrls(): string[] {
  return invokeMock.mock.calls
    .filter(([command]) => command === "webview_fetch")
    .map(([, args]) => (args as { url: string }).url);
}

beforeEach(() => {
  invokeMock.mockReset().mockImplementation(async (command, args) => {
    return command === "webview_fetch"
      ? response((args as { url: string }).url)
      : true;
  });
});

describe("desktop scraper fetch admission", () => {
  it("preserves executor ownership when network cancellation wraps the task signal", async () => {
    const controller = new AbortController();
    await runWithScraperExecutor("source", "network-owned", "immediate", controller.signal, () =>
      pluginFetch("https://source.test/owned", { sourceId: "source", priority: "deferred" }));
    expect(fetchUrls()).toEqual(["https://source.test/owned"]);
  });
  it("preserves plugin fetch priority at the desktop boundary", async () => {
    const active = deferred<FetchResultWire>();
    invokeMock.mockImplementationOnce(() => active.promise);
    const first = fetchRequest("active-cover", { priority: "deferred" });
    const cover = pluginFetch("https://source.test/cover", {
      priority: "deferred",
    });
    const novel = pluginFetch("https://source.test/novel");
    await Promise.resolve();
    active.resolve(response("active-cover"));
    await Promise.all([first, cover, novel]);
    expect(fetchUrls()).toEqual([
      "active-cover",
      "https://source.test/novel",
      "https://source.test/cover",
    ]);
  });

  it("runs novel requests ahead of queued covers and keeps equal priorities FIFO", async () => {
    const active = deferred<FetchResultWire>();
    invokeMock.mockImplementationOnce(() => active.promise);
    const first = fetchRequest("active-cover", { priority: "deferred" });
    const covers = ["cover-1", "cover-2"].map((url) =>
      fetchRequest(url, { priority: "deferred" }),
    );
    const novel = fetchRequest("novel");

    expect(fetchUrls()).toEqual(["active-cover"]);
    active.resolve(response("active-cover"));
    await Promise.all([first, ...covers, novel]);
    expect(fetchUrls()).toEqual(["active-cover", "novel", "cover-1", "cover-2"]);
  });

  it("reserves the executor across sequential novel pages and resumes independent covers afterward", async () => {
    const controller = new AbortController();
    const betweenPages = deferred<void>();
    let cover!: Promise<FetchResultWire>;
    const task = runWithScraperExecutor(
      "source",
      "open-novel",
      "immediate",
      controller.signal,
      async () => {
        cover = fetchRequest("cover", {
          priority: "deferred",
          signal: new AbortController().signal,
        });
        await fetchRequest("page-1", { signal: controller.signal });
        await betweenPages.promise;
        await fetchRequest("page-2", { signal: controller.signal });
      },
    );

    await vi.waitFor(() => expect(fetchUrls()).toEqual(["page-1"]));
    betweenPages.resolve();
    await task;
    await cover;
    expect(fetchUrls()).toEqual(["page-1", "page-2", "cover"]);
  });

  it("allows a deferred fetch owned by the running task", async () => {
    const controller = new AbortController();
    await runWithScraperExecutor(
      "source",
      "owned",
      "immediate",
      controller.signal,
      async () => {
        await fetchRequest("owned-cover", {
          priority: "deferred",
          signal: controller.signal,
        });
      },
    );
    expect(fetchUrls()).toEqual(["owned-cover"]);
  });

  it("runs independent executors concurrently", async () => {
    const active = deferred<FetchResultWire>();
    invokeMock.mockImplementationOnce(() => active.promise);
    const immediate = fetchRequest("immediate");
    await fetchRequest("pool", { scraperExecutor: "pool:0" });
    expect(fetchUrls()).toEqual(["immediate", "pool"]);
    active.resolve(response("immediate"));
    await immediate;
  });

  it("removes an aborted queued request without cancelling active native work", async () => {
    const active = deferred<FetchResultWire>();
    invokeMock.mockImplementationOnce(() => active.promise);
    const first = fetchRequest("active");
    const controller = new AbortController();
    const queued = fetchRequest("queued", { signal: controller.signal });
    controller.abort();
    await expect(queued).rejects.toMatchObject({ name: "AbortError" });
    expect(invokeMock.mock.calls.map(([command]) => command)).toEqual([
      "webview_fetch",
    ]);
    active.resolve(response("active"));
    await first;
    expect(fetchUrls()).toEqual(["active"]);
  });

  it("holds admission until an aborted native request and cancellation have both settled", async () => {
    const active = deferred<FetchResultWire>();
    const cancellation = deferred<boolean>();
    invokeMock.mockImplementation((command, args) => {
      if (command === "scraper_cancel_executor") return cancellation.promise;
      if ((args as { url: string }).url === "active") return active.promise;
      return Promise.resolve(response((args as { url: string }).url));
    });
    const controller = new AbortController();
    const first = fetchRequest("active", { signal: controller.signal });
    controller.abort();
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    const next = fetchRequest("after-cancel");
    active.reject(new Error("native cancelled"));
    await Promise.resolve();
    expect(fetchUrls()).toEqual(["active"]);
    cancellation.resolve(true);
    await next;
    expect(fetchUrls()).toEqual(["active", "after-cancel"]);
  });

  it("drops pending requests on explicit executor cancellation and then recovers", async () => {
    const active = deferred<FetchResultWire>();
    invokeMock.mockImplementationOnce(() => active.promise);
    const first = fetchRequest("active");
    const queued = fetchRequest("queued", { priority: "deferred" });
    const rejected = expect(queued).rejects.toMatchObject({ name: "AbortError" });
    await cancelScraperExecutor("immediate");
    await rejected;
    active.resolve(response("active"));
    await first;
    await fetchRequest("recovered");
    expect(fetchUrls()).toEqual(["active", "recovered"]);
  });

  it("keeps an aborted native request active after the cancellation IPC completes", async () => {
    const active = deferred<FetchResultWire>();
    invokeMock.mockImplementationOnce(() => active.promise);
    const controller = new AbortController();
    const first = fetchRequest("active", { signal: controller.signal });
    controller.abort();
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    const next = fetchRequest("after-cancel");
    expect(fetchUrls()).toEqual(["active"]);
    active.reject(new Error("native cancelled"));
    await next;
    expect(fetchUrls()).toEqual(["active", "after-cancel"]);
  });

  it("continues after a failed native fetch", async () => {
    const active = deferred<FetchResultWire>();
    invokeMock.mockImplementationOnce(() => active.promise);
    const first = fetchRequest("failed");
    const rejected = expect(first).rejects.toThrow("network failed");
    const next = fetchRequest("next");
    active.reject(new Error("network failed"));
    await rejected;
    await next;
    expect(fetchUrls()).toEqual(["failed", "next"]);
  });

  it("serializes desktop navigation cancellation with subsequent navigation and fetch admission", async () => {
    const firstNav = deferred<void>();
    const cancellation = deferred<boolean>();
    const commands: string[] = [];
    invokeMock.mockImplementation((command, args) => {
      commands.push(command);
      if (command === "scraper_navigate" && (args as { url: string }).url === "https://source.test/first") {
        return firstNav.promise;
      }
      if (command === "scraper_cancel_executor") return cancellation.promise;
      if (command === "webview_fetch") {
        return Promise.resolve(response((args as { url: string }).url));
      }
      return Promise.resolve(undefined);
    });

    const controller = new AbortController();
    const nav1 = invokeDesktopNavigation(
      { sourceId: "source", timeoutMs: 30_000, url: "https://source.test/first", userAgent: null },
      controller.signal,
    );
    controller.abort();
    await expect(nav1).rejects.toMatchObject({ name: "AbortError" });

    const nav2 = invokeDesktopNavigation({
      sourceId: "source",
      timeoutMs: 30_000,
      url: "https://source.test/second",
      userAgent: null,
    });
    const fetchAfter = fetchRequest("after-nav");
    await Promise.resolve();
    expect(commands).toEqual(["scraper_navigate", "scraper_cancel_executor"]);

    firstNav.reject(new Error("cancelled"));
    await Promise.resolve();
    expect(commands).toEqual(["scraper_navigate", "scraper_cancel_executor"]);

    cancellation.resolve(true);
    await Promise.all([nav2, fetchAfter]);
    expect(commands).toEqual([
      "scraper_navigate",
      "scraper_cancel_executor",
      "scraper_navigate",
      "webview_fetch",
    ]);
  });

  it("serializes desktop webview_extract cancellation before admitting the next extract or fetch", async () => {
    const activeExtract = deferred<string>();
    const cancellation = deferred<boolean>();
    const commands: string[] = [];
    invokeMock.mockImplementation((command, args) => {
      commands.push(command);
      if (command === "webview_extract" && (args as { url: string }).url === "https://source.test/ch1") {
        return activeExtract.promise;
      }
      if (command === "scraper_cancel_executor") return cancellation.promise;
      if (command === "webview_extract") return Promise.resolve("ch2");
      return Promise.resolve(response((args as { url: string }).url));
    });

    const controller = new AbortController();
    const first = desktopWebviewExtract({
      beforeScript: null,
      captureResources: true,
      scraperExecutor: "pool:0",
      signal: controller.signal,
      sourceId: "source",
      timeoutMs: 30_000,
      url: "https://source.test/ch1",
      userAgent: null,
    });
    controller.abort();
    await expect(first).rejects.toMatchObject({ name: "AbortError" });

    const second = desktopWebviewExtract({
      beforeScript: null,
      captureResources: true,
      scraperExecutor: "pool:0",
      signal: undefined,
      sourceId: "source",
      timeoutMs: 30_000,
      url: "https://source.test/ch2",
      userAgent: null,
    });
    await Promise.resolve();
    expect(commands).toEqual(["webview_extract", "scraper_cancel_executor"]);

    activeExtract.reject(new Error("cancelled"));
    cancellation.resolve(true);
    await expect(second).resolves.toBe("ch2");
    expect(commands).toEqual([
      "webview_extract",
      "scraper_cancel_executor",
      "webview_extract",
    ]);
  });

  it("waits for windowsSiteBrowser.hide() before starting subsequent immediate fetches", async () => {
    const hiding = deferred<void>();
    const commands: string[] = [];
    invokeMock.mockImplementation((command, args) => {
      commands.push(command);
      if (command === "scraper_hide") return hiding.promise;
      if (command === "webview_fetch") {
        return Promise.resolve(response((args as { url: string }).url));
      }
      return Promise.resolve(true);
    });

    const hidePromise = windowsSiteBrowser.hide();
    await Promise.resolve();
    const nextFetch = fetchRequest("after-hide");
    await Promise.resolve();
    expect(commands).toEqual(["scraper_hide"]);

    hiding.resolve();
    await Promise.all([hidePromise, nextFetch]);
    expect(commands).toEqual(["scraper_hide", "webview_fetch"]);
  });

  it("does not invoke scraper_cancel_executor when aborting takeCapturedMediaHandle", async () => {
    const lookup = deferred<null>();
    invokeMock.mockImplementation((command) => {
      if (command === "scraper_take_captured_resource_handle") return lookup.promise;
      return Promise.resolve(true);
    });
    const controller = new AbortController();
    const pending = takeCapturedMediaHandle("https://cdn.test/image.png", {
      scraperExecutor: "pool:0",
      signal: controller.signal,
      sourceId: "source",
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(invokeMock.mock.calls.map(([command]) => command)).toEqual([
      "scraper_take_captured_resource_handle",
    ]);
    lookup.resolve(null);
  });
});
