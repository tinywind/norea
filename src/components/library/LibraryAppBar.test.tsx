import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import {
  collectElements,
  mountBackNavigationHarness,
  type BackNavigationHarness,
} from "../../test/android-back-navigation.test-support";
import type { OverflowMenuItem } from "../ui/OverflowMenu";

vi.mock("../../i18n", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

import { LibraryAppBar } from "./LibraryAppBar";

let harness: BackNavigationHarness | undefined;
let tree: ReactNode;
const onSearchChange = vi.fn();
const onRefresh = vi.fn();
const onManageCategories = vi.fn();
const onExtraOverflow = vi.fn();

afterEach(async () => {
  await harness?.unmount();
  harness = undefined;
  onSearchChange.mockClear();
  onRefresh.mockClear();
  onManageCategories.mockClear();
  onExtraOverflow.mockClear();
});

function AppBarProbe({
  activeFilterCount = 0,
  wide,
  search = "",
  refreshDisabled = false,
  refreshing = false,
}: {
  activeFilterCount?: number;
  wide: boolean;
  search?: string;
  refreshDisabled?: boolean;
  refreshing?: boolean;
}) {
  tree = LibraryAppBar({
    actions: { activeFilterCount, onManageCategories, onOpenViewOptions: vi.fn() },
    categoryTabs: wide ? null : <div />,
    overflowItems: [
      { label: "library.settings.title", onClick: onExtraOverflow },
    ],
    refresh: { disabled: refreshDisabled, onRefresh, refreshing },
    search: { onChange: onSearchChange, value: search },
    wide,
  });
  return null;
}

const searchField = () => collectElements(tree).find((element) => element.props.onChange === onSearchChange);
const labeled = (label: string) =>
  collectElements(tree).filter((element) => element.props.label === label || element.props["aria-label"] === label);
const overflowMenuItems = () =>
  (labeled("common.more")[0]?.props.items as readonly OverflowMenuItem[] | undefined) ?? [];

it("keeps search and view options on the phone bar, moves refresh and category management into overflow, and expands search into a field", async () => {
  harness = mountBackNavigationHarness();
  await harness.render(<AppBarProbe wide={false} />);
  expect(searchField()).toBeUndefined();
  expect(labeled("library.search.aria")).toHaveLength(1);
  expect(labeled("library.viewOptions.title")).toHaveLength(1);
  expect(labeled("common.more")).toHaveLength(1);
  expect(labeled("library.refresh")).toHaveLength(0);
  expect(labeled("library.manageCategories")).toHaveLength(0);

  const items = overflowMenuItems();
  expect(items.map((item) => item.label)).toEqual([
    "library.refresh",
    "library.manageCategories",
    "library.settings.title",
  ]);
  await harness.run(() => items.find((item) => item.label === "library.manageCategories")!.onClick());
  expect(onManageCategories).toHaveBeenCalledOnce();

  await harness.run(() => (labeled("library.search.aria")[0]!.props.onClick as () => void)());
  expect(searchField()?.props.autoFocus).toBe(true);
  expect(labeled("common.more")).toHaveLength(0);

  const header = collectElements(tree).find((element) => element.props.backLabel === "library.search.close");
  await harness.run(() => (header!.props.onBack as () => void)());
  expect(onSearchChange).toHaveBeenLastCalledWith("");
  expect(labeled("library.search.aria")).toHaveLength(1);
});

it("shows the inline search field, Refresh, Manage categories and view options directly on wide screens", async () => {
  harness = mountBackNavigationHarness();
  await harness.render(<AppBarProbe wide />);
  expect(searchField()).toBeDefined();
  expect(labeled("library.manageCategories")).toHaveLength(1);
  expect(labeled("library.refresh")).toHaveLength(1);
  expect(labeled("library.viewOptions.title")).toHaveLength(1);
  expect(overflowMenuItems().map((item) => item.label)).toEqual(["library.settings.title"]);
});

it("reports active filter count on the unified view options trigger", async () => {
  harness = mountBackNavigationHarness();
  await harness.render(<AppBarProbe activeFilterCount={3} wide={false} />);
  expect(labeled("library.viewOptions.active")).toHaveLength(1);
});

it("refreshes from the phone overflow menu and disables it while unavailable or already refreshing", async () => {
  harness = mountBackNavigationHarness();
  await harness.render(<AppBarProbe wide={false} />);
  const phoneRefresh = () => overflowMenuItems().find((item) => item.label === "library.refresh")!;
  expect(phoneRefresh().disabled).toBe(false);
  await harness.run(() => phoneRefresh().onClick());
  expect(onRefresh).toHaveBeenCalledTimes(1);

  await harness.render(<AppBarProbe refreshDisabled wide={false} />);
  expect(phoneRefresh().disabled).toBe(true);
  await harness.render(<AppBarProbe refreshing wide={false} />);
  expect(phoneRefresh().disabled).toBe(true);
});
