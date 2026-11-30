import { readFileSync } from "node:fs";
import type { ReactElement, ReactNode } from "react";
import { expect, it, vi } from "vitest";

vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useState: <T,>(initial: T) => [initial, vi.fn()],
}));
vi.mock("../../i18n", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("./ReaderQuickSettings", () => ({ ReaderQuickSettings: () => null }));

import { ReaderBottomBar, ReaderMediaRepairNotice, ReaderTopBar } from "./ReaderChrome";

interface ElementProps {
  children?: ReactNode;
  className?: string;
  label?: string;
  disabled?: boolean;
  onClick?: () => void;
  "aria-pressed"?: boolean;
  "aria-expanded"?: boolean;
  "aria-label"?: string;
  "data-active"?: boolean;
}

function elements(node: ReactNode): ReactElement<ElementProps>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== "object" || !("props" in node)) return [];
  const element = node as ReactElement<ElementProps>;
  return [element, ...elements(element.props.children)];
}

const focusHandlers = { onFocus: vi.fn(), onBlur: vi.fn() };

interface TopBarOverrides {
  bookmarked?: boolean;
  bookmarkDisabled?: boolean;
  bookmarkLoading?: boolean;
  chapterName?: string;
  incognitoMode?: boolean;
  novelName?: string;
  repairMediaAttention?: boolean;
  repairMediaDisabled?: boolean;
  repairMediaLoading?: boolean;
  settingsOpen?: boolean;
  showMediaRepair?: boolean;
}

function topBar(overrides: TopBarOverrides = {}) {
  return elements(ReaderTopBar({
    reader: {
      chapterName: "chapterName" in overrides ? overrides.chapterName : "Chapter three",
      incognitoMode: overrides.incognitoMode ?? false,
      novelName: "novelName" in overrides ? overrides.novelName : "The Work",
    },
    navigation: {
      focusHandlers,
      settingsOpen: overrides.settingsOpen ?? false,
      onBack: vi.fn(),
      onOpenSettings: vi.fn(),
    },
    bookmark: {
      active: overrides.bookmarked ?? false,
      disabled: overrides.bookmarkDisabled ?? false,
      loading: overrides.bookmarkLoading ?? false,
      onToggle: vi.fn(),
    },
    mediaRepair: {
      attention: overrides.repairMediaAttention ?? false,
      disabled: overrides.repairMediaDisabled ?? false,
      loading: overrides.repairMediaLoading ?? false,
      visible: overrides.showMediaRepair ?? false,
      onRepair: vi.fn(),
    },
  }));
}

function withClass(tree: ReactElement<ElementProps>[], className: string) {
  return tree.find((element) => element.props.className === className)?.props.children;
}

function withLabel(tree: ReactElement<ElementProps>[], label: string) {
  return tree.filter((element) => (element.props.label ?? element.props["aria-label"]) === label);
}

it("shows the novel name over the chapter name", () => {
  const tree = topBar();
  expect(withClass(tree, "norea-reader-title")).toBe("The Work");
  expect(withClass(tree, "norea-reader-subtitle")).toBe("Chapter three");
});

it("falls back to the chapter name alone without a novel name", () => {
  const tree = topBar({ novelName: undefined });
  expect(withClass(tree, "norea-reader-title")).toBe("Chapter three");
  expect(withClass(tree, "norea-reader-subtitle")).toBeUndefined();
});

it("shows the paused-history indicator only while timestamps are paused", () => {
  expect(withLabel(topBar(), "reader.historyPaused")).toHaveLength(0);
  const indicator = withLabel(topBar({ incognitoMode: true }), "reader.historyPaused")[0]!;
  expect(indicator.props.onClick).toBeUndefined();
});

it("shows the repair button only while chapter media needs repair", () => {
  expect(withLabel(topBar(), "reader.repairMedia")).toHaveLength(0);
  expect(withLabel(topBar({ showMediaRepair: true }), "reader.repairMedia")).toHaveLength(1);
});

it("wires the missing media notice repair and dismiss actions", () => {
  const onRepairMedia = vi.fn();
  const onDismiss = vi.fn();
  const tree = elements(ReaderMediaRepairNotice({
    disabled: false,
    loading: false,
    onDismiss,
    onRepairMedia,
  }));
  expect(withClass(tree, "norea-reader-media-notice-text")).toBe("reader.missingMediaNotice");
  const repair = tree.find((element) => element.props.children === "reader.repairMedia")!;
  repair.props.onClick!();
  expect(onRepairMedia).toHaveBeenCalledOnce();
  const dismiss = withLabel(tree, "common.close")[0]!;
  dismiss.props.onClick!();
  expect(onDismiss).toHaveBeenCalledOnce();
});

it("reports the bookmark as a pressed toggle", () => {
  expect(withLabel(topBar(), "reader.bookmarkChapter")[0]!.props["aria-pressed"]).toBe(false);
  expect(withLabel(topBar({ bookmarked: true }), "reader.removeBookmark")[0]!.props["aria-pressed"]).toBe(true);
});

it.each([
  { hasPreviousChapter: false, hasNextChapter: true, chapterListExpanded: true, settingsOpen: false },
  { hasPreviousChapter: true, hasNextChapter: false, chapterListExpanded: false, settingsOpen: true },
])("keeps labeled chapter actions, boundary guards and expanded states: %j", (state) => {
  const onPreviousChapter = vi.fn();
  const onNextChapter = vi.fn();
  const onOpenChapters = vi.fn();
  const seekSlotRef = vi.fn();
  const footer = ReaderBottomBar({
    ...state, focusHandlers, onNextChapter, onOpenChapters, onPreviousChapter, seekSlotRef,
  });
  const tree = elements(footer);
  const previous = withLabel(tree, "reader.previousChapter")[0]!;
  const next = withLabel(tree, "reader.nextChapter")[0]!;
  const chapters = withLabel(tree, "reader.chapters")[0]!;
  expect(withLabel(tree, "reader.openSettings")).toHaveLength(0);

  expect(previous.props.children).toBe("reader.previousShort");
  expect(next.props.children).toBe("reader.nextShort");
  expect(chapters.props.children).toBe("reader.chapters");
  expect(previous.props.disabled).toBe(!state.hasPreviousChapter);
  expect(next.props.disabled).toBe(!state.hasNextChapter);
  expect(chapters.props["aria-expanded"]).toBe(state.chapterListExpanded);
  expect(chapters.props["data-active"]).toBe(state.chapterListExpanded || undefined);
  expect(withLabel(topBar({ settingsOpen: state.settingsOpen }), "reader.openSettings")[0]!.props["aria-expanded"]).toBe(state.settingsOpen);
  expect(previous.props.onClick).toBe(onPreviousChapter);
  expect(next.props.onClick).toBe(onNextChapter);
  expect(chapters.props.onClick).toBe(onOpenChapters);
  expect(footer.props.onFocus).toBe(focusHandlers.onFocus);
  expect(footer.props.onBlur).toBe(focusHandlers.onBlur);
  expect(footer.props.children[1].props.ref).toBe(seekSlotRef);
  expect(footer.props.children.map((child: ReactElement<ElementProps>) =>
    child.props["aria-label"] ?? child.props.className,
  )).toEqual([
    "reader.previousChapter", "norea-reader-seek-slot", "reader.nextChapter", "reader.chapters",
  ]);
});

it("centers the bottom bar position label when no horizontal seekbar shares its slot", () => {
  const css = readFileSync(new URL("../../styles/reader.css", import.meta.url), "utf8");
  expect(css).toMatch(/\.norea-reader-seek-label:only-child \{\s*margin-inline: auto;/);
  expect(css).toContain('grid-template-areas: "previous seek next chapters";');
  expect(css).toMatch(/\.norea-reader-footer-action\.mantine-Button-root \{[^}]*min-height: var\(--norea-control-md\);[^}]*min-width: var\(--norea-control-md\);/);
  expect(css).toMatch(/\.norea-reader-footer-action \.mantine-Button-inner \{\s*flex-direction: column;/);
});
