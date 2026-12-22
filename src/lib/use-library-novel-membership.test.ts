import { describe, expect, it } from "vitest";
import { createLibraryNovelMembershipLookup } from "./use-library-novel-membership";

describe("createLibraryNovelMembershipLookup", () => {
  it("matches library works by path or case-insensitive sourceNovelId within the same plugin", () => {
    const isInLibrary = createLibraryNovelMembershipLookup([
      { pluginId: "source-a", path: "/old-slug/123", sourceNovelId: "Work-123" },
      { pluginId: "source-b", path: "/path-only", sourceNovelId: null },
      { pluginId: "source-c", path: "/blank-id", sourceNovelId: "   " },
    ]);

    expect(isInLibrary("source-a", "/old-slug/123")).toBe(true);
    expect(isInLibrary("source-a", "/new-slug/123", "work-123")).toBe(true);
    expect(isInLibrary("source-a", "/new-slug/123", " WORK-123 ")).toBe(true);
    expect(isInLibrary("source-b", "/new-slug/123", "work-123")).toBe(false);
    expect(isInLibrary("source-b", "/path-only")).toBe(true);
    expect(isInLibrary("source-b", "/other", null)).toBe(false);
    expect(isInLibrary("source-c", "/other", "   ")).toBe(false);
  });
});
