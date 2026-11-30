import { beforeEach, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("./observability", () => ({
  startPerformanceObservation: () => () => undefined,
  recordPerformanceObservation: () => undefined,
}));

import { invokeDbMutation } from "../db/ipc";
import { subscribeWorkMetadataChanges } from "./work-metadata";

beforeEach(() => {
  invokeMock.mockReset();
});

it("notifies committed readers only after the Rust publication transaction succeeds", async () => {
  const changes: unknown[] = [];
  const unsubscribe = subscribeWorkMetadataChanges((identity) => {
    changes.push(identity);
  });
  invokeMock.mockImplementationOnce(async () => {
    expect(changes).toEqual([]);
    return {
      value: null,
      effects: {
        workMetadataChanged: true,
        workDirectories: [
          {
            novelId: 1,
            pluginId: "source",
            novelPath: "/work",
            directory: "contents/source/work",
            fingerprint: "a".repeat(64),
          },
        ],
      },
    };
  });
  try {
    await invokeDbMutation("db_novel_update_local_metadata", { novelId: 1 });
    expect(changes).toEqual([{ pluginId: "source", novelPath: "/work" }]);
  } finally {
    unsubscribe();
  }
});

it("does not publish metadata changes from a rolled-back Rust transaction", async () => {
  const changes: unknown[] = [];
  const unsubscribe = subscribeWorkMetadataChanges((identity) => {
    changes.push(identity);
  });
  invokeMock.mockRejectedValueOnce(new Error("Synchronization failed before commit"));
  try {
    await expect(
      invokeDbMutation("db_novel_update_local_metadata", { novelId: 1 }),
    ).rejects.toThrow("Synchronization failed before commit");
    expect(changes).toEqual([]);
  } finally {
    unsubscribe();
  }
});
