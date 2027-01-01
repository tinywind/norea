import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(),
  save: vi.fn(),
}));

vi.mock("./snapshot", () => ({
  exportBackupSnapshotToFile: vi.fn(),
  importBackupSnapshotFromFile: vi.fn(),
}));

import { open, save } from "@tauri-apps/plugin-dialog";
import { translate } from "../../i18n";
import { useAppearanceStore } from "../../store/appearance";
import {
  defaultBackupFilename,
  exportBackupToFile,
  importBackupFromFile,
} from "./io";
import {
  exportBackupSnapshotToFile,
  importBackupSnapshotFromFile,
} from "./snapshot";

const openMock = vi.mocked(open);
const saveMock = vi.mocked(save);
const exportBackupSnapshotToFileMock = vi.mocked(exportBackupSnapshotToFile);
const importBackupSnapshotFromFileMock = vi.mocked(importBackupSnapshotFromFile);

beforeEach(() => {
  vi.clearAllMocks();
  exportBackupSnapshotToFileMock.mockResolvedValue(undefined);
  importBackupSnapshotFromFileMock.mockResolvedValue(undefined);
});

describe("defaultBackupFilename", () => {
  it("uses the local yyyyMMddHHmmss timestamp as a filename suffix", () => {
    const fixed = new Date(2026, 4, 5, 3, 14, 15);
    expect(defaultBackupFilename(fixed)).toBe(
      "norea-backup-20260505031415.zip",
    );
  });
});

describe("backup import/export flow", () => {
  it.each([
    "C:\\backup.zip",
    "content://com.android.externalstorage.documents/document/backup.zip",
  ])("streams a backup snapshot directly through Rust to %s", async (destination) => {
    saveMock.mockResolvedValue(destination);

    const path = await exportBackupToFile();

    expect(path).toBe(destination);
    expect(saveMock).toHaveBeenCalledWith({
      defaultPath: expect.stringMatching(
        /^norea-backup-\d{14}\.zip$/,
      ),
      filters: [{ name: "Norea Backup", extensions: ["zip"] }],
    });
    expect(exportBackupSnapshotToFileMock).toHaveBeenCalledExactlyOnceWith(destination);
  });

  it("localizes the backup file picker filter using the active locale", async () => {
    const previousLocale = useAppearanceStore.getState().appLocale;
    useAppearanceStore.setState({ appLocale: "ko" });
    saveMock.mockResolvedValue(null);
    openMock.mockResolvedValue(null);
    try {
      await exportBackupToFile();
      await importBackupFromFile();
      const expectedName = translate("ko", "settings.backup.fileFilter");
      expect(saveMock).toHaveBeenCalledWith(
        expect.objectContaining({
          filters: [{ name: expectedName, extensions: ["zip"] }],
        }),
      );
      expect(openMock).toHaveBeenCalledWith({
        multiple: false,
        filters: [{ name: expectedName, extensions: ["zip"] }],
      });
    } finally {
      useAppearanceStore.setState({ appLocale: previousLocale });
    }
  });

  it("skips export work when the save dialog is cancelled", async () => {
    saveMock.mockResolvedValue(null);

    const path = await exportBackupToFile();

    expect(path).toBeNull();
    expect(exportBackupSnapshotToFileMock).not.toHaveBeenCalled();
  });

  it.each([
    "C:\\backup.zip",
    "content://com.android.externalstorage.documents/document/backup.zip",
  ])("imports the selected backup directly through Rust from %s", async (source) => {
    openMock.mockResolvedValue(source);

    const path = await importBackupFromFile();

    expect(path).toBe(source);
    expect(openMock).toHaveBeenCalledWith({
      multiple: false,
      filters: [{ name: "Norea Backup", extensions: ["zip"] }],
    });
    expect(importBackupSnapshotFromFileMock).toHaveBeenCalledExactlyOnceWith(source);
  });

  it("propagates native import failures", async () => {
    const uri = "content://com.android.externalstorage.documents/document/backup.zip";
    const failure = new Error("bad backup");
    openMock.mockResolvedValue(uri);
    importBackupSnapshotFromFileMock.mockRejectedValue(failure);

    await expect(importBackupFromFile()).rejects.toThrow(failure);
  });

  it("skips import work when the open dialog is cancelled", async () => {
    openMock.mockResolvedValue(null);

    const path = await importBackupFromFile();

    expect(path).toBeNull();
    expect(importBackupSnapshotFromFileMock).not.toHaveBeenCalled();
  });

  it("skips import work when an unexpected array result narrows out", async () => {
    openMock.mockResolvedValue([
      "C:\\unexpected1.zip",
      "C:\\unexpected2.zip",
    ] as never);

    const path = await importBackupFromFile();

    expect(path).toBeNull();
    expect(importBackupSnapshotFromFileMock).not.toHaveBeenCalled();
  });
});
