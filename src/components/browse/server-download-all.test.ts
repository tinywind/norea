import { beforeEach, expect, it, vi } from "vitest";
import type { ServerWorkSummary } from "../../lib/content-sync/browse";

const mocks = vi.hoisted(() => ({
  errorToast: vi.fn(),
  listNovels: vi.fn(), open: vi.fn<(server: string, work: ServerWorkSummary) => Promise<number>>(async () => 1),
  inLibrary: new Map<string, number>(),
  notice: vi.fn((_t: unknown, outcome: { queued: number }) => ({ color: "ok", message: `queued:${outcome.queued}` })),
  queue: vi.fn(async (_ids: readonly number[]) => ({ queued: 7, skippedLocal: 0 })),
  show: vi.fn(),
}));
vi.mock("@mantine/notifications", () => ({ notifications: { show: mocks.show } }));
vi.mock("../../db/queries/novel", () => ({ listNovelsBySources: mocks.listNovels }));
vi.mock("../../lib/content-sync/browse", () => ({ openServerNovel: mocks.open }));
vi.mock("../../store/content-sync", () => ({ useContentSyncStore: { getState: () => ({ serverUrl: "http://configured" }) } }));
vi.mock("../../lib/runtime/error-toast", () => ({ showErrorToast: mocks.errorToast }));
vi.mock("../library/download-once", () => ({ downloadOnceNotice: mocks.notice, queueChapterDownloadsOnce: mocks.queue }));

import { downloadServerWorksOnce, SERVER_DOWNLOAD_OPEN_CONCURRENCY } from "./server-download-all";
import { ServerLibraryAddError } from "./server-library-add";

const work = (id: string) => ({ id, novel: { name: id }, identity: { pluginId: "source", novelPath: `/${id}` } }) as ServerWorkSummary;
const t = (key: string, values?: Record<string, string | number>) => values?.count !== undefined ? `${key}:${values.count}` : key;
const queryClient = { invalidateQueries: vi.fn() } as never;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.inLibrary.clear();
  mocks.listNovels.mockImplementation(async (sources: readonly { pluginId: string; path: string }[]) =>
    sources.flatMap(({ pluginId, path }) => {
      const id = mocks.inLibrary.get(path);
      return id === undefined ? [] : [{ id, pluginId, path, inLibrary: true }];
    }),
  );
});

it("queues chapters of new and existing works only after the library add settles", async () => {
  mocks.inLibrary.set("/existing", 1);
  let finishAdd!: () => void;
  const add = new Promise<void>((resolve) => { finishAdd = resolve; });
  const done = downloadServerWorksOnce([work("existing"), work("new")], add, t, queryClient);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(mocks.listNovels).not.toHaveBeenCalled();
  expect(mocks.queue).not.toHaveBeenCalled();

  mocks.inLibrary.set("/new", 2);
  finishAdd();
  await done;
  expect(mocks.listNovels).toHaveBeenCalledTimes(1);
  expect(mocks.queue).toHaveBeenCalledWith([1, 2], t, queryClient, { kind: "all" });
  expect(mocks.open).toHaveBeenCalledWith("http://configured", work("existing"));
  expect(mocks.open).toHaveBeenCalledWith("http://configured", work("new"));
  expect(mocks.show).toHaveBeenCalledWith({ color: "ok", message: "queued:7" });
});

it("skips and reports works the add failed to add", async () => {
  mocks.inLibrary.set("/added", 3);
  const add = Promise.reject(new ServerLibraryAddError("partial", { added: 1, failed: [{ error: "offline", work: work("failed") }], pending: [], skipped: 0 }));
  await downloadServerWorksOnce([work("added"), work("failed")], add, t, queryClient);
  expect(mocks.queue).toHaveBeenCalledWith([3], t, queryClient, { kind: "all" });
  expect(mocks.show).toHaveBeenCalledWith({ color: "warn", message: "queued:7", title: "serverLibraryAdd.downloadAllNotAdded:1" });
});

it("queues nothing when the add is cancelled", async () => {
  mocks.inLibrary.set("/existing", 1);
  await downloadServerWorksOnce([work("existing")], Promise.reject(new DOMException("Task was cancelled.", "AbortError")), t, queryClient);
  expect(mocks.queue).not.toHaveBeenCalled();
  expect(mocks.show).not.toHaveBeenCalled();
});

it("queues right away without an add and toasts a failure to queue", async () => {
  mocks.inLibrary.set("/existing", 1);
  mocks.queue.mockRejectedValueOnce(new Error("db closed"));
  await downloadServerWorksOnce([work("existing")], null, t, queryClient);
  expect(mocks.queue).toHaveBeenCalledWith([1], t, queryClient, { kind: "all" });
  expect(mocks.errorToast).toHaveBeenCalledWith("serverLibraryAdd.downloadAll", expect.any(Error));
});

it("bounds openServerNovel concurrency, preserves order, and stops on abort without toasting", async () => {
  const count = SERVER_DOWNLOAD_OPEN_CONCURRENCY + 4;
  const works = Array.from({ length: count }, (_, idx) => {
    const id = `work-${idx + 1}`;
    mocks.inLibrary.set(`/${id}`, idx + 1);
    return work(id);
  });
  let inFlight = 0;
  let peak = 0;
  mocks.open.mockImplementation(async (_server: string, item: ServerWorkSummary) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise(resolve => setTimeout(resolve, 4));
    inFlight -= 1;
    return mocks.inLibrary.get(item.identity.novelPath) ?? 0;
  });

  await downloadServerWorksOnce(works, null, t, queryClient);
  expect(peak).toBe(SERVER_DOWNLOAD_OPEN_CONCURRENCY);
  expect(mocks.queue).toHaveBeenCalledWith(
    works.map((_, idx) => idx + 1),
    t,
    queryClient,
    { kind: "all" },
  );

  mocks.queue.mockClear();
  mocks.open.mockClear();
  const controller = new AbortController();
  controller.abort();
  await downloadServerWorksOnce(works, null, t, queryClient, "http://configured", controller.signal);
  expect(mocks.open).not.toHaveBeenCalled();
  expect(mocks.queue).not.toHaveBeenCalled();
  expect(mocks.errorToast).not.toHaveBeenCalled();
});
