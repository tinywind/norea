import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TaskScheduler, type TaskSpec } from "./scheduler";

let scheduler: TaskScheduler;
const spec = (run: TaskSpec<void>["run"], key: string, automatic?: boolean) => ({
  kind: "chapter.download" as const, title: key, source: { id: "source", name: "Source" },
  dedupeKey: key, priority: "background" as const, ...(automatic ? { automatic } : {}), run,
});
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
  scheduler = new TaskScheduler({ sourceForegroundConcurrency: 1, sourceQueuesPaused: false });
});
afterEach(() => { vi.useRealTimers(); });

it("holds queued goal work while automatic downloads are paused and lets explicit work run", async () => {
  scheduler.setAutomaticWorkPaused(true);
  const goal = vi.fn(async () => undefined);
  const explicit = vi.fn(async () => undefined);
  const goalHandle = scheduler.enqueueSource(spec(goal, "goal", true));
  scheduler.enqueueSource(spec(explicit, "explicit"));
  await settle();

  expect(explicit).toHaveBeenCalledOnce();
  expect(goal).not.toHaveBeenCalled();
  expect(scheduler.getTask(goalHandle.id)).toMatchObject({ status: "queued", automatic: true });

  scheduler.setAutomaticWorkPaused(false);
  await settle();
  expect(goal).toHaveBeenCalledOnce();
});

it("treats a goal chapter as explicit once the user asks for it", async () => {
  scheduler.setAutomaticWorkPaused(true);
  const run = vi.fn(async () => undefined);
  const handle = scheduler.enqueueSource(spec(run, "chapter", true));
  await settle();
  expect(run).not.toHaveBeenCalled();

  expect(scheduler.enqueueSource({ ...spec(run, "chapter"), priority: "user" }).id).toBe(handle.id);
  await settle();

  expect(run).toHaveBeenCalledOnce();
  expect(scheduler.getTask(handle.id)?.automatic).toBeUndefined();
});

it("runs server-lane chapters beside the source's serial work and hands a miss to the same task's source route", async () => {
  const executors: string[] = [];
  let finishSource!: () => void;
  scheduler.enqueueSource(spec(({ executor }) => {
    executors.push(`source:${executor}`);
    return new Promise<void>((resolve) => { finishSource = resolve; });
  }, "busy-source"));
  await settle();
  let attempts = 0;
  const handle = scheduler.enqueueSource({
    ...spec(async ({ executor, tryStartSourceAccess }) => {
      attempts += 1;
      executors.push(`lane:${executor}`);
      if (executor?.startsWith("server:") && !tryStartSourceAccess!()) return;
    }, "server-copy"),
    canCompleteWithoutSourceAccess: true,
    serverLane: true,
  });
  await settle();

  expect(executors).toEqual(["source:pool:0", "lane:server:0"]);
  expect(scheduler.getTask(handle.id)?.status).toBe("queued");

  finishSource();
  await settle();
  await settle();
  expect(executors).toEqual(["source:pool:0", "lane:server:0", "lane:pool:0"]);
  expect(attempts).toBe(2);
  await expect(handle.promise).resolves.toBeUndefined();
});

it("orders active-reader automatic ahead downloads ahead of user bulk downloads on the server lane without preempting running work", async () => {
  const ran: string[] = [];
  const releases: Array<() => void> = [];
  const busyServer = (key: string) =>
    scheduler.enqueueSource({
      kind: "chapter.download",
      title: key,
      source: { id: "bulk-source", name: "Bulk Source" },
      dedupeKey: key,
      priority: "user",
      canCompleteWithoutSourceAccess: true,
      serverLane: true,
      run: () =>
        new Promise<void>((resolve) => {
          ran.push(key);
          releases.push(resolve);
        }),
    });

  // Fill all 3 server-lane slots and queue additional bulk user downloads behind them.
  busyServer("bulk-1");
  busyServer("bulk-2");
  busyServer("bulk-3");
  const bulkQueued = scheduler.enqueueSource({
    kind: "chapter.download",
    title: "bulk-4",
    source: { id: "bulk-source", name: "Bulk Source" },
    dedupeKey: "bulk-4",
    priority: "user",
    canCompleteWithoutSourceAccess: true,
    serverLane: true,
    run: async () => {
      ran.push("bulk-4");
    },
  });
  await settle();
  expect(ran).toEqual(["bulk-1", "bulk-2", "bulk-3"]);

  // Active reader keep-ahead arrives on another source as automatic + interactive.
  const ahead1 = scheduler.enqueueSource({
    kind: "chapter.download",
    title: "ahead-1",
    source: { id: "reader-source", name: "Reader Source" },
    dedupeKey: "ahead-1",
    priority: "interactive",
    automatic: true,
    canCompleteWithoutSourceAccess: true,
    serverLane: true,
    run: async () => {
      ran.push("ahead-1");
    },
  });
  const explicitOpen = scheduler.enqueueSource({
    kind: "chapter.download",
    title: "explicit-open",
    source: { id: "reader-source", name: "Reader Source" },
    dedupeKey: "explicit-open",
    priority: "interactive",
    canCompleteWithoutSourceAccess: true,
    serverLane: true,
    run: async () => {
      ran.push("explicit-open");
    },
  });

  // Running server transfers are untouched; freeing one slot serves explicit-open first, then ahead-1, before bulk-4.
  expect(releases).toHaveLength(3);
  releases[0]!();
  await settle();
  releases[1]!();
  await settle();
  releases[2]!();
  await settle();
  await Promise.all([bulkQueued.promise, ahead1.promise, explicitOpen.promise]);
  expect(ran).toEqual(["bulk-1", "bulk-2", "bulk-3", "explicit-open", "ahead-1", "bulk-4"]);
});

it("promotes an already-queued download to the front of the queue in order", async () => {
  const ran: string[] = [];
  const releases: Array<() => void> = [];
  const makeServerTask = (key: string, priority: "user" | "background" = "user") =>
    scheduler.enqueueSource({
      kind: "chapter.download",
      title: key,
      source: { id: "source", name: "Source" },
      dedupeKey: key,
      priority,
      canCompleteWithoutSourceAccess: true,
      serverLane: true,
      run: () =>
        new Promise<void>((resolve) => {
          ran.push(key);
          releases.push(resolve);
        }),
    });

  makeServerTask("s1");
  makeServerTask("s2");
  makeServerTask("s3");
  const q1 = scheduler.enqueueSource({
    kind: "chapter.download",
    title: "q1",
    source: { id: "source", name: "Source" },
    dedupeKey: "q1",
    priority: "user",
    canCompleteWithoutSourceAccess: true,
    serverLane: true,
    run: async () => {
      ran.push("q1");
    },
  });
  const q2 = scheduler.enqueueSource({
    kind: "chapter.download",
    title: "q2",
    source: { id: "source", name: "Source" },
    dedupeKey: "q2",
    priority: "user",
    canCompleteWithoutSourceAccess: true,
    serverLane: true,
    run: async () => {
      ran.push("q2");
    },
  });
  const q3 = scheduler.enqueueSource({
    kind: "chapter.download",
    title: "q3",
    source: { id: "source", name: "Source" },
    dedupeKey: "q3",
    priority: "background",
    automatic: true,
    canCompleteWithoutSourceAccess: true,
    serverLane: true,
    run: async () => {
      ran.push("q3");
    },
  });
  await settle();

  expect(scheduler.promoteTaskPriority("q2", "interactive", { yieldRunning: false })).toBe(true);
  expect(scheduler.promoteTaskPriority("q3", "interactive", { yieldRunning: false })).toBe(true);
  expect(scheduler.getTask(q2.id)?.priority).toBe("interactive");
  expect(scheduler.getTask(q3.id)?.priority).toBe("interactive");

  for (const release of releases) release();
  await settle();
  await Promise.all([q1.promise, q2.promise, q3.promise]);
  expect(ran).toEqual(["s1", "s2", "s3", "q2", "q3", "q1"]);
});
