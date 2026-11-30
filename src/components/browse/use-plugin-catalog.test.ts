import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Plugin } from "../../lib/plugins/types";

const toastMocks = vi.hoisted(() => ({
  showSettingsToast: vi.fn(),
}));

vi.mock("../settings/settings-toast", () => ({
  showSettingsToast: toastMocks.showSettingsToast,
}));

import { reportAutomaticExtensionUpdates } from "./use-plugin-catalog";

const makePlugin = (id: string): Plugin => ({ id, name: id }) as Plugin;

describe("reportAutomaticExtensionUpdates", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("reports updated and failed counts via settings toasts", () => {
    reportAutomaticExtensionUpdates([
      { plugin: makePlugin("ok-1") },
      { plugin: makePlugin("broken-1"), error: new Error("failed") },
    ]);

    expect(toastMocks.showSettingsToast).toHaveBeenCalledTimes(2);
    expect(toastMocks.showSettingsToast).toHaveBeenNthCalledWith(
      1,
      "ok",
      expect.any(String),
    );
    expect(toastMocks.showSettingsToast).toHaveBeenNthCalledWith(
      2,
      "danger",
      expect.any(String),
      expect.any(String),
    );
  });

  it("emits no toast when there are no update outcomes", () => {
    reportAutomaticExtensionUpdates([]);
    expect(toastMocks.showSettingsToast).not.toHaveBeenCalled();
  });
});
