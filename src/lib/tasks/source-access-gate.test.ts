import { expect, it } from "vitest";
import {
  SourceAccessGate,
  hasUnverifiedSourceAccessBlock,
} from "./source-access-gate";

it("restores a forbidden block only for its exact plugin and VPN range", () => {
  const gate = new SourceAccessGate();
  gate.recordChallenge(
    "plugin:source-a:site:source.test:range:range-a",
    { kind: "forbidden", url: "https://source.test/chapter" },
    { sourceId: "source-a", rangeId: "range-a", workerGeneration: 3, taskId: "chapter", taskKey: "chapter:1" },
    "HTTP 403",
  );
  const restored = new SourceAccessGate();
  restored.hydrate(JSON.parse(JSON.stringify(gate.snapshot())));
  expect(restored.isBlocked("source-a", "range-a")).toBe(true);
  expect(restored.isBlocked("source-a", "range-b")).toBe(false);
  expect(restored.isBlocked("source-a")).toBe(false);
  expect(restored.isBlocked("source-b", "range-a")).toBe(false);
  expect(restored.snapshot()[0]).toMatchObject({
    challenge: { kind: "forbidden", url: "https://source.test/chapter" },
    rangeId: "range-a", workerGeneration: 3, verificationRequested: false,
  });
});

it("scopes isBlocked by scopeKey when provided and clears stale origin blocks", () => {
  const gate = new SourceAccessGate();
  gate.recordChallenge(
    "plugin:source-a:site:old-host.example",
    { kind: "cloudflare", url: "https://old-host.example/chapter/1" },
    { sourceId: "source-a", taskId: "task-1", taskKey: "chapter.download:source-a:1" },
    "Challenge required",
  );
  gate.recordChallenge(
    "plugin:source-a:site:old-host.example:range:range-1",
    { kind: "captcha", url: "https://old-host.example/chapter/2" },
    { sourceId: "source-a", rangeId: "range-1", workerGeneration: 1, taskId: "task-2", taskKey: "chapter.download:source-a:2" },
    "Challenge required",
  );
  gate.recordChallenge(
    "plugin:source-b:site:old-host.example",
    { kind: "forbidden", url: "https://old-host.example/chapter/3" },
    { sourceId: "source-b", taskId: "task-3", taskKey: "chapter.download:source-b:3" },
    "HTTP 403",
  );

  expect(gate.isBlocked("source-a")).toBe(true);
  expect(gate.isBlocked("source-a", undefined, "plugin:source-a:site:old-host.example")).toBe(true);
  expect(gate.isBlocked("source-a", undefined, "plugin:source-a:site:new-host.example")).toBe(false);

  expect(gate.clearMismatchedOriginBlocks("source-a", "not-a-url")).toEqual([]);
  expect(gate.clearMismatchedOriginBlocks("source-a", "https://old-host.example")).toEqual([]);

  const cleared = gate.clearMismatchedOriginBlocks("source-a", "https://new-host.example");
  expect(cleared.map((block) => block.scopeKey)).toEqual([
    "plugin:source-a:site:old-host.example",
    "plugin:source-a:site:old-host.example:range:range-1",
  ]);
  expect(gate.isBlocked("source-a")).toBe(false);
  expect(gate.isBlocked("source-a", "range-1")).toBe(false);
  expect(gate.isBlocked("source-b")).toBe(true);
});

it("identifies only unverified ordinary source-access blocks for update checks", () => {
  const ordinary = {
    challenge: { kind: "captcha" as const, url: "https://old-host.example" },
    detectedAt: 1,
    revision: 1,
    scopeKey: "plugin:source-a:site:old-host.example",
    sourceId: "source-a",
    verificationRequested: false,
  };
  const verifying = { ...ordinary, verificationRequested: true };
  const vpnBlock = {
    ...ordinary,
    rangeId: "range-1",
    workerGeneration: 1,
    scopeKey: "plugin:source-a:site:old-host.example:range:range-1",
  };

  expect(hasUnverifiedSourceAccessBlock([ordinary], "source-a")).toBe(true);
  expect(hasUnverifiedSourceAccessBlock([ordinary], "source-a", ordinary.scopeKey)).toBe(true);
  expect(hasUnverifiedSourceAccessBlock([ordinary], "source-a", "plugin:source-a:site:new-host.example")).toBe(false);
  expect(hasUnverifiedSourceAccessBlock([verifying], "source-a")).toBe(false);
  expect(hasUnverifiedSourceAccessBlock([vpnBlock], "source-a")).toBe(false);
});
