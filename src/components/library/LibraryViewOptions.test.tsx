import { Checkbox, Radio, TextInput } from "@mantine/core";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../../../strings/languages/en/app.json";
import ko from "../../../strings/languages/ko/app.json";
import type { LibraryNovelSummary, LibraryStatusFilter } from "../../db/queries/novel";
import type { NovelStatusValue } from "../../lib/plugins/types";

const locale = vi.hoisted(() => ({ strings: {} as Record<string, string> }));
vi.mock("../../i18n", () => ({
  useTranslation: () => ({
    locale: "en",
    t: (key: string) => locale.strings[key] ?? key,
  }),
}));
vi.mock("../ui/ResponsiveSheet", () => ({
  ResponsiveSheet: ({
    children,
    opened,
    title,
  }: {
    children?: ReactNode;
    opened?: boolean;
    title?: ReactNode;
  }) => (opened ? <section aria-label={String(title ?? "")}>{children}</section> : null),
}));

import {
  collectElements,
  mountBackNavigationHarness,
  type BackNavigationHarness,
} from "../../test/android-back-navigation.test-support";
import { useLibraryStore } from "../../store/library";
import { SegmentedToggle } from "../SegmentedToggle";
import { FilterOptions, LibraryViewOptions } from "./LibraryViewOptions";

const counts: LibraryNovelSummary = {
  completeNovels: 2,
  downloadedChapters: 5,
  downloadedNovels: 3,
  lastUpdatedAt: null,
  localNovels: 1,
  repairNeededNovels: 0,
  totalChapters: 20,
  totalNovels: 6,
  unreadChapters: 12,
  unreadNovels: 4,
};

let harness: BackNavigationHarness | undefined;
let rendered: ReactNode;
let renderedSheet: ReactNode;

function OptionsProbe({
  sources = [],
  statuses = [
    { status: "Completed", totalNovels: 3 },
    { status: "Ongoing", totalNovels: 2 },
    { status: "On Hiatus", totalNovels: 1 },
  ],
  tags = [
    { tag: "Fantasy", totalNovels: 4 },
    { tag: "Romance", totalNovels: 2 },
  ],
}: {
  sources?: Array<{ pluginId: string; pluginName: string | null; totalNovels: number }>;
  statuses?: LibraryStatusFilter[];
  tags?: Array<{ tag: string; totalNovels: number }>;
}) {
  rendered = FilterOptions({
    filters: {
      activeSourceId: null,
      counts,
      onSourceChange: vi.fn(),
      sources,
      sourcesLoading: false,
      statuses,
      statusesLoading: false,
      tags,
      tagsLoading: false,
    },
  });
  return null;
}

function SheetProbe() {
  renderedSheet = LibraryViewOptions({
    filters: {
      activeSourceId: null,
      counts,
      onSourceChange: vi.fn(),
      sources: [],
      sourcesLoading: false,
      statuses: [],
      statusesLoading: false,
      tags: [],
      tagsLoading: false,
    },
    onClose: vi.fn(),
    onTabChange: vi.fn(),
    opened: true,
    tab: "filter",
  });
  return null;
}

beforeEach(() => {
  locale.strings = en;
  useLibraryStore.getState().clearFilters();
  useLibraryStore.getState().setTagMatchMode("and");
});

afterEach(async () => {
  await harness?.unmount();
  harness = undefined;
});

describe("LibraryViewOptions", () => {
  it("distinguishes finished-reading checkbox from publication Completed status in en and ko", () => {
    expect(en["library.filter.completed"]).toBe("Finished reading");
    expect(en["novel.status.completed"]).toBe("Completed");
    expect(ko["library.filter.completed"].trim().length).toBeGreaterThan(0);
    expect(ko["novel.status.completed"].trim().length).toBeGreaterThan(0);
    expect(ko["library.filter.completed"]).not.toBe(ko["novel.status.completed"]);
  });

  it("keeps the tabbed ResponsiveSheet marker class", async () => {
    harness = mountBackNavigationHarness();
    await harness.render(<SheetProbe />);

    const sheet = renderedSheet as { props?: { className?: string } };
    expect(sheet.props?.className).toBe("norea-library-view-options norea-sheet--tabbed");
  });

  it("supports multi-select publication status and searchable tag filtering", async () => {
    harness = mountBackNavigationHarness();
    await harness.render(<OptionsProbe />);

    const statusGroup = collectElements(rendered).find(
      (el) => el.type === Checkbox.Group && el.props.label === en["library.statusFilters.title"],
    )!;
    expect(statusGroup).toBeDefined();

    await harness.run(() => {
      (statusGroup.props.onChange as (values: string[]) => void)(["Completed", "On Hiatus"]);
    });
    expect(useLibraryStore.getState().selectedStatuses).toEqual(["Completed", "On Hiatus"]);

    const tagSearch = collectElements(rendered).find((el) => el.type === TextInput)!;
    await harness.run(() => {
      (tagSearch.props.onChange as (e: { currentTarget: { value: string } }) => void)({
        currentTarget: { value: "rom" },
      });
    });

    const visibleCheckboxes = collectElements(rendered).filter((el) => el.type === Checkbox);
    const visibleLabels = visibleCheckboxes.map((checkbox) => {
      const label = checkbox.props.label as { props?: { children?: Array<{ props?: { children?: string } }> } };
      return label?.props?.children?.[0]?.props?.children ?? String(checkbox.props.value ?? "");
    });
    expect(visibleLabels).toContain("Romance");
    expect(visibleLabels).not.toContain("Fantasy");

    const romanceCheckbox = visibleCheckboxes.find((checkbox) => {
      const label = checkbox.props.label as { props?: { children?: Array<{ props?: { children?: string } }> } };
      return label?.props?.children?.[0]?.props?.children === "Romance";
    })!;
    await harness.run(() => {
      (romanceCheckbox.props.onChange as () => void)();
    });
    expect(useLibraryStore.getState().selectedTags).toEqual(["Romance"]);
  });

  it.each([en, ko])("renders and updates the tag AND/OR match mode toggle", async (strings) => {
    locale.strings = strings;
    harness = mountBackNavigationHarness();
    await harness.render(<OptionsProbe />);

    const modeToggle = collectElements(rendered).find(
      (el) => el.type === SegmentedToggle && el.props["aria-label"] === strings["library.tagFilters.matchMode"],
    )!;
    expect(modeToggle).toBeDefined();
    expect(modeToggle.props.value).toBe("and");
    expect(modeToggle.props.data).toEqual([
      { value: "and", label: strings["library.tagFilters.matchAll"] },
      { value: "or", label: strings["library.tagFilters.matchAny"] },
    ]);

    await harness.run(() => {
      (modeToggle.props.onChange as (value: string) => void)("or");
    });
    expect(useLibraryStore.getState().tagMatchMode).toBe("or");

    const updatedToggle = collectElements(rendered).find(
      (el) => el.type === SegmentedToggle && el.props["aria-label"] === strings["library.tagFilters.matchMode"],
    )!;
    expect(updatedToggle.props.value).toBe("or");
  });

  it("renders all filter sections in multi-column block grids with tags at the bottom", async () => {
    harness = mountBackNavigationHarness();
    await harness.render(
      <OptionsProbe
        sources={[
          { pluginId: "source-a", pluginName: "Very Long Source Name That Wraps Cleanly", totalNovels: 5 },
          { pluginId: "source-b", pluginName: "Source B", totalNovels: 1 },
        ]}
      />,
    );

    const elements = collectElements(rendered);
    const grids = elements.filter(
      (el) =>
        typeof el.props.className === "string" &&
        el.props.className.includes("norea-library-filter-grid"),
    );
    expect(grids).toHaveLength(4);
    expect(String(grids[3]?.props.className)).toContain("norea-library-tag-list");

    const statusIndex = elements.findIndex(
      (el) => el.type === Checkbox.Group && el.props.label === en["library.statusFilters.title"],
    );
    const sourcesIndex = elements.findIndex(
      (el) => el.type === Radio.Group && el.props.label === en["library.sources.title"],
    );
    const tagsIndex = elements.findIndex(
      (el) => el.props.role === "group" && typeof el.props["aria-labelledby"] === "string",
    );
    expect(statusIndex).toBeGreaterThan(-1);
    expect(sourcesIndex).toBeGreaterThan(statusIndex);
    expect(tagsIndex).toBeGreaterThan(sourcesIndex);
  });

  it("merges legacy or retired status counts into canonical Ongoing without duplicating options", async () => {
    locale.strings = ko;
    harness = mountBackNavigationHarness();
    await harness.render(
      <OptionsProbe
        statuses={[
          { status: "Ongoing", totalNovels: 34 },
          { status: "Completed", totalNovels: 6 },
          { status: "On Hiatus", totalNovels: 1 },
          { status: "\uC5F0\uC7AC\uC911" as NovelStatusValue, totalNovels: 1 },
          { status: "Unknown" as NovelStatusValue, totalNovels: 2 },
        ]}
      />,
    );

    const statusGroup = collectElements(rendered).find(
      (el) => el.type === Checkbox.Group && el.props.label === ko["library.statusFilters.title"],
    )!;
    const statusCheckboxes = collectElements(statusGroup.props.children as ReactNode).filter(
      (el) => el.type === Checkbox,
    );
    expect(statusCheckboxes.map((checkbox) => checkbox.props.value)).toEqual([
      "Ongoing",
      "Completed",
      "On Hiatus",
    ]);
    const ongoingLabel = statusCheckboxes[0]!.props.label as {
      props?: { children?: Array<{ props?: { children?: string } }> };
    };
    expect(ongoingLabel?.props?.children?.[0]?.props?.children).toBe(ko["novel.status.ongoing"]);
    expect(ongoingLabel?.props?.children?.[1]?.props?.children).toBe("37");
  });
});
