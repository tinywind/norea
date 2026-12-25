import { Children, cloneElement, isValidElement, useEffect, useState, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as sourceAccessCoordinator from "../lib/tasks/source-access-coordinator";
import { taskScheduler } from "../lib/tasks/scheduler";
import { useSiteBrowserStore } from "../store/site-browser";
import { BlockingLoadingOverlay, PageHeader } from "./AppFrame";
import { SiteBrowserOverlay } from "./SiteBrowserOverlay";
import { SiteBrowserAddressBar } from "./SiteBrowserAddressBar";

const platformMocks = vi.hoisted(() => ({
  name: "android" as const,
  navigate: vi.fn(), hide: vi.fn(), boundsFor: vi.fn(() => null),
  setBounds: vi.fn(), currentOrigin: vi.fn(), currentUrl: vi.fn(),
}));
vi.mock("../lib/site-browser", () => ({ getSiteBrowserPlatform: () => platformMocks }));

vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useCallback: (callback: unknown) => callback,
  useEffect: vi.fn(),
  useId: () => "loading-label",
  useRef: (initial: unknown) => ({ current: initial }),
  useState: vi.fn((initial: unknown) => [initial, vi.fn()]),
}));
vi.mock("../i18n", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("../store/site-browser", async (importOriginal) => {
  const { useSiteBrowserStore: store } =
    await importOriginal<typeof import("../store/site-browser")>();
  return {
    useSiteBrowserStore: Object.assign(
      (selector: (state: ReturnType<typeof store.getState>) => unknown) =>
        selector(store.getState()),
      store,
    ),
  };
});

interface ControlProps {
  backDisabled?: boolean;
  backLabel?: string;
  children?: ReactNode;
  disabled?: boolean;
  label?: string;
  onBack?: () => unknown;
  onClick?: () => unknown;
}

function findControl(
  node: ReactNode,
  label: string,
): ReactElement<ControlProps> | undefined {
  if (!isValidElement<ControlProps>(node)) return undefined;
  // The page header draws its leading back button from these props.
  if (node.props.onBack && node.props.backLabel === label) {
    return cloneElement(node, {
      disabled: node.props.backDisabled,
      label,
      onClick: node.props.onBack,
    });
  }
  if (
    node.props.onClick &&
    (node.props.label === label || node.props.children === label)
  ) {
    return node;
  }
  for (const child of Children.toArray(node.props.children)) {
    const match = findControl(child, label);
    if (match) return match;
  }
  return undefined;
}

function openBrowser(phase: "queued" | "loading" | "ready" | "error") {
  useSiteBrowserStore.getState().queueAt(
    "source-a",
    "https://source.test/chapter/1",
    "browser-task",
    {
      mode: "source-access",
      challenge: { kind: "captcha", url: "https://source.test/chapter/1" },
      revision: 3,
      scopeKey: "plugin:source-a:site:source.test",
      sourceName: "Source A",
    },
  );
  useSiteBrowserStore.setState({ phase });
  return SiteBrowserOverlay();
}

describe("source access browser controls", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    useSiteBrowserStore.getState().hide();
  });

  it.each(["queued", "loading", "ready", "error"] as const)("closes a %s browser without requesting verification", (phase) => {
    const close = findControl(openBrowser(phase), "sourceAccess.closeKeepPaused");
    expect(close).toBeDefined();
    expect(close!.props.disabled).not.toBe(true);
    close!.props.onClick!();

    expect(useSiteBrowserStore.getState()).toMatchObject({
      completion: { outcome: "keep-paused", taskId: "browser-task", revision: 3 },
      visible: false,
    });
  });

  it.each(["queued", "loading", "ready", "error"] as const)("removes the pending task's blocking overlay while the browser is %s", (phase) => {
    const renderLoading = () => BlockingLoadingOverlay({ label: "Loading source" });
    expect(renderLoading()).not.toBeNull();

    const close = findControl(openBrowser(phase), "sourceAccess.closeKeepPaused");
    expect(renderLoading()).toBeNull();

    close!.props.onClick!();
    expect(renderLoading()).not.toBeNull();
  });

  it("keeps the explicit pause action after authentication", () => {
    const pause = findControl(openBrowser("ready"), "sourceAccess.keepPaused");
    expect(pause).toBeDefined();
    pause!.props.onClick!();
    expect(useSiteBrowserStore.getState().completion?.outcome).toBe("keep-paused");
  });

  it("retries the blocked source after authentication redirects to another hostname", async () => {
    openBrowser("ready");
    const state = useSiteBrowserStore.getState();
    vi.mocked(useState)
      .mockReturnValueOnce([false, vi.fn()])
      .mockReturnValueOnce([{
        openSequence: state.openSequence,
        origin: "https://source-new.test",
        revision: 3,
        sourceId: "source-a",
        taskId: "browser-task",
        url: "https://source-new.test/",
      }, vi.fn()]);
    platformMocks.currentOrigin.mockResolvedValue("https://source-new.test");
    const originalSnapshot = taskScheduler.getSnapshot();
    vi.spyOn(taskScheduler, "getSnapshot").mockReturnValue({
      ...originalSnapshot,
      sourceAccessBlocks: [{
        challenge: { kind: "captcha", url: "https://source.test/chapter/1" },
        detectedAt: Date.now(),
        revision: 3,
        scopeKey: "plugin:source-a:site:source.test",
        sourceId: "source-a",
        verificationRequested: false,
      }],
    });
    const begin = vi.spyOn(taskScheduler, "beginSourceAccessVerification")
      .mockReturnValue(true);
    const verify = findControl(SiteBrowserOverlay(), "sourceAccess.verifyAndResume")!;

    expect(verify.props.disabled).toBe(false);
    verify.props.onClick!();
    await vi.waitFor(() => expect(begin).toHaveBeenCalledWith("plugin:source-a:site:source.test", { clearIfIdle: true }));
    expect(begin).not.toHaveBeenCalledWith("plugin:source-a:site:source-new.test");
    expect(useSiteBrowserStore.getState()).toMatchObject({
      completion: { outcome: "verify", taskId: "browser-task", revision: 3 },
      visible: false,
    });
  });

  it("keeps the challenge and close action after a manual address change", () => {
    const view = openBrowser("ready")!;
    const bar = Children.toArray(view.props.children).find(
      (child): child is ReactElement<{ onNavigate: (url: string) => void }> =>
        isValidElement(child) && child.type === SiteBrowserAddressBar,
    );
    expect(bar).toBeDefined();
    bar!.props.onNavigate("https://other.test/login");
    expect(useSiteBrowserStore.getState()).toMatchObject({
      visible: true,
      phase: "loading",
      currentUrl: "https://other.test/login",
      taskId: "browser-task",
      sourceId: "source-a",
      context: { mode: "source-access", revision: 3, scopeKey: "plugin:source-a:site:source.test" },
    });
    findControl(SiteBrowserOverlay(), "sourceAccess.closeKeepPaused")!.props.onClick!();
    expect(useSiteBrowserStore.getState().completion?.outcome).toBe("keep-paused");
  });

  it.each(["queued", "loading", "ready", "error"] as const)("keeps dismiss available while %s with an empty queue", (phase) => {
    vi.spyOn(taskScheduler, "hasQueuedSourceAccessWork").mockReturnValue(false);
    const cancel = vi.spyOn(sourceAccessCoordinator, "cancelSourceAccessWait")
      .mockReturnValue(true);
    const dismiss = findControl(
      openBrowser(phase),
      "sourceAccess.dismissBlock",
    );

    expect(dismiss).toBeDefined();
    expect(dismiss!.props.disabled).not.toBe(true);
    dismiss!.props.onClick!();
    expect(cancel).toHaveBeenCalledWith("plugin:source-a:site:source.test", 3);
  });

  it("shows skip instead of dismiss when queued work is blocked", () => {
    vi.spyOn(taskScheduler, "hasQueuedSourceAccessWork").mockReturnValue(true);
    const cancel = vi.spyOn(sourceAccessCoordinator, "cancelSourceAccessWait")
      .mockReturnValue(true);
    const forceStop = findControl(
      openBrowser("ready"),
      "sourceAccess.forceStopAndContinue",
    );

    expect(forceStop).toBeDefined();
    expect(findControl(SiteBrowserOverlay(), "sourceAccess.dismissBlock")).toBeUndefined();
    forceStop!.props.onClick!();
    expect(cancel).toHaveBeenCalledWith("plugin:source-a:site:source.test", 3);
  });
});

function textOf(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!isValidElement<{ children?: ReactNode }>(node)) return "";
  return Children.toArray(node.props.children).map(textOf).join(" ");
}

function findByType(node: ReactNode, type: unknown): ReactElement<{ children?: ReactNode }> | undefined {
  if (!isValidElement<{ children?: ReactNode }>(node)) return undefined;
  if (node.type === type) return node;
  for (const child of Children.toArray(node.props.children)) {
    const match = findByType(child, type);
    if (match) return match;
  }
  return undefined;
}

function headerTitle(node: ReactNode): ReactNode {
  const header = findByType(node, PageHeader);
  expect(header?.props).toMatchObject({ titleElement: "h2", titleId: "norea-site-browser-title" });
  return (header?.props as { title?: ReactNode } | undefined)?.title;
}

describe("site browser chrome", () => {
  afterEach(() => {
    useSiteBrowserStore.getState().hide();
  });

  it("titles a plain site browser with the page host and closes it with a plain close", () => {
    openBrowser("ready");
    useSiteBrowserStore.setState({ context: { mode: "browse" } });
    const view = SiteBrowserOverlay();
    expect(textOf(headerTitle(view))).toBe("source.test");
    expect(findControl(view, "siteBrowser.close")).toBeDefined();
    expect(findControl(view, "sourceAccess.verifyAndResume")).toBeUndefined();
  });

  it("offers Verify and resume, Keep paused and Dismiss for an idle access check", () => {
    const view = openBrowser("ready");
    expect(textOf(headerTitle(view))).toContain("sourceAccess.captchaTitle");
    for (const label of [
      "sourceAccess.verifyAndResume",
      "sourceAccess.keepPaused",
      "sourceAccess.dismissBlock",
    ]) {
      expect(findControl(view, label)).toBeDefined();
    }
  });
});

describe("site browser navigation failure effect", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    platformMocks.navigate.mockReset();
    platformMocks.hide.mockResolvedValue(undefined);
    vi.spyOn(console, "error").mockImplementation(() => {});
    useSiteBrowserStore.getState().hide();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    useSiteBrowserStore.getState().hide();
  });

  function runNavigationEffect() {
    vi.mocked(useEffect).mockClear();
    SiteBrowserOverlay();
    const effect = vi.mocked(useEffect).mock.calls.find(
      ([, deps]) => deps?.length === 10 && deps.includes(platformMocks) && deps.includes("loading"),
    );
    expect(effect).toBeDefined();
    effect![0]();
  }

  it.each(["browse", "source-access"] as const)("keeps a failed %s browser open with retry", async (mode) => {
    openBrowser("loading");
    if (mode === "browse") useSiteBrowserStore.setState({ context: { mode } });
    platformMocks.navigate.mockRejectedValueOnce(new Error("net::ERR_CONNECTION_CLOSED"));
    const sequence = useSiteBrowserStore.getState().openSequence;
    runNavigationEffect();
    await vi.waitFor(() => expect(useSiteBrowserStore.getState().phase).toBe("error"));
    expect(useSiteBrowserStore.getState()).toMatchObject({
      visible: true, taskId: "browser-task", sourceId: "source-a",
      navigationError: "net::ERR_CONNECTION_CLOSED", completion: null,
    });
    expect(platformMocks.hide).toHaveBeenCalledOnce();
    const view = SiteBrowserOverlay();
    if (mode === "source-access") {
      expect(findControl(view, "sourceAccess.verifyAndResume")?.props.disabled).toBe(true);
    }
    const retry = findControl(view, "common.retry");
    expect(retry).toBeDefined();
    retry!.props.onClick!();
    expect(useSiteBrowserStore.getState()).toMatchObject({
      phase: "loading", navigationError: null, taskId: "browser-task",
      openSequence: sequence + 1, currentUrl: "https://source.test/chapter/1", forceNavigation: true,
    });
  });

  it.each(["browse", "source-access"] as const)("forces an explicit same-address submission after the initial %s handoff", async (mode) => {
    vi.stubGlobal("window", { setTimeout: vi.fn(() => 0), clearTimeout: vi.fn() });
    openBrowser("loading");
    if (mode === "browse") useSiteBrowserStore.setState({ context: { mode } });
    platformMocks.navigate.mockResolvedValue(undefined);
    runNavigationEffect();
    await vi.waitFor(() => expect(useSiteBrowserStore.getState().phase).toBe("ready"));
    expect(platformMocks.navigate).toHaveBeenNthCalledWith(1,
      "source-a", "https://source.test/chapter/1",
      expect.objectContaining({ forceNavigation: false }),
    );
    const view = SiteBrowserOverlay()!;
    const bar = Children.toArray(view.props.children).find(
      (child): child is ReactElement<{ onNavigate: (url: string) => void }> =>
        isValidElement(child) && child.type === SiteBrowserAddressBar,
    );
    expect(bar).toBeDefined();
    bar!.props.onNavigate("https://source.test/chapter/1");
    runNavigationEffect();
    await vi.waitFor(() => expect(useSiteBrowserStore.getState().phase).toBe("ready"));
    expect(platformMocks.navigate).toHaveBeenCalledTimes(2);
    expect(platformMocks.navigate).toHaveBeenNthCalledWith(2,
      "source-a", "https://source.test/chapter/1",
      expect.objectContaining({ forceNavigation: true }),
    );
    expect(useSiteBrowserStore.getState()).toMatchObject({
      visible: true, sourceId: "source-a", taskId: "browser-task", context: { mode },
    });
  });

  it.each(["replaced", "closed"])("ignores a stale failure after navigation is %s", async (next) => {
    openBrowser("loading");
    let reject!: (error: Error) => void;
    platformMocks.navigate.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
    runNavigationEffect();
    const store = useSiteBrowserStore.getState();
    if (next === "closed") store.hide();
    else {
      store.markReady("browser-task");
      store.navigateTo("browser-task", "https://other.test/");
    }
    reject(new Error("old navigation failed"));
    await Promise.resolve();
    await Promise.resolve();
    expect(platformMocks.hide).not.toHaveBeenCalled();
    expect(useSiteBrowserStore.getState()).toMatchObject(next === "closed"
      ? { visible: false, phase: "closed" }
      : { visible: true, phase: "loading", currentUrl: "https://other.test/" });
  });
});
