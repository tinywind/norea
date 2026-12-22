import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import en from "../../../strings/languages/en/app.json";
import ko from "../../../strings/languages/ko/app.json";
import type { LibraryNovelSummary } from "../../db/queries/novel";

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

import {
  collectElements,
  mountBackNavigationHarness,
  type BackNavigationHarness,
} from "../../test/android-back-navigation.test-support";
import { useLibraryStore } from "../../store/library";
import { LibraryQuickFilters } from "./LibraryQuickFilters";

const counts: LibraryNovelSummary = {
  completeNovels: 1, downloadedChapters: 0, downloadedNovels: 2, lastUpdatedAt: null, localNovels: 0,
  repairNeededNovels: 0, totalChapters: 0, totalNovels: 4, unreadChapters: 0, unreadNovels: 3,
};

let harness: BackNavigationHarness | undefined;
let tree: ReactNode;
const onToggleSelection = vi.fn();
const onClearSource = vi.fn();

function ChipsProbe({
  sourceActive,
  sourceLabel = null,
  selectionActive = false,
  selectionDisabled = false,
}: {
  sourceActive: boolean;
  sourceLabel?: string | null;
  selectionActive?: boolean;
  selectionDisabled?: boolean;
}) {
  tree = LibraryQuickFilters({
    counts,
    onClear: vi.fn(),
    selection: {
      active: selectionActive,
      disabled: selectionDisabled,
      onToggle: onToggleSelection,
    },
    source: {
      active: sourceActive,
      label: sourceLabel,
      onClear: onClearSource,
    },
  });
  return null;
}

async function render(sourceActive = false, sourceLabel: string | null = null) {
  harness = mountBackNavigationHarness();
  await harness.render(<ChipsProbe sourceActive={sourceActive} sourceLabel={sourceLabel} />);
  return (label: string) => collectElements(tree).filter((element) => element.props.children === label);
}

afterEach(async () => {
  await harness?.unmount();
  harness = undefined;
});

beforeEach(() => {
  useLibraryStore.getState().clearFilters();
  useLibraryStore.getState().setTagMatchMode("and");
  onToggleSelection.mockClear();
  onClearSource.mockClear();
});

it.each([en, ko])("offers Unread and Downloaded as pressable chips without Clear when nothing is filtered", async (strings) => {
  locale.strings = strings;
  const chip = await render();
  expect(chip(strings["library.filter.unread"])[0]!.props.selected).toBe(false);
  expect(chip(strings["library.filter.downloaded"])[0]!.props.selected).toBe(false);
  expect(chip(strings["common.clear"])).toHaveLength(0);
});

it.each([en, ko])("shows active extra flags, source, status, and tag chips and offers Clear", async (strings) => {
  locale.strings = strings;
  useLibraryStore.getState().setUnreadOnlyMode(true);
  useLibraryStore.getState().setLocalOnlyMode(true);
  useLibraryStore.getState().toggleStatus("Completed");
  useLibraryStore.getState().toggleTag("Romance");
  const chip = await render(true, "Source A");
  expect(chip(strings["library.filter.unread"])[0]!.props.selected).toBe(true);
  expect(chip(strings["library.filter.local"])[0]!.props.selected).toBe(true);
  expect(chip("Source A")[0]!.props.selected).toBe(true);
  expect(chip(strings["novel.status.completed"])[0]!.props.selected).toBe(true);
  expect(chip("Romance")[0]!.props.selected).toBe(true);
  expect(chip(strings["common.clear"])).toHaveLength(1);
  expect(chip(strings["library.tagFilters.quickAnd"])).toHaveLength(0);
  (chip("Source A")[0]!.props.onClick as () => void)();
  expect(onClearSource).toHaveBeenCalledOnce();
});

it.each([en, ko])("shows and toggles the quick AND/OR tag match chip when multiple tags are selected", async (strings) => {
  locale.strings = strings;
  useLibraryStore.getState().setSelectedTags(["Fantasy", "Romance"]);
  const chip = await render();
  expect(chip(strings["library.tagFilters.quickAnd"])).toHaveLength(1);
  expect(chip(strings["library.tagFilters.quickOr"])).toHaveLength(0);

  await harness!.run(() => {
    (chip(strings["library.tagFilters.quickAnd"])[0]!.props.onClick as () => void)();
  });
  expect(useLibraryStore.getState().tagMatchMode).toBe("or");
  expect(useLibraryStore.getState().selectedTags).toEqual(["Fantasy", "Romance"]);
  expect(chip(strings["library.tagFilters.quickOr"])).toHaveLength(1);

  await harness!.run(() => {
    (chip(strings["library.tagFilters.quickOr"])[0]!.props.onClick as () => void)();
  });
  expect(useLibraryStore.getState().tagMatchMode).toBe("and");
});

it("offers selection directly beside the filters and reports its active and unavailable states", async () => {
  locale.strings = en;
  harness = mountBackNavigationHarness();
  await harness.render(<ChipsProbe sourceActive={false} />);
  const selection = () => collectElements(tree).find((element) => element.props.onClick === onToggleSelection)!;
  expect(selection().props.label).toBe(en["library.selection.start"]);
  expect(selection().props["aria-pressed"]).toBe(false);
  expect(selection().props.disabled).toBe(false);
  await harness.run(() => (selection().props.onClick as () => void)());
  expect(onToggleSelection).toHaveBeenCalledTimes(1);

  await harness.render(<ChipsProbe selectionActive sourceActive={false} />);
  expect(selection().props.label).toBe(en["selection.exit"]);
  expect(selection().props["aria-pressed"]).toBe(true);
  await harness.render(<ChipsProbe selectionDisabled sourceActive={false} />);
  expect(selection().props.disabled).toBe(true);
});
