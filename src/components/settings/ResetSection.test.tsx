import type { ReactElement, ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  clearReadingProgress: vi.fn(),
  clearUpdatesTab: vi.fn(),
  confirm: vi.fn(),
  invalidateQueries: vi.fn(),
  keepScoped: true,
  markUpdatesIndexDirty: vi.fn(),
  resetAppearance: vi.fn(),
  resetReaderSettings: vi.fn(),
  resetReadingProgress: vi.fn(),
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useState: (initial: unknown) => [typeof initial === "boolean" ? mocks.keepScoped : initial, vi.fn()],
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: mocks.invalidateQueries }),
}));
vi.mock("@mantine/notifications", () => ({ notifications: { show: vi.fn(), update: vi.fn() } }));
vi.mock("../../db/queries/maintenance", () => ({
  clearReadingProgress: mocks.clearReadingProgress,
  clearUpdatesTab: mocks.clearUpdatesTab,
}));
vi.mock("../../lib/tasks/main-tasks", () => ({
  enqueueMainTask: <T,>(input: { run: () => Promise<T> }) => ({
    promise: input.run(),
  }),
}));
vi.mock("../../lib/updates/update-index-events", () => ({
  markUpdatesIndexDirty: mocks.markUpdatesIndexDirty,
}));
vi.mock("../../i18n", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("../ui/ConfirmDialog", () => ({ useConfirm: () => mocks.confirm }));
vi.mock("../../store/appearance", () => ({
  useAppearanceStore: (selector: (state: object) => unknown) =>
    selector({ resetAppearance: mocks.resetAppearance }),
}));
vi.mock("../../store/reader", () => ({
  useReaderStore: (selector: (state: object) => unknown) =>
    selector({
      resetReaderSettings: mocks.resetReaderSettings,
      resetReadingProgress: mocks.resetReadingProgress,
    }),
}));

import { ResetSection } from "./ResetSection";

interface Props {
  children?: ReactNode;
  label?: string;
  onClick?: () => void;
}

function elements(node: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== "object" || !("props" in node)) return [];
  const element = node as ReactElement<Props>;
  return [element, ...elements(element.props.children)];
}

function resetButton(rowLabel: string, actionLabel: string) {
  const row = elements(ResetSection({ busyAction: null, isBusy: false, onBusyChange: vi.fn() })).find(
    (element) => element.props.label === rowLabel,
  )!;
  return elements(row.props.children).find((element) => element.props.label === actionLabel)!;
}

function rowButton(rowLabel: string, buttonText: string) {
  const row = elements(ResetSection({ busyAction: null, isBusy: false, onBusyChange: vi.fn() })).find(
    (element) => element.props.label === rowLabel,
  )!;
  return elements(row.props.children).find((element) => element.props.children === buttonText)!;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.keepScoped = true;
  mocks.clearReadingProgress.mockResolvedValue({ rowsAffected: 3 });
  mocks.clearUpdatesTab.mockResolvedValue({ rowsAffected: 0 });
});

describe("data and reset", () => {
  it("resets appearance only after confirmation", async () => {
    mocks.confirm.mockResolvedValueOnce(false);
    resetButton("settings.app.reset.label", "settings.app.reset.action").props.onClick!();
    await vi.waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1));
    expect(mocks.resetAppearance).not.toHaveBeenCalled();

    mocks.confirm.mockResolvedValueOnce(true);
    resetButton("settings.app.reset.label", "settings.app.reset.action").props.onClick!();
    await vi.waitFor(() => expect(mocks.resetAppearance).toHaveBeenCalledTimes(1));
    expect(mocks.confirm).toHaveBeenLastCalledWith(expect.objectContaining({ danger: true, message: "settings.reset.appearance.warning" }));
  });

  it("keeps per-novel and per-source reader settings by default", async () => {
    mocks.confirm.mockResolvedValueOnce(true);
    resetButton("settings.reset.reader.label", "settings.reset.reader.action").props.onClick!();
    await vi.waitFor(() => expect(mocks.resetReaderSettings).toHaveBeenCalledWith({ keepScopedSettings: true }));
    expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ message: "readerSettings.reset.globalMessage" }));
  });

  it("warns that every reader override goes when the keep option is off", async () => {
    mocks.keepScoped = false;
    mocks.confirm.mockResolvedValueOnce(true);
    resetButton("settings.reset.reader.label", "settings.reset.reader.action").props.onClick!();
    await vi.waitFor(() => expect(mocks.resetReaderSettings).toHaveBeenCalledWith({ keepScopedSettings: false }));
    expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ message: "settings.reset.reader.allWarning" }));
  });

  it("invalidates novel, chapter, and download-cache queries after clearing reading progress", async () => {
    mocks.confirm.mockResolvedValueOnce(true);
    rowButton(
      "settings.data.readingProgress.label",
      "settings.data.readingProgress.button",
    ).props.onClick!();

    await vi.waitFor(() =>
      expect(mocks.invalidateQueries).toHaveBeenCalledTimes(3),
    );
    expect(mocks.clearReadingProgress).toHaveBeenCalledOnce();
    expect(mocks.resetReadingProgress).toHaveBeenCalledOnce();
    expect(mocks.markUpdatesIndexDirty).toHaveBeenCalledWith("read-progress");
    expect(mocks.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["novel"],
    });
    expect(mocks.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["chapter"],
    });
    expect(mocks.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["download-cache"],
    });
  });
});
