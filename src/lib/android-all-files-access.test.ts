import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AndroidAllFilesAccessRequiredError,
  ensureAndroidAllFilesAccess,
} from "./android-all-files-access";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("ensureAndroidAllFilesAccess", () => {
  it("resolves without opening settings when the host does not require All files access or already grants it", async () => {
    await expect(ensureAndroidAllFilesAccess()).resolves.toBeUndefined();

    const request = vi.fn(() => true);
    vi.stubGlobal("window", Object.assign(new EventTarget(), {
      __NoreaAndroidAllFilesAccess: {
        isSupported: () => true,
        isGranted: () => true,
        request,
      },
    }));
    await expect(ensureAndroidAllFilesAccess()).resolves.toBeUndefined();
    expect(request).not.toHaveBeenCalled();
  });

  it("throws AndroidAllFilesAccessRequiredError when the Android settings screen cannot open", async () => {
    vi.stubGlobal("window", Object.assign(new EventTarget(), {
      __NoreaAndroidAllFilesAccess: {
        isSupported: () => true,
        isGranted: () => false,
        request: () => false,
      },
    }));

    await expect(ensureAndroidAllFilesAccess()).rejects.toBeInstanceOf(
      AndroidAllFilesAccessRequiredError,
    );
  });

  it("resolves once granted on resume and throws AndroidAllFilesAccessRequiredError when still denied", async () => {
    let granted = false;
    const win = Object.assign(new EventTarget(), {
      __NoreaAndroidAllFilesAccess: {
        isSupported: () => true,
        isGranted: () => granted,
        request: () => true,
      },
    });
    vi.stubGlobal("window", win);

    const denied = ensureAndroidAllFilesAccess();
    win.dispatchEvent(new Event("norea-app-resumed"));
    await expect(denied).rejects.toBeInstanceOf(AndroidAllFilesAccessRequiredError);

    const approved = ensureAndroidAllFilesAccess();
    granted = true;
    win.dispatchEvent(new Event("norea-app-resumed"));
    await expect(approved).resolves.toBeUndefined();
  });
});
