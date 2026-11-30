import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useContentSyncStore } from "../../store/content-sync";
import { useUserStateStore } from "../../store/user-state";
import { runBeforeAppSuspend } from "../app-lifecycle";
import {
  getSyncRuntimeSnapshot,
  resetSyncRuntimeForTests,
} from "../tasks/sync-runtime";
import {
  createReaderPendingProgressTracker,
  registerReaderProgressSuspendFlush,
} from "./progress-lifecycle";

describe("reader progress lifecycle", () => {
  let fakeDocument: EventTarget & { visibilityState: DocumentVisibilityState };

  beforeEach(() => {
    resetSyncRuntimeForTests();
    useContentSyncStore.setState({ serverUrl: "http://sync.example" });
    useUserStateStore.setState({
      enabledByServer: { "http://sync.example": true },
      runtimeByServer: {},
    });
    fakeDocument = Object.assign(new EventTarget(), {
      visibilityState: "visible" as DocumentVisibilityState,
    });
    vi.stubGlobal("document", fakeDocument);
    vi.stubGlobal("window", new EventTarget());
  });

  afterEach(() => {
    resetSyncRuntimeForTests();
    useContentSyncStore.setState({ serverUrl: "" });
    useUserStateStore.setState({ enabledByServer: {}, runtimeByServer: {} });
    vi.unstubAllGlobals();
  });

  it("tracks pending progress state idempotently in sync runtime", () => {
    const tracker = createReaderPendingProgressTracker();
    tracker.setPending(false);
    expect(getSyncRuntimeSnapshot().hasPendingBackgroundUpload).toBe(false);

    tracker.setPending(true);
    expect(getSyncRuntimeSnapshot().hasPendingBackgroundUpload).toBe(true);

    tracker.setPending(false);
    expect(getSyncRuntimeSnapshot().hasPendingBackgroundUpload).toBe(false);
  });

  it("flushes on app deactivation, before-suspend flush, and pagehide until unregistered", async () => {
    const onFlush = vi.fn();
    const unregister = registerReaderProgressSuspendFlush(onFlush);

    fakeDocument.visibilityState = "visible";
    fakeDocument.dispatchEvent(new Event("visibilitychange"));
    expect(onFlush).not.toHaveBeenCalled();

    fakeDocument.visibilityState = "hidden";
    fakeDocument.dispatchEvent(new Event("visibilitychange"));
    expect(onFlush).toHaveBeenCalledTimes(1);

    await runBeforeAppSuspend(1_000);
    expect(onFlush).toHaveBeenCalledTimes(2);

    window.dispatchEvent(new Event("pagehide"));
    expect(onFlush).toHaveBeenCalledTimes(3);

    unregister();
    fakeDocument.dispatchEvent(new Event("visibilitychange"));
    await runBeforeAppSuspend(1_000);
    window.dispatchEvent(new Event("pagehide"));
    expect(onFlush).toHaveBeenCalledTimes(3);
  });
});
