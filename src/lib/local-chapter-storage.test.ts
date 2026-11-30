import { afterEach, beforeEach, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("./tauri-runtime", () => ({ isTauriRuntime: () => true, isAndroidRuntime: () => false }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

import {
  clearAuthoritativeStorageDirs,
  rememberAuthoritativeChapterStorageDir,
  resolvedChapterStorageDir,
} from "./chapter-storage-resolution";
import {
  repairLocalNovelChapterOrderStorage,
  reorderLocalNovelChaptersWithStorage,
} from "./local-chapter-storage";

const novel = { id: 1, pluginId: "local", path: "local" };

beforeEach(() => {
  vi.clearAllMocks();
  clearAuthoritativeStorageDirs();
  rememberAuthoritativeChapterStorageDir(1, "contents/local/local/1");
  rememberAuthoritativeChapterStorageDir(2, "contents/local/local/2");
});

afterEach(() => {
  clearAuthoritativeStorageDirs();
});

it("routes local chapter reorder through the atomic Rust command and applies directory effects", async () => {
  invokeMock.mockResolvedValueOnce({
    value: null,
    effects: {
      chapterDirectories: [
        { chapterId: 2, directory: "contents/local/local/1" },
        { chapterId: 1, directory: "contents/local/local/2" },
      ],
    },
  });

  await reorderLocalNovelChaptersWithStorage(novel, [2, 1]);

  expect(invokeMock).toHaveBeenCalledTimes(1);
  expect(invokeMock).toHaveBeenCalledWith("db_novel_reorder_local_chapters", {
    novelId: 1,
    chapterIds: [2, 1],
  });
  expect(resolvedChapterStorageDir(1)).toBe("contents/local/local/2");
  expect(resolvedChapterStorageDir(2)).toBe("contents/local/local/1");
});

it("keeps previous chapter directory cache untouched when atomic Rust reorder fails and rolls back", async () => {
  invokeMock.mockRejectedValueOnce(new Error("chapter media: relocate failed"));

  await expect(
    reorderLocalNovelChaptersWithStorage(novel, [2, 1]),
  ).rejects.toThrow("chapter media: relocate failed");

  expect(resolvedChapterStorageDir(1)).toBe("contents/local/local/1");
  expect(resolvedChapterStorageDir(2)).toBe("contents/local/local/2");
});

it("routes local chapter renumber repair through the atomic Rust command and skips non-local novels", async () => {
  invokeMock
    .mockResolvedValueOnce({ id: 9, pluginId: "source", path: "/remote", isLocal: false })
    .mockResolvedValueOnce({ id: 1, pluginId: "local", path: "local", isLocal: true })
    .mockResolvedValueOnce({
      value: { rowsAffected: 2 },
      effects: {
        chapterDirectories: [
          { chapterId: 1, directory: "contents/local/local/1" },
          { chapterId: 2, directory: "contents/local/local/2" },
        ],
      },
    });

  await repairLocalNovelChapterOrderStorage(9);
  expect(invokeMock).toHaveBeenCalledTimes(1);

  await repairLocalNovelChapterOrderStorage(1);
  expect(invokeMock).toHaveBeenNthCalledWith(2, "db_novel_get_by_id", { id: 1, mode: "queued" });
  expect(invokeMock).toHaveBeenNthCalledWith(3, "db_novel_renumber_local_chapters", {
    novelId: 1,
  });
});
