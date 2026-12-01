import { beforeEach, expect, it, vi } from "vitest";
import { listIncomingMigrationSummaries } from "./migration-feed-state";
vi.mock("./migration-feed-state", () => ({ listIncomingMigrationSummaries: vi.fn(async () => []) }));
import {
  listNovelMigrations,
  readChapterDeletionExclusionsCache,
  readWorkDeletionExclusionsCache,
  recordContentSourceDownload,
  writeChapterDeletionExclusionsCache,
  writeWorkDeletionExclusionsCache,
} from "../../db/queries/content-sync";
import { useContentSyncStore } from "../../store/content-sync";
import {
  clearServerWorkDeletionExclusion,
  publishNovelMigrationSourceHold,
  readServerChapterDeletionExclusions,
  readServerWorkDeletionExclusions,
  recordChapterSourceDownload,
  recordServerWorkDeletionExclusion,
  setServerChapterDeletionExclusion,
  withServerWorkDeletionExclusions,
} from "./deletion-exclusions";

vi.mock("../../db/queries/content-sync", () => ({
  listNovelMigrations: vi.fn(async () => []),
  isNovelMigrationSourceHeld: vi.fn(async () => false),
  readWorkDeletionExclusionsCache: vi.fn(),
  writeWorkDeletionExclusionsCache: vi.fn(),
  readChapterDeletionExclusionsCache: vi.fn(),
  writeChapterDeletionExclusionsCache: vi.fn(),
  recordContentSourceDownload: vi.fn(async () => 1),
}));
const memory = new Map<string, string>();
beforeEach(() => {
  memory.clear(); vi.clearAllMocks();
  vi.mocked(listIncomingMigrationSummaries).mockResolvedValue([]);
  vi.mocked(listNovelMigrations).mockResolvedValue([]);
  vi.mocked(readWorkDeletionExclusionsCache).mockImplementation(async server => {
    const raw = memory.get(`norea-content-work-deletions:${server}`);
    return raw ? JSON.parse(raw) : null;
  });
  vi.mocked(writeWorkDeletionExclusionsCache).mockImplementation(async (server, value) => {
    memory.set(`norea-content-work-deletions:${server}`, JSON.stringify(value));
  });
  vi.mocked(readChapterDeletionExclusionsCache).mockImplementation(async server => {
    const raw = memory.get(`norea-content-deletions:${server}`);
    return raw ? JSON.parse(raw) : null;
  });
  vi.mocked(writeChapterDeletionExclusionsCache).mockImplementation(async (server, value) => {
    memory.set(`norea-content-deletions:${server}`, JSON.stringify(value));
  });
});

it("includes a deletion recorded before a new subscriber while its persistence is pending", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  vi.mocked(writeWorkDeletionExclusionsCache).mockImplementationOnce(async (server, value) => {
    await gate;
    memory.set(`norea-content-work-deletions:${server}`, JSON.stringify(value));
  });
  const deletion = recordServerWorkDeletionExclusion("http://server", { pluginId: "source", novelId: "book" });
  await vi.waitFor(() => expect(writeWorkDeletionExclusionsCache).toHaveBeenCalledOnce());
  const observed = withServerWorkDeletionExclusions("http://server/", async excluded => {
    await gate;
    return excluded.has("contents/source/book");
  });
  await new Promise(resolve => setTimeout(resolve, 0));
  release();
  await deletion;
  expect(await observed).toBe(true);
});

it("preserves both work exclusions when deletion responses arrive together", async () => {
  await Promise.all(["one", "two"].map(novelId => recordServerWorkDeletionExclusion("http://server", { pluginId: "source", novelId })));
  expect(await readServerWorkDeletionExclusions("http://server")).toEqual(new Set(["contents/source/one", "contents/source/two"]));
});

it("includes pending and completed migration holds without removing existing deletions", async () => {
  vi.mocked(listNovelMigrations).mockResolvedValue([
    { source: { pluginId: "source", novelId: "pending" }, status: "pending" },
    { source: { pluginId: "source", novelId: "complete" }, status: "completed" },
  ] as never);
  memory.set("norea-content-work-deletions:http://server", JSON.stringify(["contents/source/deleted"]));
  expect(await readServerWorkDeletionExclusions("http://server")).toEqual(new Set([
    "contents/source/pending", "contents/source/complete", "contents/source/deleted",
  ]));
  expect(listNovelMigrations).toHaveBeenCalledWith("http://server", true);
});

it("holds active received sources and pending targets, but releases inactive migrations", async () => {
  const record = (from: string, to: string, status: string) => ({
    source: { pluginId: from, novelId: "work" }, target: { pluginId: to, novelId: "work" }, status,
    lineage: { sourceWork: { id: from }, targetWork: { id: to, identity: { pluginId: to, novelId: "work" } } },
  });
  vi.mocked(listIncomingMigrationSummaries).mockResolvedValue([
    record("source", "target", "blocked"), record("finished", "current", "completed"), record("restored", "unrelated", "inactive"),
  ] as never);
  expect(await readServerWorkDeletionExclusions("http://server")).toEqual(new Set([
    "contents/source/work", "contents/target/work", "contents/finished/work",
  ]));
  expect(listIncomingMigrationSummaries).toHaveBeenCalledWith("http://server", true);
});

it("holds the final target while an earlier incoming migration remains unresolved", async () => {
  const record = (from: string, to: string, status: string) => ({
    source: { pluginId: from, novelId: "work" }, target: { pluginId: to, novelId: "work" }, status,
    lineage: { sourceWork: { id: from }, targetWork: { id: to, identity: { pluginId: to, novelId: "work" } } },
  });
  vi.mocked(listIncomingMigrationSummaries).mockResolvedValue([record("a", "b", "failed"), record("b", "c", "completed")] as never);
  expect(await readServerWorkDeletionExclusions("http://server")).toEqual(new Set([
    "contents/a/work", "contents/b/work", "contents/c/work",
  ]));
});

it("allows pull scopes to omit pending migration targets while still holding retired and intermediate sources", async () => {
  const record = (from: string, to: string, status: string) => ({
    source: { pluginId: from, novelId: "work" }, target: { pluginId: to, novelId: "work" }, status,
    lineage: { sourceWork: { id: from }, targetWork: { id: to, identity: { pluginId: to, novelId: "work" } } },
  });
  vi.mocked(listIncomingMigrationSummaries).mockResolvedValue([
    record("a", "b", "pending"),
    record("b", "c", "blocked"),
  ] as never);
  await withServerWorkDeletionExclusions("http://server", async excluded => {
    expect(excluded).toEqual(new Set(["contents/a/work", "contents/b/work", "contents/c/work"]));
  });
  await withServerWorkDeletionExclusions("http://server", async excluded => {
    expect(excluded).toEqual(new Set(["contents/a/work", "contents/b/work"]));
    expect(excluded.has("contents/c/work")).toBe(false);
  }, { includePendingMigrationTargets: false });
});

it("persists an explicit deletion without copying unrelated received holds", async () => {
  const source = { pluginId: "source", novelId: "work" };
  vi.mocked(listIncomingMigrationSummaries).mockResolvedValue([{ source, target: source, status: "completed",
    lineage: { sourceWork: { id: "source" }, targetWork: { id: "target", identity: source } } }] as never);
  await recordServerWorkDeletionExclusion("http://server", { pluginId: "other", novelId: "work" });
  expect(JSON.parse(memory.get("norea-content-work-deletions:http://server")!)).toEqual({ "contents/other/work": null });
  await recordServerWorkDeletionExclusion("http://server", source, 7);
  vi.mocked(listIncomingMigrationSummaries).mockResolvedValue([]);
  expect(await readServerWorkDeletionExclusions("http://server")).toEqual(new Set(["contents/other/work", "contents/source/work"]));
  expect(JSON.parse(memory.get("norea-content-work-deletions:http://server")!)).toEqual({
    "contents/other/work": null,
    "contents/source/work": 7,
  });
});

it("clears an explicit work deletion only when a newer server sequence confirms restoration", async () => {
  const work = { pluginId: "source", novelId: "book" };
  await recordServerWorkDeletionExclusion("http://server", work, 10);
  expect(await clearServerWorkDeletionExclusion("http://server", work, { ifSequenceBelow: 10 })).toEqual({ cleared: false });
  expect(await clearServerWorkDeletionExclusion("http://server", work, { ifSequenceBelow: 9 })).toEqual({ cleared: false });
  expect(await readServerWorkDeletionExclusions("http://server")).toEqual(new Set(["contents/source/book"]));

  expect(await clearServerWorkDeletionExclusion("http://server", work, { ifSequenceBelow: 11 })).toEqual({ cleared: true });
  expect(await readServerWorkDeletionExclusions("http://server")).toEqual(new Set());
  expect(JSON.parse(memory.get("norea-content-work-deletions:http://server")!)).toEqual({});
});

it("clears legacy array-format explicit deletions on restore while keeping migration holds protected", async () => {
  const restored = { pluginId: "source", novelId: "restored" };
  const migrated = { pluginId: "source", novelId: "migrated" };
  memory.set("norea-content-work-deletions:http://server", JSON.stringify(["contents/source/restored", "contents/source/migrated"]));
  vi.mocked(listNovelMigrations).mockResolvedValue([{ source: migrated, status: "pending" }] as never);

  await withServerWorkDeletionExclusions("http://server", async (excluded, scope) => {
    expect(excluded.has("contents/source/restored")).toBe(true);
    expect(excluded.has("contents/source/migrated")).toBe(true);
    expect(await scope.clearRestoredWorkExclusion(migrated, 5)).toEqual({ cleared: false });
    expect(excluded.has("contents/source/migrated")).toBe(true);
    expect(await scope.clearRestoredWorkExclusion(restored, 5)).toEqual({ cleared: true });
    expect(excluded.has("contents/source/restored")).toBe(false);
  });

  expect(await readServerWorkDeletionExclusions("http://server")).toEqual(new Set(["contents/source/migrated"]));
});

it("does not clear a work exclusion recorded concurrently inside an active scope", async () => {
  const work = { pluginId: "source", novelId: "book" };
  const held = { pluginId: "source", novelId: "held" };
  await withServerWorkDeletionExclusions("http://server", async (excluded, scope) => {
    await recordServerWorkDeletionExclusion("http://server", work, 1);
    publishNovelMigrationSourceHold("http://server", held);
    expect(await scope.clearRestoredWorkExclusion(work, 2)).toEqual({ cleared: false });
    expect(await scope.clearRestoredWorkExclusion(held, 2)).toEqual({ cleared: false });
    expect(excluded.has("contents/source/book")).toBe(true);
    expect(excluded.has("contents/source/held")).toBe(true);
  });
});

it("preserves concurrent chapter deletion exclusions on the same server", async () => {
  await Promise.all([
    setServerChapterDeletionExclusion("http://server", { pluginId: "source", novelId: "book", novelPath: "/book", chapterPath: "/ch/1" }, "1", true),
    setServerChapterDeletionExclusion("http://server/", { pluginId: "source", novelId: "book", novelPath: "/book", chapterPath: "/prologue" }, null, true),
  ]);
  const excluded = await readServerChapterDeletionExclusions("http://server");
  expect(excluded).toEqual(new Set([
    '["source","book",["number",1]]',
    '["source","book",["path","/prologue"]]',
  ]));
});

it("lifts a chapter deletion and journals a source download for the configured server", async () => {
  useContentSyncStore.setState({ serverUrl: "http://server" });
  const chapter = { pluginId: "source", novelId: "book", novelPath: "/book", chapterPath: "/book/1" };
  await setServerChapterDeletionExclusion("http://server", chapter, "1", true);
  await recordChapterSourceDownload({ pluginId: "source", sourceNovelId: "book", path: "/book" }, { id: 7, path: "/book/1", chapterNumber: "1" });
  expect(await readServerChapterDeletionExclusions("http://server")).toEqual(new Set());
  expect(recordContentSourceDownload).toHaveBeenCalledExactlyOnceWith(7);
});

it("records no source download without a content server or for local works, and skips unchanged exclusion writes", async () => {
  useContentSyncStore.setState({ serverUrl: "" });
  await recordChapterSourceDownload({ pluginId: "source", sourceNovelId: "book", path: "/book" }, { id: 7, path: "/book/1", chapterNumber: "1" });
  useContentSyncStore.setState({ serverUrl: "http://server" });
  await recordChapterSourceDownload({ pluginId: "local", sourceNovelId: "book", path: "/book" }, { id: 8, path: "/book/1", chapterNumber: "1" });
  expect(recordContentSourceDownload).not.toHaveBeenCalled();
  await setServerChapterDeletionExclusion("http://server", { pluginId: "source", novelId: "book", novelPath: "/book", chapterPath: "/book/1" }, "1", false);
  expect(writeChapterDeletionExclusionsCache).not.toHaveBeenCalled();
});

it("rejects malformed stored chapter and work deletion exclusion caches", async () => {
  memory.set("norea-content-deletions:http://server", JSON.stringify({ not: "an-array" }));
  await expect(readServerChapterDeletionExclusions("http://server")).rejects.toThrow("invalid");
  memory.set("norea-content-deletions:http://server", JSON.stringify([123]));
  await expect(readServerChapterDeletionExclusions("http://server")).rejects.toThrow("invalid");
  memory.set("norea-content-work-deletions:http://server", JSON.stringify({ "contents/source/book": "bad" }));
  await expect(readServerWorkDeletionExclusions("http://server")).rejects.toThrow("invalid");
});
