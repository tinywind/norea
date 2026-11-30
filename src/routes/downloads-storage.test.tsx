import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { load } from "cheerio";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { DownloadCacheChapter, DownloadCacheNovel } from "../db/queries/download-cache";

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("../components/ChapterCleanupPanel", () => ({ ChapterCleanupPanel: () => null }));
vi.mock("../lib/download-cache-media", () => ({ scheduleDownloadCacheMediaBytesBackfill: vi.fn() }));
vi.mock("../db/queries/download-cache", () => ({
  listDownloadCacheNovels: vi.fn(),
  listDownloadCacheChapters: vi.fn(),
}));
vi.mock("../lib/use-novel-cover-source", () => ({ useNovelCoverSource: () => null }));
vi.mock("../lib/plugins/manager", () => ({ pluginManager: { getPlugin: () => undefined } }));

import { DownloadCacheNovelCard, DownloadsStorageView, downloadedChapterToRead } from "./downloads-storage";

function novel(patch: Partial<DownloadCacheNovel> = {}): DownloadCacheNovel {
  return {
    novelId: 1, novelName: "Novel", novelCover: null, novelPath: "/novel", pluginId: "source", sourceNovelId: "book", pluginName: "Source",
    inLibrary: true, chaptersDownloaded: 120, totalChapters: 300, unreadDownloaded: 20, readDownloaded: 100,
    mediaRepairNeededChapters: 0, totalBytes: 340 * 1024 * 1024, lastDownloadedAt: null, ...patch,
  };
}

function chapter(id: number, position: number, unread: boolean): DownloadCacheChapter {
  return {
    id, novelId: 1, name: `Chapter ${position}`, position, progress: unread ? 0 : 100, readAt: null,
    downloadedAt: null, contentBytes: 1, mediaBytes: 0, mediaRepairNeeded: false, totalBytes: 1,
  };
}

function render(rows: DownloadCacheNovel[]) {
  const client = new QueryClient();
  client.setQueryData(["download-cache"], rows);
  return load(renderToStaticMarkup(
    <QueryClientProvider client={client}><MantineProvider><DownloadsStorageView /></MantineProvider></QueryClientProvider>,
  ));
}

describe("Downloads storage", () => {
  it("shows each novel's count and size on its own line that phones keep", () => {
    const $ = render([novel()]);
    expect($(".norea-downloads-novel-count").text()).toBe("120/300 downloaded · 340 MB");
    const css = readFileSync(new URL("../styles/downloads.css", import.meta.url), "utf8");
    const phone = css.slice(css.indexOf("@media (max-width: 767px)"));
    expect(phone).not.toMatch(/\.norea-downloads-novel-count[^{]*\{\s*display: none/);
    expect(phone).toMatch(/\.norea-downloads-novel-status \{\s*display: none/);
  });

  it("scrolls with the page instead of an inner scroller", () => {
    const css = readFileSync(new URL("../styles/downloads.css", import.meta.url), "utf8");
    expect(css).not.toMatch(/\.norea-downloads-body \{[^}]*overflow/);
    expect(css).not.toMatch(/\.norea-downloads-page \{[^}]*overflow: hidden/);
  });

  it("opens each novel from its title and exposes selection and refresh beside Read", () => {
    const $ = render([novel()]);
    expect($('button[aria-label="Read Novel"]')).toHaveLength(1);
    expect($('button[aria-label="Novel options"]')).toHaveLength(1);
    expect($('h2 button[aria-label="Open novel: Novel"]')).toHaveLength(1);
    expect($('.norea-app-bar-actions button[aria-label="Select"]')).toHaveLength(1);
    expect($('.norea-app-bar-actions button[aria-label="Refresh"]')).toHaveLength(1);
    expect($('.norea-app-bar-actions button[aria-label="Review downloads"]')).toHaveLength(1);
    expect($('.norea-app-bar-actions button[aria-label="More"]')).toHaveLength(1);
    expect($("h1.norea-app-bar-title").text()).toBe("Downloads");
  });

  it("renders a single semantic toggle button with a decorative check indicator in selection mode", () => {
    const renderCard = (selected: boolean) => {
      const client = new QueryClient();
      return load(renderToStaticMarkup(
        <QueryClientProvider client={client}>
          <MantineProvider>
            <DownloadCacheNovelCard
              allDeleting={false}
              novel={novel()}
              onOpenNovel={vi.fn()}
              onReadChapter={vi.fn()}
              onToggleSelected={vi.fn()}
              selected={selected}
              selectionMode
            />
          </MantineProvider>
        </QueryClientProvider>,
      ));
    };

    const $unselected = renderCard(false);
    const unselectedRow = $unselected("button.norea-downloads-novel-row[data-selecting='true']");
    expect(unselectedRow).toHaveLength(1);
    expect(unselectedRow.attr("type")).toBe("button");
    expect(unselectedRow.attr("aria-pressed")).toBe("false");
    expect(unselectedRow.attr("aria-label")).toBe("Select Novel");
    expect(unselectedRow.find("button, input")).toHaveLength(0);
    const unselectedCheck = unselectedRow.find(".norea-downloads-select");
    expect(unselectedCheck.attr("aria-hidden")).toBe("true");
    expect(unselectedCheck.attr("data-checked")).toBeUndefined();
    expect(unselectedCheck.find("svg")).toHaveLength(0);

    const $selected = renderCard(true);
    const selectedRow = $selected("button.norea-downloads-novel-row[data-selecting='true']");
    expect(selectedRow.attr("aria-pressed")).toBe("true");
    const selectedCheck = selectedRow.find(".norea-downloads-select");
    expect(selectedCheck.attr("aria-hidden")).toBe("true");
    expect(selectedCheck.attr("data-checked")).toBe("true");
    expect(selectedCheck.find("svg")).toHaveLength(1);
  });
});

describe("storage rows and header", () => {
  it("badges only a novel outside the library and lists novels in one divided block", () => {
    const $ = render([novel(), novel({ novelId: 2, inLibrary: false, novelName: "Loose" })]);
    expect($(".norea-downloads-list > .norea-downloads-novel")).toHaveLength(2);
    expect($(".norea-downloads-novel").first().find(".norea-downloads-novel-badge-line")).toHaveLength(0);
    expect($(".norea-downloads-novel").last().find(".norea-downloads-library-badge").text()).toBe("Outside library");
    expect($.text()).not.toContain("In library");
  });

  it("puts the totals on one muted line and offers missing images as the one warning pill", () => {
    const $ = render([novel({ mediaRepairNeededChapters: 2 })]);
    expect($(".norea-downloads-summary").text()).toBe("1 titles · 120 chapters · 340 MB on device");
    const warning = $("button.norea-downloads-warning");
    expect(warning.text()).toBe("Missing images");
    expect(warning.attr("aria-pressed")).toBe("false");
    expect(render([])(".norea-downloads-summary")).toHaveLength(0);
  });
});

describe("automatic removal row", () => {
  it("shows the setting's state on top of a non-empty list", () => {
    expect(render([novel()])(".norea-downloads-auto-cleanup").text()).toBe("Auto-remove read chapters: Off");
    expect(render([])(".norea-downloads-auto-cleanup")).toHaveLength(0);
  });
});

describe("downloadedChapterToRead", () => {
  const chapters = [chapter(30, 3, true), chapter(10, 1, false), chapter(20, 2, true)];

  it("opens the remembered chapter when it is downloaded", () => {
    expect(downloadedChapterToRead(chapters, 10)?.id).toBe(10);
  });

  it("falls back to the first unread downloaded chapter, then the first one", () => {
    expect(downloadedChapterToRead(chapters, 99)?.id).toBe(20);
    expect(downloadedChapterToRead([chapter(10, 1, false), chapter(5, 0, false)], undefined)?.id).toBe(5);
    expect(downloadedChapterToRead([], undefined)).toBeUndefined();
  });
});
