import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AndroidAllFilesAccessRequiredError } from "../android-all-files-access";

const mocks = vi.hoisted(() => ({
  android: true,
  tauri: true,
  invoke: vi.fn<(command: string, args?: Record<string, unknown>) => Promise<unknown>>(),
  open: vi.fn<() => Promise<string | string[] | null>>(),
  cancelWorkMetadataRecovery: vi.fn(),
  startWorkMetadataRecovery: vi.fn<(rebuild?: boolean) => void>(),
  invalidateAllNovelCoverSources: vi.fn(),
  syncStoredPluginVpnProfiles: vi.fn<() => Promise<void>>(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: mocks.open,
}));
vi.mock("../tauri-runtime", () => ({
  isAndroidRuntime: () => mocks.android,
  isTauriRuntime: () => mocks.tauri,
}));
vi.mock("../novel-cover-storage", () => ({
  invalidateAllNovelCoverSources: mocks.invalidateAllNovelCoverSources,
}));
vi.mock("../../db/client", () => ({
  cancelWorkMetadataRecovery: mocks.cancelWorkMetadataRecovery,
  startWorkMetadataRecovery: mocks.startWorkMetadataRecovery,
}));
vi.mock("../plugin-vpn/profiles", () => ({
  syncStoredPluginVpnProfiles: mocks.syncStoredPluginVpnProfiles,
}));

import { selectChapterMediaStorageRoot } from "./storage-root";

beforeEach(() => {
  mocks.android = true;
  mocks.tauri = true;
  mocks.invoke.mockReset();
  mocks.open.mockReset();
  mocks.cancelWorkMetadataRecovery.mockReset();
  mocks.startWorkMetadataRecovery.mockReset();
  mocks.invalidateAllNovelCoverSources.mockReset();
  mocks.syncStoredPluginVpnProfiles.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("selectChapterMediaStorageRoot", () => {
  it("requests Android All files access before opening the native folder picker", async () => {
    let granted = false;
    const request = vi.fn(() => true);
    const win = Object.assign(new EventTarget(), {
      __NoreaAndroidAllFilesAccess: {
        isSupported: () => true,
        isGranted: () => granted,
        request,
      },
    });
    vi.stubGlobal("window", win);

    const pickedRoot = "content://com.android.externalstorage.documents/tree/primary%3ANorea";
    mocks.invoke.mockResolvedValueOnce(pickedRoot);

    const pending = selectChapterMediaStorageRoot();
    expect(request).toHaveBeenCalledTimes(1);
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(mocks.cancelWorkMetadataRecovery).not.toHaveBeenCalled();

    granted = true;
    win.dispatchEvent(new Event("norea-app-resumed"));

    await expect(pending).resolves.toBe(pickedRoot);
    expect(mocks.cancelWorkMetadataRecovery).toHaveBeenCalledTimes(1);
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith("chapter_media_pick_storage_root");
    expect(mocks.startWorkMetadataRecovery).toHaveBeenCalledExactlyOnceWith(true);
    expect(mocks.invalidateAllNovelCoverSources).toHaveBeenCalledTimes(1);
    expect(mocks.syncStoredPluginVpnProfiles).toHaveBeenCalledTimes(1);
  });

  it("stops before invoking the Android picker when All files access stays denied", async () => {
    const request = vi.fn(() => true);
    const win = Object.assign(new EventTarget(), {
      __NoreaAndroidAllFilesAccess: {
        isSupported: () => true,
        isGranted: () => false,
        request,
      },
    });
    vi.stubGlobal("window", win);

    const pending = selectChapterMediaStorageRoot();
    expect(request).toHaveBeenCalledTimes(1);
    win.dispatchEvent(new Event("norea-app-resumed"));

    await expect(pending).rejects.toBeInstanceOf(AndroidAllFilesAccessRequiredError);
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(mocks.cancelWorkMetadataRecovery).not.toHaveBeenCalled();
    expect(mocks.startWorkMetadataRecovery).not.toHaveBeenCalled();
  });
});
