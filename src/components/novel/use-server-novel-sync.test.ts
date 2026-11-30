import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  effects: [] as (() => (() => void) | undefined)[],
  deps: [] as unknown[][],
  attempt: 0,
  invalidateQueries: vi.fn(async () => undefined), server: vi.fn(), source: vi.fn(), binding: vi.fn(),
  setState: vi.fn(), serverUrl: "http://server",
}));
vi.mock("react", () => ({
  useCallback: (callback: unknown) => callback,
  useEffect: (effect: () => (() => void) | undefined, deps: unknown[]) => { mocks.effects.push(effect); mocks.deps.push(deps); },
  useRef: (current: unknown) => ({ current }),
  useState: (initial: unknown) => initial === 0
    ? [mocks.attempt, (update: (current: number) => number) => { mocks.attempt = update(mocks.attempt); }]
    : [null, mocks.setState],
}));
const queryClient = { invalidateQueries: mocks.invalidateQueries };
vi.mock("@tanstack/react-query", () => ({ useQueryClient: () => queryClient }));
vi.mock("../../store/content-sync", () => ({ useContentSyncStore: (selector: (state: unknown) => unknown) => selector({ serverUrl: mocks.serverUrl }) }));
vi.mock("../../i18n", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("../../lib/content-sync/work-refresh", () => ({ syncServerNovelOnOpen: mocks.server }));
vi.mock("../../lib/content-sync/novel-source", () => ({ readServerNovelSource: mocks.binding }));
vi.mock("../../lib/updates/freshness-scheduler", () => ({ checkNovelIfStale: mocks.source }));
vi.mock("./novel-detail-model", () => ({ novelKey: (id: number) => ["novel", id], chaptersKey: (id: number) => ["novel", id, "chapters"] }));
import type { SyncServerNovelResult } from "../../lib/content-sync/work-refresh";
import { useServerNovelSync } from "./use-server-novel-sync";

const syncedChanged: SyncServerNovelResult = { changed: true, metadataInstalled: false, chaptersAffected: 1 };
const syncedUnchanged: SyncServerNovelResult = { changed: false, metadataInstalled: false, chaptersAffected: 0 };

beforeEach(() => {
  vi.clearAllMocks(); mocks.effects.length = 0; mocks.deps.length = 0; mocks.attempt = 0;
  mocks.server.mockReset().mockResolvedValue(syncedChanged);
  mocks.source.mockReset().mockResolvedValue(true);
  mocks.binding.mockReset().mockResolvedValue(null);
});

it("keeps rendering independent of pending work refresh, cancels the server lookup on exit and lets the source check finish", async () => {
  let complete!: (value: SyncServerNovelResult) => void;
  mocks.server.mockImplementation(() => new Promise(resolve => { complete = resolve; }));
  mocks.source.mockImplementation(() => new Promise(() => undefined));
  expect(useServerNovelSync(42, true, "Book")).toEqual({ checking: null, serverError: null, sourceError: null, retry: expect.any(Function) });
  const cleanup = mocks.effects[0]!()!;
  const signal = mocks.server.mock.calls[0]![1] as AbortSignal;
  expect(signal.aborted).toBe(false);
  expect(mocks.invalidateQueries).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(mocks.source).toHaveBeenCalledOnce());
  cleanup(); complete(syncedChanged);
  await vi.waitFor(() => expect(signal.aborted).toBe(true));
  expect(mocks.source).toHaveBeenCalledWith(42, "tasks.task.checkUpdates", expect.any(AbortSignal), { onStart: expect.any(Function) });
  const sourceSignal = mocks.source.mock.calls[0]![2] as AbortSignal;
  expect(sourceSignal).not.toBe(signal);
  expect(sourceSignal.aborted).toBe(false);
  expect(mocks.invalidateQueries).not.toHaveBeenCalled();
});

it("checks a stale source and refreshes the visible cache while the server is still pending", async () => {
  let complete!: (value: SyncServerNovelResult) => void;
  mocks.server.mockImplementation(() => new Promise(resolve => { complete = resolve; }));
  useServerNovelSync(42, true, "Book");
  const cleanup = mocks.effects[0]!()!;
  const canApplyServerMetadata = mocks.server.mock.calls[0]![2] as () => boolean;
  expect(canApplyServerMetadata()).toBe(true);
  await vi.waitFor(() => expect(mocks.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["novel", 42], exact: true }));
  expect(mocks.source).toHaveBeenCalledOnce();
  expect(canApplyServerMetadata()).toBe(false);
  cleanup();
  complete(syncedUnchanged);
});

it("refreshes again on entry but does not refresh an inactive cached page", async () => {
  useServerNovelSync(42, false, "Book");
  expect(mocks.effects[0]!()).toBeUndefined();
  expect(mocks.server).not.toHaveBeenCalled();
  useServerNovelSync(42, true, "Book");
  const cleanup = mocks.effects[1]!()!;
  await vi.waitFor(() => expect(mocks.source).toHaveBeenCalledOnce());
  cleanup();
  useServerNovelSync(42, true, "Book");
  mocks.effects[2]!();
  await vi.waitFor(() => expect(mocks.server).toHaveBeenCalledTimes(2));
});

it("still refreshes the original source when the server fails", async () => {
  const failure = new Error("Server offline");
  mocks.server.mockRejectedValueOnce(failure);
  useServerNovelSync(42, true, "Book");
  mocks.effects[0]!();
  await vi.waitFor(() => expect(mocks.source).toHaveBeenCalledOnce());
  expect(mocks.setState).toHaveBeenCalledWith(failure);
  expect(mocks.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["novel", 42], exact: true });
});

it("runs the server and source refresh again on retry", async () => {
  mocks.server.mockRejectedValueOnce(new Error("Server offline"));
  const { retry } = useServerNovelSync(42, true, "Book");
  mocks.effects[0]!();
  await vi.waitFor(() => expect(mocks.source).toHaveBeenCalledOnce());

  retry();
  useServerNovelSync(42, true, "Book");
  expect(mocks.deps[1]).not.toEqual(mocks.deps[0]);
  mocks.effects[1]!();
  await vi.waitFor(() => expect(mocks.source).toHaveBeenCalledTimes(2));
  expect(mocks.server).toHaveBeenCalledTimes(2);
  expect(mocks.setState).toHaveBeenCalledWith(null);
});


it.each([false, true])("never checks the original plugin for a bound server work, including server failure (%s)", async fails => {
  mocks.binding.mockResolvedValue({ serverUrl: "http://server", workId: "work" });
  mocks.source.mockRejectedValue(new Error("Source parsing must not run"));
  const failure = new Error("Server offline");
  if (fails) mocks.server.mockRejectedValue(failure);
  useServerNovelSync(42, true, "Book");
  const cleanup = mocks.effects[0]!()!;
  await vi.waitFor(() => fails
    ? expect(mocks.setState).toHaveBeenCalledWith(failure)
    : expect(mocks.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["novel", 42], exact: true }));
  expect(mocks.binding).toHaveBeenCalledExactlyOnceWith(42);
  expect(mocks.source).not.toHaveBeenCalled();
  cleanup();
});

it("does not fall back to a plugin when reading the server binding fails", async () => {
  const failure = new Error("Binding storage unavailable");
  mocks.binding.mockRejectedValue(failure);
  useServerNovelSync(42, true, "Book");
  const cleanup = mocks.effects[0]!()!;
  await vi.waitFor(() => expect(mocks.setState).toHaveBeenCalledWith(failure));
  expect(mocks.source).not.toHaveBeenCalled();
  cleanup();
});

it("does not start a source check after leaving while the server binding is unresolved", async () => {
  let finish!: (value: null) => void;
  mocks.binding.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  useServerNovelSync(42, true, "Book");
  const cleanup = mocks.effects[0]!()!;
  cleanup();
  finish(null);
  await Promise.resolve();
  expect(mocks.source).not.toHaveBeenCalled();
});
