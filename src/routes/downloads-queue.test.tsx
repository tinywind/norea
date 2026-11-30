import { Button, MantineProvider } from "@mantine/core";
import { load } from "cheerio";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { StoredChapterDownloadFailure } from "../db/queries/chapter-download-failure";
import type { TaskRecord, TaskSnapshot } from "../lib/tasks/task-types";
import type { VpnDownloadRuntimeSnapshot } from "../lib/tasks/vpn-download-drafts";
import type { ChapterDownloadRequestState } from "../lib/tasks/chapter-download-requests";
import type { VpnDownloadWork } from "../components/downloads/VpnDownloadWorks";
import type { IconButton } from "../components/IconButton";
import type { OverflowMenuItem } from "../components/ui/OverflowMenu";

const state = vi.hoisted(() => ({ snapshot: undefined as TaskSnapshot | undefined,
  vpn: { drafts: [], plans: [], loading: false, error: null, capabilities: { supported: true, parallelSupported: true, maxWorkers: 10 }, chapterLabels: {}, ownedChapterIds: [] } as VpnDownloadRuntimeSnapshot,
  requests: [] as ChapterDownloadRequestState[],
  failures: [] as StoredChapterDownloadFailure[],
  forgetFailures: vi.fn<(...args: [readonly number[]]) => Promise<void>>().mockResolvedValue(undefined),
  vpnWorks: [] as VpnDownloadWork[],
  fontScalePercent: 100,
  focus: undefined as string | undefined,
  navigate: vi.fn(),
  menus: [] as (readonly OverflowMenuItem[])[],
  buttons: [] as Parameters<typeof IconButton>[0][],
}));
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => state.navigate,
  useRouterState: ({ select }: { select: (value: unknown) => unknown }) =>
    select({ location: { pathname: "/downloads", search: { view: "queue", focus: state.focus } } }),
}));
vi.mock("../lib/tasks/hooks", () => ({ useTaskSnapshot: () => state.snapshot, useVpnDownloadRuntimeSnapshot: () => state.vpn,
  useChapterDownloadRequestSnapshot: () => state.requests, useChapterDownloadFailureSnapshot: () => state.failures }));
vi.mock("../lib/tasks/chapter-download", () => ({ cancelChapterDownloadBatches: vi.fn() }));
vi.mock("../lib/tasks/chapter-download-failures", () => ({ forgetChapterDownloadFailures: state.forgetFailures }));
vi.mock("../lib/tasks/chapter-download-requests", () => ({ cancelChapterDownloadRequest: vi.fn() }));
vi.mock("../lib/tasks/vpn-download-runtime", () => ({ pauseVpnDownloadRun: vi.fn(), resumeVpnDownloadRun: vi.fn(), cancelVpnDownloadRun: vi.fn() }));
vi.mock("../components/ui/OverflowMenu", async importOriginal => {
  const actual = await importOriginal<typeof import("../components/ui/OverflowMenu")>();
  return { ...actual, OverflowMenu: (props: Parameters<typeof actual.OverflowMenu>[0]) => {
    state.menus.push(props.items);
    return <actual.OverflowMenu {...props} />;
  } };
});
vi.mock("../components/IconButton", async importOriginal => {
  const actual = await importOriginal<typeof import("../components/IconButton")>();
  return { ...actual, IconButton: (props: Parameters<typeof actual.IconButton>[0]) => {
    state.buttons.push(props);
    return <actual.IconButton {...props} />;
  } };
});
vi.mock("../components/downloads/DownloadRecoveryStatus", () => ({ DownloadRecoveryStatus: () => null }));
vi.mock("../components/downloads/VpnDownloadAttention", () => ({ VpnDownloadAttention: () => null }));
vi.mock("../components/downloads/ChapterDownloadFailureAttention", () => ({ ChapterDownloadFailureAttention: () => null, ChapterDownloadRetryingStatus: () => null }));
vi.mock("../components/downloads/DownloadGoalAttention", () => ({ DownloadGoalAttention: () => null }));
vi.mock("../components/BackupFolderAttention", () => ({ BackupFolderAttention: () => null, useBackupFolderUnavailable: () => false }));
vi.mock("../components/DownloadGoalWorkLine", () => ({ DownloadGoalWorkLine: () => null }));
vi.mock("../components/downloads/VpnDownloadLaunchDialog", () => ({ VpnDownloadLaunchDialog: () => null }));
vi.mock("../components/downloads/VpnDownloadWorks", () => ({
  VpnDownloadWorkRow: ({ work }: { work: VpnDownloadWork }) => <div data-vpn-work={work.key}>{work.completed}/{work.total}</div>,
  vpnDownloadWorks: () => state.vpnWorks,
}));
vi.mock("../store/appearance", async (importOriginal) => ({
  ...await importOriginal<typeof import("../store/appearance")>(),
  useAppearanceStore: (selector: (appearance: { fontScalePercent: number }) => unknown) => selector({ fontScalePercent: state.fontScalePercent }),
}));
vi.mock("../lib/tasks/source-access-coordinator", () => ({
  applySourceAccessBrowserOutcome: vi.fn(), cancelSourceAccessWait: vi.fn(),
  openSourceAccessBrowser: vi.fn(), sourceAccessBlockSourceNames: () => [],
}));

import { collectElements, mountBackNavigationHarness } from "../test/android-back-navigation.test-support";
import { TaskScheduler } from "../lib/tasks/scheduler";
import { DownloadsQueueView, TaskSortSheet } from "./downloads-queue";

function chapter(id: number, novelId: number, status: TaskRecord["status"], queueIndex?: number): TaskRecord {
  return {
    id: String(id), lane: "source", kind: "chapter.download", priority: "background",
    title: `Chapter ${id}`, source: { id: "source", name: "Source" },
    subject: { chapterId: id, novelId, novelName: `Novel ${novelId}` }, status,
    createdAt: id, canCancel: status === "queued" || status === "running", canRetry: false,
    ...(queueIndex === undefined ? {} : { queueIndex, queueSize: 4 }),
  };
}

function workTitles(records: TaskRecord[]): string[] {
  state.snapshot = {
    ...new TaskScheduler().getSnapshot(), records, total: records.length,
    sourceQueueOrder: ["source"], sourceQueuesTotal: 1,
  };
  const $ = load(renderToStaticMarkup(<MantineProvider><DownloadsQueueView /></MantineProvider>));
  return $(".norea-task-work-title").map((_, element) => $(element).text()).get();
}

describe("task work group order", () => {
  it("does not present ordinary task counts as the total while VPN works are visible", () => {
    state.vpnWorks = [{ key: "vpn-work", completed: 12, total: 20 } as VpnDownloadWork];
    try {
      workTitles([chapter(1, 1, "running")]);
      const $ = load(renderToStaticMarkup(<MantineProvider><DownloadsQueueView /></MantineProvider>));
      expect($("[data-vpn-work]").text()).toBe("12/20");
      expect($(".norea-downloads-summary").length).toBe(0);
      expect($(".norea-downloads-warning").length).toBe(0);
    } finally {
      state.vpnWorks = [];
    }
  });

  it("omits VPN-owned chapter rows and their authentication banners from the ordinary queue", () => {
    state.vpn.ownedChapterIds = [1];
    const records = [chapter(1, 1, "queued", 0), { ...chapter(2, 2, "running", 1), vpnWorker: { rangeId: "range", slot: 9 as const, generation: 1 } }, chapter(3, 3, "queued", 2)];
    expect(workTitles(records)).toEqual(["Novel 3"]);
    state.vpn.ownedChapterIds = [];
  });

  it("counts the header summary line from the same tasks as the visible list, leaving zeros out", () => {
    state.vpn.ownedChapterIds = [1];
    workTitles([
      chapter(1, 1, "queued", 0), { ...chapter(2, 2, "running", 1), vpnWorker: { rangeId: "range", slot: 9 as const, generation: 1 } },
      chapter(3, 3, "queued", 2), chapter(4, 4, "failed"), chapter(5, 5, "succeeded"),
    ]);
    const $ = load(renderToStaticMarkup(<MantineProvider><DownloadsQueueView /></MantineProvider>));
    expect($(".norea-downloads-summary").text()).toBe("Queued 1 · Done 1 · Failed 1");
    expect($(".norea-downloads-warning")).toHaveLength(0);
    state.vpn.ownedChapterIds = [];
  });

  it("shows a waiting automatic retry with its countdown and Cancel, counted as retrying instead of queued", () => {
    const waiting = { ...chapter(1, 1, "queued"), retryAt: Date.now() + 90_000 };
    state.snapshot = {
      ...new TaskScheduler().getSnapshot(), records: [waiting, chapter(2, 2, "queued")], total: 2,
      sourceQueueOrder: ["source"], sourceQueuesTotal: 1,
    };
    const $ = load(renderToStaticMarkup(<MantineProvider><DownloadsQueueView /></MantineProvider>));
    expect($(".norea-downloads-summary").text()).toBe("Queued 1 · Retrying 1");
    expect($.text()).toContain("Retrying in 2m");
  });

  it("shows a newly accepted request before chapter tasks or catalogs are ready", () => {
    state.snapshot = new TaskScheduler().getSnapshot();
    state.requests = [{ id: "request", title: "Newly requested work", novelIds: [42], total: null, phase: "preparing", error: null }];
    const $ = load(renderToStaticMarkup(<MantineProvider><DownloadsQueueView /></MantineProvider>));
    expect($.text()).toContain("Newly requested work");
    expect($('[data-download-request="request"]').text()).toContain("Preparing downloads");
    const cancel = $('[data-download-request="request"] button[aria-label="Cancel request: Newly requested work"]');
    expect(cancel).toHaveLength(1);
    expect(cancel.text()).toBe("");
    expect($.text()).not.toContain("Nothing in the queue");
    state.requests = [];
  });
  it("shows mandatory CAPTCHA verification instead of a network retry", () => {
    state.snapshot = { ...new TaskScheduler().getSnapshot(), sourceAccessBlocks: [{
      challenge: { kind: "captcha", url: "https://source.test/chapter/16" },
      detectedAt: 1, revision: 1, scopeKey: "plugin:source:site:source.test", sourceId: "source",
      verificationRequested: false,
    }] };
    const $ = load(renderToStaticMarkup(<MantineProvider><DownloadsQueueView /></MantineProvider>));
    const banner = $(".norea-source-access-banner");
    expect(banner.attr("role")).toBe("alert");
    expect(banner.text()).toContain("CAPTCHA");
    expect(banner.closest("#norea-downloads-attention-title, .norea-downloads-attention").find("h2").text()).toBe("Needs attention");
    expect(banner.find("button").map((_, element) => $(element).text() || $(element).attr("aria-label")).get())
      .toEqual(["Verify source.test", "More options for source.test"]);
  });
  it("keeps a warning the user can act on as the one header pill, which jumps to Needs attention", () => {
    state.snapshot = { ...new TaskScheduler().getSnapshot(), sourceAccessBlocks: [{
      challenge: { kind: "captcha", url: "https://source.test/chapter/16" },
      detectedAt: 1, revision: 1, scopeKey: "plugin:source:site:source.test", sourceId: "source",
      verificationRequested: false,
    }] };
    const $ = load(renderToStaticMarkup(<MantineProvider><DownloadsQueueView /></MantineProvider>));
    expect($(".norea-downloads-summary")).toHaveLength(0);
    const warning = $("button.norea-downloads-warning");
    expect(warning.text()).toBe("Blocked sources 1");
    expect(warning.attr("aria-label")).toBe("Show what needs attention: Blocked sources 1");
  });
  it("shares one HTTP 403 warning across ordinary plugin scopes without hiding the blocked source count", () => {
    const first = {
      challenge: { kind: "forbidden" as const, url: "https://source.test/first" },
      detectedAt: 1, revision: 3, scopeKey: "plugin:source-a:site:source.test", sourceId: "source-a",
      verificationRequested: false,
    };
    const second = { ...first, sourceId: "source-b", scopeKey: "plugin:source-b:site:source.test", revision: 5,
      challenge: { kind: "forbidden" as const, url: "https://source.test/second" } };
    state.snapshot = { ...new TaskScheduler().getSnapshot(), sourceAccessBlocks: [first, second] };
    const $ = load(renderToStaticMarkup(<MantineProvider><DownloadsQueueView /></MantineProvider>));
    expect($(".norea-source-access-banner")).toHaveLength(1);
    expect($(".norea-source-access-banner").text()).toContain("Sources: source-a, source-b");
    expect($("button.norea-downloads-warning").text()).toBe("Blocked sources 2");
    expect(state.snapshot.sourceAccessBlocks).toEqual([first, second]);
  });

  it("keeps different challenges for one plugin separate and counts scopes rather than duplicate sources", () => {
    const captcha = {
      challenge: { kind: "captcha" as const, url: "https://previous.test" },
      detectedAt: 1, revision: 3, scopeKey: "plugin:source:site:previous.test", sourceId: "source",
      verificationRequested: false,
    };
    const forbidden = { ...captcha, scopeKey: "plugin:source:site:current.test", revision: 5,
      challenge: { kind: "forbidden" as const, url: "https://current.test" } };
    state.snapshot = { ...new TaskScheduler().getSnapshot(), sourceAccessBlocks: [captcha, forbidden] };
    const $ = load(renderToStaticMarkup(<MantineProvider><DownloadsQueueView /></MantineProvider>));
    expect($(".norea-source-access-banner")).toHaveLength(2);
    expect($("button.norea-downloads-warning").text()).toBe("Blocked 2");
  });

  it("does not count a VPN range as an additional ordinary source in the warning badge", () => {
    const ordinary = {
      challenge: { kind: "forbidden" as const, url: "https://source.test" },
      detectedAt: 1, revision: 3, scopeKey: "plugin:source-a:site:source.test", sourceId: "source-a",
      verificationRequested: false,
    };
    const vpn = { ...ordinary, sourceId: "source-b", scopeKey: "plugin:source-b:site:source.test:range:vpn",
      revision: 5, rangeId: "vpn", workerGeneration: 1 };
    state.snapshot = { ...new TaskScheduler().getSnapshot(), sourceAccessBlocks: [ordinary, vpn] };
    const $ = load(renderToStaticMarkup(<MantineProvider><DownloadsQueueView /></MantineProvider>));
    expect($(".norea-source-access-banner")).toHaveLength(1);
    expect($(".norea-source-access-banner").attr("data-source-access")).toBe(ordinary.scopeKey);
    expect($("button.norea-downloads-warning").text()).toBe("Blocked 2");
  });

  it("states a failed chapter in plain words and keeps the raw error behind Details", () => {
    const failed = { ...chapter(4, 3, "failed"), error: "scraper: browser fetch failed: Failed to fetch", canRetry: true };
    state.snapshot = {
      ...new TaskScheduler().getSnapshot(), sourceQueueOrder: ["source"], sourceQueuesTotal: 1,
      records: [failed],
    };
    const $ = load(renderToStaticMarkup(<MantineProvider><DownloadsQueueView /></MantineProvider>));
    const row = $(".norea-task-row[data-status='failed']");
    expect(row.attr("role")).toBeUndefined();
    expect(row.attr("aria-selected")).toBeUndefined();
    expect(row.attr("tabindex")).toBeUndefined();
    const select = row.find("button.norea-task-row-select");
    expect(select).toHaveLength(1);
    expect(select.attr("type")).toBe("button");
    expect(select.attr("aria-pressed")).toBe("false");
    expect(select.find("button")).toHaveLength(0);
    const error = row.find(".norea-task-row-error");
    expect(error.find(".norea-task-row-error-text").text()).toBe("Couldn't reach the site. Check your network or the site's status.");
    expect(error.find("button.norea-task-row-error-details").text()).toBe("Details");
    expect(row.find(".norea-task-row-actions button[aria-label='Retry']")).toHaveLength(1);
    expect($.text()).not.toContain("browser fetch failed");
  });

  it("explains partial missing images separately from generic download failures", () => {
    const failed = {
      ...chapter(4, 3, "failed"),
      error: "Offline download is incomplete: 2 media assets unavailable. Missing assets: 0009.jpg @ img.example.",
    };
    state.snapshot = {
      ...new TaskScheduler().getSnapshot(), sourceQueueOrder: ["source"], sourceQueuesTotal: 1,
      records: [failed],
    };
    const $ = load(renderToStaticMarkup(<MantineProvider><DownloadsQueueView /></MantineProvider>));
    const error = $(".norea-task-row[data-status='failed'] .norea-task-row-error");
    expect(error.find(".norea-task-row-error-text").text()).toBe("Some images in this chapter could not be downloaded.");
  });

  it("keeps forbidden copy for HTTP 403 media errors and uses missing-images copy for archive verification failures", () => {
    const forbiddenMedia = {
      ...chapter(4, 3, "failed"),
      error: "Offline download is incomplete: 1 media assets unavailable (HTTP 403). Missing assets: 0001.jpg @ img.example.",
    };
    const verificationMismatch = {
      ...chapter(5, 3, "failed"),
      error: "Chapter media finalization failed: Chapter storage failed during archive chapter media: chapter media: media archive finalization incomplete: loose media file '0007-7.jpg' has 0 bytes, expected 183222",
    };
    state.snapshot = {
      ...new TaskScheduler().getSnapshot(), sourceQueueOrder: ["source"], sourceQueuesTotal: 1,
      records: [forbiddenMedia, verificationMismatch],
    };
    const $ = load(renderToStaticMarkup(<MantineProvider><DownloadsQueueView /></MantineProvider>));
    const texts = $(".norea-task-row[data-status='failed'] .norea-task-row-error-text")
      .map((_, element) => $(element).text())
      .get();
    expect(texts).toContain("The site refused access (HTTP 403). Downloads are paused. Check the site before resuming.");
    expect(texts).toContain("Some images in this chapter could not be downloaded.");
  });

  it("uses non-retryable copy when a chapter is missing on the server with no original source", () => {
    const failed = {
      ...chapter(4, 3, "failed"),
      error: "This chapter is not on the content server, and no original source is available.",
    };
    state.snapshot = {
      ...new TaskScheduler().getSnapshot(), sourceQueueOrder: ["source"], sourceQueuesTotal: 1,
      records: [failed],
    };
    const $ = load(renderToStaticMarkup(<MantineProvider><DownloadsQueueView /></MantineProvider>));
    expect($(".norea-task-row[data-status='failed'] .norea-task-row-error-text").text())
      .toBe("This chapter is not on the content server, and no original source is available.");
  });
  it("shows a promoted work above the work whose transfer is still running", () => {
    expect(workTitles([
      chapter(1, 1, "running", 2), chapter(2, 1, "queued", 3),
      chapter(3, 2, "queued", 0), chapter(4, 2, "queued", 1),
    ])).toEqual(["Novel 2", "Novel 1"]);
  });

  it("gives each novel one status, its progress and starts a novel with failures expanded", () => {
    state.snapshot = {
      ...new TaskScheduler().getSnapshot(), sourceQueueOrder: ["source"], sourceQueuesTotal: 1,
      records: [
        chapter(1, 1, "running", 0), chapter(2, 1, "succeeded"), chapter(3, 2, "queued", 1),
        chapter(4, 3, "failed"), chapter(5, 3, "succeeded"),
      ],
    };
    const $ = load(renderToStaticMarkup(<MantineProvider><DownloadsQueueView /></MantineProvider>));
    const rows = $(".norea-task-work-group").map((_, element) => ({
      title: $(element).find(".norea-task-work-title").text(),
      status: $(element).find(".norea-task-work-status").text(),
      count: $(element).find(".norea-task-group-count").first().text(),
      open: $(element).attr("data-collapsed") === undefined,
    })).get();
    expect(rows).toEqual([
      { title: "Novel 1", status: "Downloading", count: "1 / 2", open: false },
      { title: "Novel 2", status: "Waiting", count: "0 / 1", open: false },
      { title: "Novel 3", status: "Needs attention", count: "1 / 2", open: true },
    ]);
  });

  it("lists a group's chapters by chapter only, without repeating the novel, source or waiting line", () => {
    const failed = { ...chapter(4, 3, "failed"), subject: { chapterId: 4, novelId: 3, novelName: "Novel 3", chapterNumber: "72", chapterName: "Harvest" } };
    state.snapshot = {
      ...new TaskScheduler().getSnapshot(), sourceQueueOrder: ["source"], sourceQueuesTotal: 1,
      records: [failed],
    };
    const $ = load(renderToStaticMarkup(<MantineProvider><DownloadsQueueView /></MantineProvider>));
    const row = $(".norea-task-work-rows .norea-task-row").first();
    expect(row.find(".norea-task-row-title").text()).toBe("Ch. 72 · Harvest");
    expect(row.find(".norea-task-row-meta")).toHaveLength(0);
    expect(row.text()).not.toContain("Novel 3");
  });

  it("drops the empty progress bar from a group's waiting chapters", () => {
    const waiting = { ...chapter(5, 3, "queued", 0), progress: { current: 0, total: 1 } };
    state.snapshot = {
      ...new TaskScheduler().getSnapshot(), sourceQueueOrder: ["source"], sourceQueuesTotal: 1,
      records: [{ ...chapter(4, 3, "failed") }, waiting],
    };
    const $ = load(renderToStaticMarkup(<MantineProvider><DownloadsQueueView /></MantineProvider>));
    const row = $(".norea-task-work-rows .norea-task-row[data-status='queued']").first();
    expect(row).toHaveLength(1);
    expect(row.find(".norea-task-row-progress")).toHaveLength(0);
  });

  it("shows a paused source's novels as paused and keeps non-download work under Other activity", () => {
    const scheduler = new TaskScheduler();
    scheduler.pauseSourceQueue();
    state.snapshot = {
      ...scheduler.getSnapshot(), sourceQueueOrder: ["source"], sourceQueuesTotal: 1,
      records: [chapter(1, 1, "queued", 0), {
        id: "install", lane: "main", kind: "plugin.install", priority: "user", title: "Install Foo",
        status: "running", createdAt: 1, canCancel: true, canRetry: false,
      }],
    };
    const $ = load(renderToStaticMarkup(<MantineProvider><DownloadsQueueView /></MantineProvider>));
    expect($(".norea-task-work-status").text()).toBe("Paused");
    expect($("#norea-downloads-other-title").text()).toBe("Other activity");
    expect($(".norea-downloads-other .norea-task-row-title").text()).toBe("Install Foo");
    expect($('button[aria-label="Resume downloads"]')).toHaveLength(1);
  });

  it("does not label unrelated source metadata work as paused when only downloads are paused", () => {
    const scheduler = new TaskScheduler();
    scheduler.pauseSourceQueue();
    const refreshTask: TaskRecord = {
      id: "refresh-1", lane: "source", kind: "source.refreshNovel", priority: "user",
      title: "Refresh Novel 1", source: { id: "source", name: "Source" },
      subject: { novelId: 1, novelName: "Novel 1", pluginId: "source" }, status: "queued",
      createdAt: 1, canCancel: true, canRetry: false, queueIndex: 0, queueSize: 1,
    };
    state.snapshot = {
      ...scheduler.getSnapshot(), sourceQueueOrder: ["source"], sourceQueuesTotal: 1,
      records: [chapter(1, 1, "queued", 0), refreshTask],
    };
    const $ = load(renderToStaticMarkup(<MantineProvider><DownloadsQueueView /></MantineProvider>));
    expect($(".norea-task-work-status").text()).toBe("Paused");
    expect($(".norea-downloads-other .norea-task-row-detail").text()).not.toContain("paused");
  });

  it("shows novel update checks and full metadata refreshes under Other activity rather than Downloads", () => {
    const checkTask: TaskRecord = {
      id: "check-1", lane: "source", kind: "source.checkLibraryUpdates", priority: "user",
      title: "Check for new chapters: Novel 1", source: { id: "source", name: "Source" },
      subject: { novelId: 1, novelName: "Novel 1", pluginId: "source" }, status: "queued",
      createdAt: 1, canCancel: true, canRetry: false, queueIndex: 0, queueSize: 2,
    };
    const refreshTask: TaskRecord = {
      id: "refresh-2", lane: "source", kind: "source.refreshNovel", priority: "user",
      title: "Refresh all details: Novel 2", source: { id: "source", name: "Source" },
      subject: { novelId: 2, novelName: "Novel 2", pluginId: "source" }, status: "queued",
      createdAt: 2, canCancel: true, canRetry: false, queueIndex: 1, queueSize: 2,
    };
    const batchTask: TaskRecord = {
      id: "batch-1", lane: "main", kind: "library.refreshNovels", priority: "deferred",
      title: "Refresh all details", status: "queued", progress: { current: 0, total: 2 },
      createdAt: 0, canCancel: true, canRetry: false,
    };
    state.snapshot = {
      ...new TaskScheduler().getSnapshot(), sourceQueueOrder: ["source"], sourceQueuesTotal: 1,
      records: [batchTask, checkTask, refreshTask], total: 3, queued: 3,
    };
    const $ = load(renderToStaticMarkup(<MantineProvider><DownloadsQueueView /></MantineProvider>));
    expect($(".norea-downloads-work-section")).toHaveLength(0);
    expect($(".norea-task-work-group")).toHaveLength(0);
    expect($(".norea-downloads-other").attr("data-collapsed")).toBeUndefined();
    expect($(".norea-downloads-other .norea-task-row-title").map((_, el) => $(el).text()).get()).toEqual([
      "Check for new chapters: Novel 1",
      "Refresh all details: Novel 2",
      "Refresh all details",
    ]);
  });

  it("shows pause, sort and settings directly while keeping rare queue actions in the overflow", () => {
    state.snapshot = { ...new TaskScheduler().getSnapshot(), sourceQueueOrder: ["source"], sourceQueuesTotal: 1, records: [chapter(1, 1, "queued", 0)] };
    const $ = load(renderToStaticMarkup(<MantineProvider><DownloadsQueueView /></MantineProvider>));
    const header = $(".norea-app-bar-actions");
    expect(header.find("button").first().attr("aria-label")).toBe("Pause downloads");
    expect(header.find("button").first().text()).toBe("");
    expect(header.find('button[aria-label="Download settings"]')).toHaveLength(1);
    expect(header.find('button[aria-label="Sort"]')).toHaveLength(1);
    expect(header.find('button[aria-label="More"]')).toHaveLength(1);
    expect($("h1.norea-app-bar-title").text()).toContain("Downloads");
  });

  it("omits Needs attention when nothing needs the user", () => {
    state.snapshot = { ...new TaskScheduler().getSnapshot(), records: [chapter(1, 1, "queued", 0)], sourceQueueOrder: ["source"], sourceQueuesTotal: 1 };
    const $ = load(renderToStaticMarkup(<MantineProvider><DownloadsQueueView /></MantineProvider>));
    expect($(".norea-downloads-attention")).toHaveLength(0);
  });

  it("places completed history after pending work", () => {
    expect(workTitles([
      chapter(1, 1, "succeeded"), chapter(2, 2, "queued", 0), chapter(3, 3, "failed"),
    ])).toEqual(["Novel 2", "Novel 3", "Novel 1"]);
  });

  it("scopes the header Pause/Resume button strictly to download tasks and VPN runs, ignoring Other activity", () => {
    const refreshTask: TaskRecord = {
      id: "refresh-only", lane: "source", kind: "source.refreshNovel", priority: "user",
      title: "Refresh Novel 1", source: { id: "source", name: "Source" },
      subject: { novelId: 1, novelName: "Novel 1", pluginId: "source" }, status: "running",
      createdAt: 1, canCancel: true, canRetry: false, queueIndex: 0, queueSize: 1,
    };

    // Only non-download source activity exists: header Pause/Resume button must be disabled.
    state.buttons = [];
    state.snapshot = {
      ...new TaskScheduler().getSnapshot(), sourceQueueOrder: ["source"], sourceQueuesTotal: 1,
      records: [refreshTask], total: 1, running: 1,
    };
    const $onlyOther = load(renderToStaticMarkup(<MantineProvider><DownloadsQueueView /></MantineProvider>));
    const disabledPause = $onlyOther('.norea-app-bar-actions button[aria-label="Pause downloads"]');
    expect(disabledPause).toHaveLength(1);
    expect(disabledPause.attr("disabled")).toBeDefined();

    // Paused VPN run + non-download source activity (no ordinary download tasks, sourceQueuesPaused=false):
    // header button must stay enabled and reflect the paused VPN download state ("Resume downloads").
    state.vpn.run = {
      id: "run", status: "paused", workerCount: 3,
      captchaPolicy: "nextProfile", cloudflarePolicy: "nextProfile",
      activeWorkers: 0, connectingWorkers: 0, closingWorkers: 0,
    };
    try {
      const $pausedVpn = load(renderToStaticMarkup(<MantineProvider><DownloadsQueueView /></MantineProvider>));
      const resumeBtn = $pausedVpn('.norea-app-bar-actions button[aria-label="Resume downloads"]');
      expect(resumeBtn).toHaveLength(1);
      expect(resumeBtn.attr("disabled")).toBeUndefined();
      expect($pausedVpn('.norea-app-bar-actions button[aria-label="Pause downloads"]')).toHaveLength(0);
    } finally {
      state.vpn.run = undefined;
    }

    // Download task alongside non-download activity: header button tracks the unified download pause gate.
    const scheduler = new TaskScheduler();
    scheduler.pauseTaskGroup("downloads");
    state.snapshot = {
      ...scheduler.getSnapshot(), sourceQueueOrder: ["source"], sourceQueuesTotal: 1,
      records: [chapter(1, 1, "queued", 0), refreshTask], total: 2, queued: 1, running: 1,
    };
    const $pausedDownload = load(renderToStaticMarkup(<MantineProvider><DownloadsQueueView /></MantineProvider>));
    const resumeDownload = $pausedDownload('.norea-app-bar-actions button[aria-label="Resume downloads"]');
    expect(resumeDownload).toHaveLength(1);
    expect(resumeDownload.attr("disabled")).toBeUndefined();

    // Completed download history alone must not override a paused VPN run or enable Pause when idle.
    state.snapshot = {
      ...new TaskScheduler().getSnapshot(), sourceQueueOrder: ["source"], sourceQueuesTotal: 1,
      records: [chapter(2, 1, "succeeded")], total: 1, succeeded: 1,
    };
    const $completedOnly = load(renderToStaticMarkup(<MantineProvider><DownloadsQueueView /></MantineProvider>));
    expect($completedOnly('.norea-app-bar-actions button[aria-label="Pause downloads"]').attr("disabled")).toBeDefined();

    state.vpn.run = {
      id: "run", status: "paused", workerCount: 3,
      captchaPolicy: "nextProfile", cloudflarePolicy: "nextProfile",
      activeWorkers: 0, connectingWorkers: 0, closingWorkers: 0,
    };
    try {
      const $completedWithPausedVpn = load(renderToStaticMarkup(<MantineProvider><DownloadsQueueView /></MantineProvider>));
      const resumeWithHistory = $completedWithPausedVpn('.norea-app-bar-actions button[aria-label="Resume downloads"]');
      expect(resumeWithHistory).toHaveLength(1);
      expect(resumeWithHistory.attr("disabled")).toBeUndefined();
    } finally {
      state.vpn.run = undefined;
    }

    // A globally paused queue with zero active tasks must keep Resume enabled so the user can release the gate.
    state.snapshot = {
      ...scheduler.getSnapshot(), sourceQueueOrder: [], sourceQueuesTotal: 0,
      records: [], total: 0,
    };
    const $pausedEmpty = load(renderToStaticMarkup(<MantineProvider><DownloadsQueueView /></MantineProvider>));
    const resumeEmpty = $pausedEmpty('.norea-app-bar-actions button[aria-label="Resume downloads"]');
    expect(resumeEmpty).toHaveLength(1);
    expect(resumeEmpty.attr("disabled")).toBeUndefined();
  });
});

describe("virtual task row geometry", () => {
  it.each([[100, 72], [125, 90], [75, 54]])("sizes rows from the %i%% root font scale", (fontScalePercent, rowHeight) => {
    state.fontScalePercent = fontScalePercent;
    const records: TaskRecord[] = Array.from({ length: 81 }, (_, index) => ({
      id: `main-${index}`, lane: "main", kind: "plugin.install", priority: "user",
      title: `Install ${index}`, status: index === 0 ? "running" : "queued", createdAt: index, canCancel: true, canRetry: false,
    }));
    state.snapshot = { ...new TaskScheduler().getSnapshot(), records, total: records.length };
    try {
      const $ = load(renderToStaticMarkup(<MantineProvider><DownloadsQueueView /></MantineProvider>));
      expect($(".norea-task-virtual-spacer").attr("style")).toBe(`height:${81 * rowHeight}px`);
    } finally {
      state.fontScalePercent = 100;
    }
  });
});


it("opens Download settings directly without replacing the back destination", () => {
  state.menus = [];
  state.buttons = [];
  state.navigate.mockReset();
  workTitles([]);
  const button = state.buttons.find(button => button.label === "Download settings")!;
  expect(button).toBeDefined();
  expect(state.menus.flat().some(item => item.label === "Download settings")).toBe(false);
  button.onClick!({} as never);
  expect(state.navigate).toHaveBeenCalledWith({ to: "/settings", search: { section: "downloads" } });
});

it("keeps the OS battery control out of the downloads queue", () => {
  vi.stubGlobal("window", { __NoreaAndroidBatteryOptimization: { isIgnoring: () => false, request: vi.fn() } });
  try {
    workTitles([]);
    const markup = renderToStaticMarkup(<MantineProvider><DownloadsQueueView /></MantineProvider>);
    expect(markup).not.toContain("Battery optimization exemption");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("enables Clear errors for persisted attention failures and clears both failed tasks and persisted failures", async () => {
  const { taskScheduler } = await import("../lib/tasks/scheduler");
  const clearFailedSpy = vi.spyOn(taskScheduler, "clearFailedTasks").mockImplementation(() => 0);
  state.menus = [];
  state.forgetFailures.mockClear();
  state.failures = [
    {
      chapterId: 10, pluginId: "source", failureClass: "content",
      messageSummary: "This chapter is not on the content server, and no original source is available.",
      challengeUrl: null, attempts: 1, nextRetryAt: null, jobJson: "{}", updatedAt: 10,
    },
    {
      chapterId: 11, pluginId: "source", failureClass: "transient",
      messageSummary: "HTTP 503",
      challengeUrl: null, attempts: 1, nextRetryAt: Date.now() + 60_000, jobJson: "{}", updatedAt: 11,
    },
  ];
  try {
    workTitles([]);
    const clearItem = state.menus.flat().find((item) => item.label === "Clear errors");
    expect(clearItem).toBeDefined();
    expect(clearItem?.disabled).toBe(false);
    await clearItem!.onClick!();
    expect(clearFailedSpy).toHaveBeenCalledTimes(1);
    expect(state.forgetFailures).toHaveBeenCalledWith([10]);

    // Waiting automatic retries alone should keep Clear errors disabled.
    state.menus = [];
    state.failures = [state.failures[1]!];
    workTitles([]);
    const disabledItem = state.menus.flat().find((item) => item.label === "Clear errors");
    expect(disabledItem?.disabled).toBe(true);
  } finally {
    state.failures = [];
    clearFailedSpy.mockRestore();
  }
});

it("renders task and source sort menu items as Mantine Button controls", async () => {
  let tree: ReturnType<typeof TaskSortSheet> | undefined;
  function Probe() {
    tree = TaskSortSheet({ onClose: vi.fn(), opened: true });
    return null;
  }
  const harness = mountBackNavigationHarness();
  try {
    await harness.render(<Probe />);
    const buttons = collectElements(tree).filter((element) => element.type === Button);
    expect(buttons).toHaveLength(8);
    expect(buttons.every((button) => button.props.className === "norea-task-sort-option")).toBe(true);
  } finally {
    await harness.unmount();
  }
});
