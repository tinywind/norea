import { MantineProvider } from "@mantine/core";
import { readFileSync } from "node:fs";
import { load } from "cheerio";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { LibraryNovel } from "../../db/queries/novel";
import type { LibraryDisplayMode } from "../../store/library";

vi.mock("../../i18n", () => ({
  useTranslation: () => ({ locale: "en", t: (key: string) => key }),
  formatRelativeTimeForLocale: () => "now",
}));
vi.mock("../../lib/use-novel-cover-source", () => ({
  useNovelCoverSource: (_novel: unknown, options?: { allowSourceFallback?: boolean }) =>
    options?.allowSourceFallback ? "https://source.test/landscape-cover.png" : null,
}));

import { LibraryGrid, LibraryGridSkeleton } from "./LibraryGrid";

const novel: LibraryNovel = {
  id: 7, pluginId: "demo", sourceNovelId: "book", path: "/book", name: "Book", cover: "/landscape-cover.png",
  author: "Author", inLibrary: true, isLocal: false, totalChapters: 10,
  chaptersDownloaded: 2, chaptersUnread: 8, readingProgress: 2,
  lastReadAt: null, lastUpdatedAt: 1,
};

it.each<LibraryDisplayMode>(["comfortable", "compact", "cover-only", "list"])(
  "recovers and fills the thumbnail with the cover in library %s mode",
  (displayMode) => {
    const html = renderToStaticMarkup(
      <MantineProvider>
        <LibraryGrid
          display={{
            displayMode,
            novelsPerRow: 3,
            showDownloadBadges: true,
            showNumberBadges: false,
            showUnreadBadges: true,
          }}
          novels={[novel]}
        />
      </MantineProvider>,
    );
    expect(html).toContain('src="https://source.test/landscape-cover.png"');
    expect(html).toContain('style="object-fit:cover"');
  },
);

function renderGrid(displayMode: LibraryDisplayMode) {
  return load(renderToStaticMarkup(
    <MantineProvider>
      <LibraryGrid
        display={{
          displayMode,
          novelsPerRow: 3,
          showDownloadBadges: true,
          showNumberBadges: false,
          showUnreadBadges: true,
        }}
        novels={[novel, { ...novel, id: 8, name: "Other", chaptersUnread: 0, chaptersDownloaded: 0 }]}
      />
    </MantineProvider>,
  ));
}

it.each<LibraryDisplayMode>(["comfortable", "compact", "cover-only", "list"])(
  "makes each %s item one button with no nested controls",
  (displayMode) => {
    const $ = renderGrid(displayMode);
    expect($("li > button")).toHaveLength(2);
    expect($("button button, button a, button input")).toHaveLength(0);
    expect($("[role=button]")).toHaveLength(0);
  },
);

it("names unread and downloaded badges for screen readers and drops the status dot", () => {
  const $ = renderGrid("comfortable");
  const first = $("li > button").first();
  expect(first.text()).toContain("library.grid.unreadBadge");
  expect(first.text()).toContain("library.grid.downloadedBadge");
  expect(first.text()).toContain("Author");
  expect($("li > button").last().text()).not.toContain("library.grid.unreadBadge");
  expect($.root().text()).not.toMatch(/common\.(synced|saved)/);
});

it("tells the unread and downloaded badges apart by icon and hover label", () => {
  const $ = renderGrid("comfortable");
  const unread = $('[data-kind="unread"]').first();
  const downloaded = $('[data-kind="downloaded"]').first();
  expect(unread.attr("title")).toBe("library.grid.unreadBadge");
  expect(downloaded.attr("title")).toBe("library.grid.downloadedBadge");
  expect(unread.find("svg").attr("class")).toContain("tabler-icon-point-filled");
  expect(downloaded.find("svg").attr("class")).toContain("tabler-icon-cloud-check");
});

it.each<LibraryDisplayMode>(["comfortable", "compact"])(
  "keeps just unread on the %s cover and shows the download below it",
  (displayMode) => {
    const first = renderGrid(displayMode)("li > button").first();
    const coverBadges = first.find(".norea-library-card-cover [data-kind]");
    expect(coverBadges).toHaveLength(1);
    expect(coverBadges.attr("data-kind")).toBe("unread");
    expect(first.find('.norea-library-card-meta [data-kind="downloaded"]')).toHaveLength(1);
  },
);

it.each<LibraryDisplayMode>(["cover-only", "list"])(
  "keeps downloaded and unread together in %s mode",
  (displayMode) => {
    const first = renderGrid(displayMode)("li > button").first();
    expect(first.find('.norea-library-badge-group [data-kind="downloaded"]')).toHaveLength(1);
    expect(first.find('.norea-library-badge-group [data-kind="unread"]')).toHaveLength(1);
    expect(first.find(".norea-library-card-meta")).toHaveLength(0);
  },
);

it("leaves the counts untouched while selecting and draws the check as a ring in the bottom corner", () => {
  const css = readFileSync(new URL("../../styles/library.css", import.meta.url), "utf8");
  expect(css).not.toMatch(/\.norea-library-card\[aria-pressed\] \.norea-library-card-cover \.norea-library-badges/);
  const check = /\.norea-library-check \{([^}]*)\}/.exec(css)?.[1] ?? "";
  expect(check).toContain("bottom: var(--norea-space-1)");
  expect(check).not.toMatch(/\btop:/);
  expect(check).toContain("background: rgb(0 0 0 / 0.25)");
  expect(check).toContain("border: 0.125rem solid #fff");
  expect(check).toContain("box-shadow: 0 1px 3px rgb(0 0 0 / 0.35)");
  expect(/\.norea-library-card-title \{([^}]*)\}/.exec(css)?.[1]).toContain("line-height: var(--norea-leading-normal)");
});

it("shows a goal novel's offline state on its downloaded badge, even before anything is downloaded", () => {
  const $ = load(renderToStaticMarkup(
    <MantineProvider>
      <LibraryGrid
        display={{
          displayMode: "comfortable",
          novelsPerRow: 3,
          showDownloadBadges: true,
          showNumberBadges: false,
          showUnreadBadges: false,
        }}
        novels={[novel, { ...novel, id: 8, chaptersDownloaded: 0 }, { ...novel, id: 9 }, { ...novel, id: 10, chaptersDownloaded: 0 }]}
        offlineStates={new Map([[7, "ready"], [8, "downloading"], [9, "attention"]])}
      />
    </MantineProvider>,
  ));
  const badges = $('[data-kind="downloaded"]');
  expect(badges.map((_, badge) => $(badge).attr("data-goal-state")).get()).toEqual(["ready", "downloading", "attention"]);
  expect(badges.eq(0).attr("title")).toBe("library.grid.downloadedBadge · library.grid.offline.ready");
  expect(badges.eq(0).find("svg").attr("class")).toContain("tabler-icon-cloud-check");
  expect(badges.eq(1).find("svg").attr("class")).toContain("tabler-icon-download");
  expect(badges.eq(2).find("svg").attr("class")).toContain("tabler-icon-alert-triangle");
});

it("shows the title only on the cover in covers-only mode", () => {
  const $ = renderGrid("cover-only");
  expect($("li > button").first().find("[aria-hidden=true] .norea-console-cover")).toHaveLength(0);
  expect($("li > button").first().text()).not.toContain("Author");
});

it.each<LibraryDisplayMode>(["comfortable", "compact", "list"])(
  "shows assigned categories in %s mode while omitting the active category tab",
  (displayMode) => {
    const categorized: LibraryNovel = {
      ...novel,
      categories: [
        { id: 1, name: "Star" },
        { id: 2, name: "Reading" },
      ],
    };
    const onlyReading: LibraryNovel = {
      ...novel,
      id: 8,
      name: "Single",
      categories: [{ id: 2, name: "Reading" }],
    };
    const renderWithTab = (selectedCategoryId: number | null) =>
      load(renderToStaticMarkup(
        <MantineProvider>
          <LibraryGrid
            display={{
              displayMode,
              novelsPerRow: 3,
              showDownloadBadges: false,
              showNumberBadges: false,
              showUnreadBadges: false,
            }}
            novels={[categorized, onlyReading]}
            selectedCategoryId={selectedCategoryId}
          />
        </MantineProvider>,
      ));

    const allTab = renderWithTab(null);
    const labels = allTab('[aria-label="categories.listLabel"]');
    expect(labels.map((_, el) => allTab(el).text()).get()).toEqual(["Star, Reading", "Reading"]);
    if (displayMode !== "list") {
      expect(labels.filter(".norea-library-card-meta > *")).toHaveLength(2);
    }

    const readingTab = renderWithTab(2);
    const readingLabels = readingTab('[aria-label="categories.listLabel"]').map((_, el) => readingTab(el).text()).get();
    expect(readingLabels).toEqual(["Star"]);
  },
);

it("keeps categories hidden in covers-only mode", () => {
  const categorized: LibraryNovel = {
    ...novel,
    categories: [{ id: 1, name: "Star" }],
  };
  const $ = load(renderToStaticMarkup(
    <MantineProvider>
      <LibraryGrid
        display={{
          displayMode: "cover-only",
          novelsPerRow: 3,
          showDownloadBadges: false,
          showNumberBadges: false,
          showUnreadBadges: false,
        }}
        novels={[categorized]}
        selectedCategoryId={null}
      />
    </MantineProvider>,
  ));
  expect($('[aria-label="categories.listLabel"]')).toHaveLength(0);
});

it.each<LibraryDisplayMode>(["comfortable", "list"])("announces one busy status for the %s loading skeleton", (displayMode) => {
  const $ = load(renderToStaticMarkup(
    <MantineProvider>
      <LibraryGridSkeleton displayMode={displayMode} label="Loading library" novelsPerRow={3} />
    </MantineProvider>,
  ));
  expect($("[role=status]").attr("aria-busy")).toBe("true");
  expect($("[role=status]").attr("aria-label")).toBe("Loading library");
  expect($("[role=status] > ul").attr("aria-hidden")).toBe("true");
  expect($("button")).toHaveLength(0);
});

it("renders the exact novels-per-row count on phones without a minimum-width clamp and auto-fills from 768px", () => {
  const css = readFileSync(new URL("../../styles/library.css", import.meta.url), "utf8");
  const baseRule = /\.norea-library-grid \{([^}]*)\}/.exec(css)?.[1] ?? "";
  expect(baseRule).toContain("grid-template-columns: repeat(var(--norea-library-grid-columns), minmax(0, 1fr));");
  expect(baseRule).not.toContain("6.5rem");
  expect(css).toMatch(
    /@media \(min-width: 768px\) \{\s*\.norea-library-grid \{[^}]*--norea-library-grid-reference: min\(100%, 48rem\);[^}]*grid-template-columns: repeat\(\s*auto-fill,/s,
  );
  const phoneBlock = css.slice(css.indexOf("@media (max-width: 767px)"));
  expect(phoneBlock).toMatch(/\.norea-library-card-title \{[^}]*font-size: var\(--norea-text-xs\);/);
  expect(phoneBlock).toMatch(/\.norea-library-card-overlay \{[^}]*padding: var\(--norea-space-4\) var\(--norea-space-1\) var\(--norea-space-1\);/);
  expect(phoneBlock).toMatch(/\.norea-library-row \.norea-list-item-title \{[^}]*font-size: var\(--norea-text-sm\);/);
});
