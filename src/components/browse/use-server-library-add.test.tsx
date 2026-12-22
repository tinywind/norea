import { isValidElement, type ReactElement, type ReactNode } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import type { ServerWorkSummary } from "../../lib/content-sync/browse";
import type { ServerLibraryAddResult } from "./server-library-add";

const mocks = vi.hoisted(() => ({
  downloadAll: vi.fn(),
  enqueue: vi.fn(),
  hide: vi.fn(),
  invalidate: vi.fn(),
  show: vi.fn(),
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => queryClient,
}));
vi.mock("../../i18n", () => ({ useTranslation: () => ({ t }) }));
vi.mock("./server-download-all", () => ({ downloadServerWorksOnce: mocks.downloadAll }));
vi.mock("@mantine/notifications", () => ({ notifications: { hide: mocks.hide, show: mocks.show } }));
vi.mock("./server-library-add", async original => ({
  ...await original<typeof import("./server-library-add")>(),
  enqueueServerLibraryAdd: mocks.enqueue,
}));

import { ServerLibraryAddError } from "./server-library-add";
import { startServerLibraryAdd, useServerLibraryAdd } from "./use-server-library-add";

const work = (id: string) => ({ id, novel: { name: `Book ${id}` }, identity: { pluginId: "source", novelPath: `/${id}` } }) as ServerWorkSummary;
const t = (key: string, values?: Record<string, string | number>) => values?.count !== undefined ? `${key}:${values.count}` : key;
const queryClient = { invalidateQueries: mocks.invalidate } as never;
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

function retryButton(call: number): ReactElement<{ onClick: () => void }> {
  const find = (node: ReactNode): ReactElement<{ onClick: () => void }> | undefined => {
    if (Array.isArray(node)) return node.map(find).find(Boolean);
    if (!isValidElement<{ children?: ReactNode; onClick?: () => void }>(node)) return undefined;
    if (node.props.children === "common.retry" && node.props.onClick) return node as ReactElement<{ onClick: () => void }>;
    return find(node.props.children);
  };
  return find(mocks.show.mock.calls[call]![0].message)!;
}

beforeEach(() => {
  vi.clearAllMocks();
});

const renderHook = () => useServerLibraryAdd("http://server");

it("starts adding and queues the prompted works' chapters immediately without a category modal", () => {
  const promise = new Promise(() => undefined);
  mocks.enqueue.mockReturnValue({ id: "task", promise });
  const onStarted = vi.fn();
  const hook = renderHook();
  expect("sheet" in hook).toBe(false);
  hook.request({ count: 1, downloadChaptersOf: [work("a"), work("b")], onStarted, works: [work("a")] });
  expect(mocks.enqueue).toHaveBeenCalledWith({ categoryIds: [], count: 1, server: "http://server", works: [work("a")] }, t, expect.any(Function));
  expect(mocks.downloadAll).toHaveBeenCalledWith([work("a"), work("b")], promise, t, queryClient, "http://server");
  expect(mocks.show).toHaveBeenCalledWith({ message: "serverLibraryAdd.started:1" });
  expect(onStarted).toHaveBeenCalled();
});

it("adds immediately without queuing downloads when the prompt names no works to download", () => {
  mocks.enqueue.mockReturnValue({ id: "task", promise: new Promise(() => undefined) });
  renderHook().request({ count: 1, works: [work("a")] });
  expect(mocks.enqueue).toHaveBeenCalledWith({ categoryIds: [], count: 1, server: "http://server", works: [work("a")] }, t, expect.any(Function));
  expect(mocks.downloadAll).not.toHaveBeenCalled();
  expect(mocks.show).toHaveBeenCalledWith({ message: "serverLibraryAdd.started:1" });
});

it("toasts the summary once the background add finishes and refreshes library queries", async () => {
  const result: ServerLibraryAddResult = { added: 118, failed: [], pending: [], skipped: 2 };
  mocks.enqueue.mockReturnValue({ id: "task", promise: Promise.resolve(result) });
  const emptyFilter = { categories: [], query: "", source: "", statuses: [], tagMatch: "and" as const, tags: [], uncategorized: false };
  startServerLibraryAdd({ categoryIds: [3], count: 120, server: "http://server", works: emptyFilter }, t, queryClient);
  await settle();
  expect(mocks.enqueue).toHaveBeenCalledWith(
    { categoryIds: [3], count: 120, server: "http://server", works: emptyFilter }, t, expect.any(Function));
  expect(mocks.show).toHaveBeenCalledWith(expect.objectContaining({
    color: "ok", message: "serverLibraryAdd.added:118 · serverLibraryAdd.skipped:2",
  }));
  expect(mocks.invalidate).toHaveBeenCalledWith({ queryKey: ["novel"] });
});

it("lists failed works with a Retry that adds only those works again", async () => {
  const failed = [{ error: "offline", work: work("b") }, { error: "offline", work: work("c") }];
  const error = new ServerLibraryAddError("partial", { added: 118, failed, pending: [], skipped: 0 });
  mocks.enqueue
    .mockReturnValueOnce({ id: "task", promise: Promise.reject(error) })
    .mockReturnValue({ id: "retry", promise: new Promise(() => undefined) });
  startServerLibraryAdd({ categoryIds: [], count: 120, server: "http://server", works: { categories: [], query: "", source: "", statuses: [], tagMatch: "and", tags: [], uncategorized: false } }, t, queryClient);
  await settle();
  expect(mocks.show.mock.calls[0]![0]).toMatchObject({
    color: "danger", title: "serverLibraryAdd.added:118 · serverLibraryAdd.failedCount:2",
  });

  retryButton(0).props.onClick();
  expect(mocks.enqueue).toHaveBeenLastCalledWith(
    { categoryIds: [], count: 2, server: "http://server", works: [work("b"), work("c")] }, t, expect.any(Function));
});

it("toasts only the skipped count when every work was already in the library", async () => {
  const result: ServerLibraryAddResult = { added: 0, failed: [], pending: [], skipped: 3 };
  mocks.enqueue.mockReturnValue({ id: "task", promise: Promise.resolve(result) });
  startServerLibraryAdd({ categoryIds: [], count: 3, server: "http://server", works: [work("a"), work("b"), work("c")] }, t, queryClient);
  await settle();
  expect(mocks.show).toHaveBeenCalledWith(expect.objectContaining({
    color: "ok", message: "serverLibraryAdd.skipped:3",
  }));
});

it("stays quiet when the user cancels the task", async () => {
  mocks.enqueue.mockReturnValue({ id: "task", promise: Promise.reject(new DOMException("Task was cancelled.", "AbortError")) });
  startServerLibraryAdd({ categoryIds: [], count: 3, server: "http://server", works: [work("a")] }, t, queryClient);
  await settle();
  expect(mocks.show).not.toHaveBeenCalled();
});
