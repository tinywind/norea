import { afterEach, describe, expect, it, vi } from "vitest";
import { PluginSandboxError, loadPlugin } from "./sandbox";

describe("loadPlugin", () => {
  it("returns the default export from a CommonJS plugin", () => {
    const source = `
      module.exports.default = {
        id: "test-plugin",
        name: "Test",
        version: "1.0.0",
      };
    `;
    const plugin = loadPlugin(source);
    expect(plugin).toMatchObject({
      id: "test-plugin",
      name: "Test",
      version: "1.0.0",
    });
  });

  it("throws PluginSandboxError when no default export is set", () => {
    expect(() => loadPlugin("module.exports = { id: 'test' };")).toThrow(
      PluginSandboxError,
    );
  });

  it("throws PluginSandboxError on a syntax error", () => {
    expect(() => loadPlugin("const x = ;")).toThrow(PluginSandboxError);
  });

  it("forwards required modules through resolveRequire", () => {
    const source = `
      const helper = require("@libs/test-helper");
      module.exports.default = { id: helper.id() };
    `;
    const plugin = loadPlugin(source, {
      resolveRequire: (id) => {
        if (id === "@libs/test-helper") {
          return { id: () => "resolved-id" };
        }
        throw new Error(`unexpected require: ${id}`);
      },
    });
    expect(plugin.id).toBe("resolved-id");
  });

  it("default resolveRequire rejects every module id", () => {
    const source = `require("anything"); module.exports.default = {};`;
    expect(() => loadPlugin(source)).toThrow(PluginSandboxError);
  });

  it("supports the TS-compiled `exports.default = ...` pattern", () => {
    const source = `
      Object.defineProperty(exports, "__esModule", { value: true });
      exports.default = { id: "ts-plugin", name: "TS", version: "1" };
    `;
    const plugin = loadPlugin(source);
    expect(plugin.id).toBe("ts-plugin");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("includes the underlying cause in the error message", () => {
    const source = `throw new Error("boom inside plugin");`;
    try {
      loadPlugin(source);
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(PluginSandboxError);
      expect((error as Error).message).toContain("boom inside plugin");
    }
  });

  it("rejects plugin fetch calls lazily with PluginSandboxError when options.fetch is omitted", async () => {
    const globalFetchSpy = vi.spyOn(globalThis, "fetch");
    const source = `
      module.exports.default = {
        id: "no-fetch-plugin",
        runFetch: () => fetch("https://source.test/page"),
      };
    `;
    const plugin = loadPlugin(source) as unknown as {
      id: string;
      runFetch: () => Promise<Response>;
    };
    expect(plugin.id).toBe("no-fetch-plugin");
    await expect(plugin.runFetch()).rejects.toThrow(PluginSandboxError);
    expect(globalFetchSpy).not.toHaveBeenCalled();
  });

  it("forwards plugin fetch calls through options.fetch when provided", async () => {
    const response = new Response("ok");
    const fetchShim = vi.fn(async () => response);
    const source = `
      module.exports.default = {
        id: "fetch-plugin",
        runFetch: () => fetch("https://source.test/page"),
      };
    `;
    const plugin = loadPlugin(source, { fetch: fetchShim }) as unknown as {
      runFetch: () => Promise<Response>;
    };
    await expect(plugin.runFetch()).resolves.toBe(response);
    expect(fetchShim).toHaveBeenCalledWith("https://source.test/page");
  });
});
