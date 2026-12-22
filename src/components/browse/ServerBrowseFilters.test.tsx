import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import en from "../../../strings/languages/en/app.json";
import ko from "../../../strings/languages/ko/app.json";

const locale = vi.hoisted(() => ({ strings: {} as Record<string, string> }));
vi.mock("../../i18n", () => ({
  useTranslation: () => ({
    t: (key: string, values: Record<string, unknown> = {}) =>
      Object.entries(values).reduce(
        (message, [name, value]) => message.replace(`{${name}}`, String(value)),
        locale.strings[key] ?? key,
      ),
  }),
}));

import { Checkbox, Radio, TextInput } from "@mantine/core";
import {
  collectElements,
  mountBackNavigationHarness,
  type BackNavigationHarness,
} from "../../test/android-back-navigation.test-support";
import { ChipButton } from "../ChipButton";
import { SegmentedToggle } from "../SegmentedToggle";
import { UserCategoryName } from "../UserCategoryName";
import { ResponsiveSheet } from "../ui/ResponsiveSheet";
import { ServerDisplayOptions } from "./SourceDisplayOptions";
import {
  countActiveServerBrowseFilters,
  ServerBrowseFilters,
  type ServerBrowseFilterSelection,
  type ServerBrowseSortOrder,
  type ServerViewOptionsTab,
} from "./ServerBrowseFilters";

let harness: BackNavigationHarness | undefined;
let tree: ReactNode;
const onChange = vi.fn();
const onClose = vi.fn();
const onSortOrderChange = vi.fn();
const onTabChange = vi.fn();
const sources = [{ id: "source-a", workCount: 1200 }, { id: "source-b", workCount: 3 }];
const statuses = [
  { status: "Ongoing" as const, workCount: 40 },
  { status: "Completed" as const, workCount: 12 },
  { status: "On Hiatus" as const, workCount: 2 },
];
const categories = [
  { id: "cat-reading", name: "Reading", workCount: 25 },
  { id: "cat-done", name: "Finished", workCount: 10 },
];
const tags = [
  { tag: "Fantasy", workCount: 30 },
  { tag: "Drama", workCount: 8 },
];

const EMPTY_SELECTION: ServerBrowseFilterSelection = {
  categories: [],
  source: "",
  statuses: [],
  tagMatch: "and",
  tags: [],
  uncategorized: false,
};

function Probe({
  filter,
  opened = false,
  sortOrder = "server",
  tab = "filter",
}: {
  filter: ServerBrowseFilterSelection;
  opened?: boolean;
  sortOrder?: ServerBrowseSortOrder;
  tab?: ServerViewOptionsTab;
}) {
  tree = ServerBrowseFilters({
    catalogFilters: {
      categories,
      sources,
      statuses,
      tags,
      uncategorizedCount: 4,
    },
    filter,
    filtersLoading: false,
    onChange,
    sourceName: id => id === "source-a" ? "Source A" : id,
    viewOptions: {
      onClose,
      onSortOrderChange,
      onTabChange,
      opened,
      sortOrder,
      tab,
    },
  });
  return null;
}

async function render(
  filter: Partial<ServerBrowseFilterSelection> = {},
  options: { opened?: boolean; sortOrder?: ServerBrowseSortOrder; tab?: ServerViewOptionsTab } = {},
) {
  harness = mountBackNavigationHarness();
  await harness.render(
    <Probe
      filter={{ ...EMPTY_SELECTION, ...filter }}
      opened={options.opened}
      sortOrder={options.sortOrder}
      tab={options.tab}
    />,
  );
  const elements = collectElements(tree);
  return {
    chip: (label: string) => elements.filter(element => {
      if (element.type !== ChipButton) return false;
      const children = element.props.children as ReactNode;
      return children === label || collectElements(children).some(
        child => child.type === UserCategoryName && child.props.name === label,
      );
    }),
    elements,
  };
}

afterEach(async () => {
  await harness?.unmount();
  harness = undefined;
});

beforeEach(() => {
  onChange.mockClear();
  onClose.mockClear();
  onSortOrderChange.mockClear();
  onTabChange.mockClear();
});

it.each([en, ko])("offers Ongoing and Completed as pressable status chips without Clear when nothing is filtered", async (strings) => {
  locale.strings = strings;
  const { chip } = await render();
  expect(chip(strings["novel.status.ongoing"])[0]!.props.selected).toBe(false);
  expect(chip(strings["novel.status.completed"])[0]!.props.selected).toBe(false);
  expect(chip(strings["common.clear"])).toHaveLength(0);
  (chip(strings["novel.status.completed"])[0]!.props.onClick as () => void)();
  expect(onChange).toHaveBeenLastCalledWith({ statuses: ["Completed"] });
});

it.each([en, ko])("shows active category, uncategorized, status, source, and tag chips, toggles them off, and clears all filters", async (strings) => {
  locale.strings = strings;
  const selection: ServerBrowseFilterSelection = {
    categories: ["cat-reading"],
    source: "source-a",
    statuses: ["Ongoing", "On Hiatus"],
    tagMatch: "and",
    tags: ["Fantasy"],
    uncategorized: true,
  };
  expect(countActiveServerBrowseFilters(selection)).toBe(6);
  const { chip } = await render(selection);
  expect(chip(strings["library.tagFilters.quickAnd"])).toHaveLength(0);
  expect(chip(strings["novel.status.ongoing"])[0]!.props.selected).toBe(true);
  expect(chip(strings["novel.status.onHiatus"])[0]!.props.selected).toBe(true);
  expect(chip("Reading")[0]!.props.selected).toBe(true);
  expect(chip(strings["categories.uncategorized"])[0]!.props.selected).toBe(true);
  expect(chip("Source A")[0]!.props.selected).toBe(true);
  expect(chip("Fantasy")[0]!.props.selected).toBe(true);

  (chip(strings["novel.status.ongoing"])[0]!.props.onClick as () => void)();
  expect(onChange).toHaveBeenLastCalledWith({ statuses: ["On Hiatus"] });

  (chip("Reading")[0]!.props.onClick as () => void)();
  expect(onChange).toHaveBeenLastCalledWith({ categories: [] });

  (chip(strings["categories.uncategorized"])[0]!.props.onClick as () => void)();
  expect(onChange).toHaveBeenLastCalledWith({ uncategorized: false });

  (chip("Source A")[0]!.props.onClick as () => void)();
  expect(onChange).toHaveBeenLastCalledWith({ source: "" });

  (chip("Fantasy")[0]!.props.onClick as () => void)();
  expect(onChange).toHaveBeenLastCalledWith({ tags: [] });

  (chip(strings["common.clear"])[0]!.props.onClick as () => void)();
  expect(onChange).toHaveBeenLastCalledWith({
    categories: [],
    source: "",
    statuses: [],
    tags: [],
    uncategorized: false,
  });
});

it("renders merged tabbed view options with filter grids, sort options, and server display options", async () => {
  locale.strings = en;
  const { elements } = await render({ statuses: ["Completed"], source: "" }, { opened: true, tab: "filter" });
  const sheet = elements.find(element => element.type === ResponsiveSheet)!;
  expect(sheet.props.className).toBe("norea-library-view-options norea-sheet--tabbed");
  expect(sheet.props.title).toBe(en["library.viewOptions.title"]);
  const sheetElements = collectElements(sheet.props.children as ReactNode);

  const grids = sheetElements.filter(
    element => typeof element.props.className === "string" && element.props.className.includes("norea-library-filter-grid"),
  );
  expect(grids).toHaveLength(4);

  const checkboxGroups = sheetElements.filter(element => element.type === Checkbox.Group);
  expect(checkboxGroups.map(group => group.props.label)).toEqual([
    en["categories.title"],
    en["library.statusFilters.title"],
  ]);

  const categoryCheckboxes = collectElements(checkboxGroups[0]!.props.children as ReactNode).filter(element => element.type === Checkbox);
  expect(categoryCheckboxes.map(box => box.props.value)).toEqual(["cat-reading", "cat-done", "$uncategorized"]);
  (checkboxGroups[0]!.props.onChange as (values: string[]) => void)(["cat-reading", "$uncategorized"]);
  expect(onChange).toHaveBeenLastCalledWith({ categories: ["cat-reading"], uncategorized: true });

  const statusCheckboxes = collectElements(checkboxGroups[1]!.props.children as ReactNode).filter(element => element.type === Checkbox);
  expect(statusCheckboxes.map(box => box.props.value)).toEqual(["Ongoing", "Completed", "On Hiatus"]);
  (checkboxGroups[1]!.props.onChange as (values: string[]) => void)(["Completed", "On Hiatus"]);
  expect(onChange).toHaveBeenLastCalledWith({ statuses: ["Completed", "On Hiatus"] });

  const sourceGroup = sheetElements.find(element => element.type === Radio.Group && element.props.label === en["library.sources.title"])!;
  const sourceRadios = collectElements(sourceGroup.props.children as ReactNode).filter(element => element.type === Radio);
  expect(sourceRadios.map(radio => radio.props.value)).toEqual(["", "source-a", "source-b"]);
  const counts = collectElements(sourceRadios[1]!.props.label as ReactNode).filter(element => element.props.className === "norea-library-option-count");
  expect(counts[0]!.props.children).toBe((1200).toLocaleString());
  (sourceGroup.props.onChange as (value: string) => void)("source-b");
  expect(onChange).toHaveBeenLastCalledWith({ source: "source-b" });

  const tagInput = sheetElements.find(element => element.type === TextInput)!;
  expect(tagInput.props.placeholder).toBe(en["library.tagFilters.searchPlaceholder"]);
  const tagModeToggle = sheetElements.find(
    element => element.type === SegmentedToggle && element.props["aria-label"] === en["library.tagFilters.matchMode"],
  )!;
  expect(tagModeToggle).toBeDefined();
  expect(tagModeToggle.props.value).toBe("and");
  (tagModeToggle.props.onChange as (value: string) => void)("or");
  expect(onChange).toHaveBeenLastCalledWith({ tagMatch: "or" });
  const tagList = sheetElements.find(
    element => typeof element.props.className === "string" && element.props.className.includes("norea-library-tag-list"),
  )!;
  const tagCheckboxes = collectElements(tagList.props.children as ReactNode).filter(element => element.type === Checkbox);
  expect(tagCheckboxes).toHaveLength(2);
  (tagCheckboxes[0]!.props.onChange as () => void)();
  expect(onChange).toHaveBeenLastCalledWith({ tags: ["Fantasy"] });

  const sortGroup = sheetElements.find(element => element.type === Radio.Group && element.props.label === en["source.sortLoaded"])!;
  (sortGroup.props.onChange as (value: string) => void)("desc");
  expect(onSortOrderChange).toHaveBeenLastCalledWith("desc");

  expect(sheetElements.some(element => element.type === ServerDisplayOptions)).toBe(true);
});

it.each([en, ko])("shows and toggles the quick AND/OR tag match chip when multiple server tags are selected", async (strings) => {
  locale.strings = strings;
  const first = await render({ tagMatch: "and", tags: ["Fantasy", "Drama"] });
  expect(first.chip(strings["library.tagFilters.quickAnd"])).toHaveLength(1);
  (first.chip(strings["library.tagFilters.quickAnd"])[0]!.props.onClick as () => void)();
  expect(onChange).toHaveBeenLastCalledWith({ tagMatch: "or" });

  await harness?.unmount();
  harness = undefined;
  const second = await render({ tagMatch: "or", tags: ["Fantasy", "Drama"] });
  expect(second.chip(strings["library.tagFilters.quickOr"])).toHaveLength(1);
  (second.chip(strings["library.tagFilters.quickOr"])[0]!.props.onClick as () => void)();
  expect(onChange).toHaveBeenLastCalledWith({ tagMatch: "and" });
});
