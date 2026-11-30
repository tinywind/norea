import type { ReactElement, ReactNode } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import type { VpnDownloadRuntimeSnapshot } from "../../lib/tasks/vpn-download-drafts";
import type { VpnDownloadPlan, VpnDownloadRangeState } from "../../lib/tasks/vpn-download-types";

const mocks = vi.hoisted(() => ({
  states: [] as unknown[], refs: [] as { current: unknown }[], index: 0, refIndex: 0,
  navigate: vi.fn(), resumeRun: vi.fn(), resumeRange: vi.fn(), resumeRanges: vi.fn(), skipRanges: vi.fn(), verify: vi.fn(),
}));
vi.mock("react", async original => ({
  ...await original<typeof import("react")>(),
  useState: (initial: unknown) => {
    const index = mocks.index++;
    if (!(index in mocks.states)) mocks.states[index] = typeof initial === "function" ? initial() : initial;
    return [mocks.states[index], (next: unknown) => { mocks.states[index] = typeof next === "function" ? next(mocks.states[index]) : next; }];
  },
  useRef: (initial: unknown) => mocks.refs[mocks.refIndex++] ?? (mocks.refs[mocks.refIndex - 1] = { current: initial }),
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => mocks.navigate }));
vi.mock("../../lib/tasks/vpn-download-runtime", () => ({
  openVpnDownloadVerification: mocks.verify,
  resumeVpnDownloadRange: mocks.resumeRange,
  resumeVpnDownloadRanges: mocks.resumeRanges,
  resumeVpnDownloadRun: mocks.resumeRun,
  skipFailedVpnDownloadRanges: mocks.skipRanges,
}));
vi.mock("../../i18n", () => ({ useTranslation: () => ({ t: (key: string, values?: Record<string, unknown>) => `${key}${values ? JSON.stringify(values) : ""}` }) }));
import { VpnDownloadAttention } from "./VpnDownloadAttention";

interface Props { children?: ReactNode; label?: string; disabled?: boolean; onClick?: () => unknown; "data-vpn-attention"?: string }
function controls(node: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(controls);
  if (!node || typeof node !== "object" || !("props" in node)) return [];
  const element = node as ReactElement<Props>;
  return [element, ...controls(element.props.children)];
}
function range(id: string, patch: Partial<VpnDownloadRangeState>): VpnDownloadRangeState {
  return { id, profileId: id, profileHash: "hash", startChapterId: 1, endChapterId: 2, chapterIds: [1, 2], selectedChapterIds: [1, 2], checkpoint: 0,
    phase: "paused", userPaused: false, pauseReason: null, attemptedProfileIds: [], attemptProfileId: null, generation: 1, challenge: null, ...patch };
}
function snapshotForPlans(plans: VpnDownloadPlan[], status: "running" | "interrupted" = "running"): VpnDownloadRuntimeSnapshot {
  return { drafts: [], plans, loading: false, error: null, capabilities: { supported: true, parallelSupported: true, maxWorkers: 2 }, chapterLabels: {},
    run: { id: "run", status, workerCount: 2, captchaPolicy: "pause", cloudflarePolicy: "pause", activeWorkers: 0, connectingWorkers: 0, closingWorkers: 0 } };
}
function snapshot(ranges: VpnDownloadRangeState[], status: "running" | "interrupted" = "running"): VpnDownloadRuntimeSnapshot {
  const plan: VpnDownloadPlan = { id: "plan", batchId: "batch", pluginId: "source", novelId: 1, title: "Work", mode: "parallel",
    policies: { captcha: "pause", cloudflare: "pause" }, createdAt: 1, revision: 1, ranges };
  return snapshotForPlans([plan], status);
}
function render(value: VpnDownloadRuntimeSnapshot) {
  mocks.index = 0; mocks.refIndex = 0;
  return controls(VpnDownloadAttention({ snapshot: value }));
}
const press = (view: ReactElement<Props>[]) => view.find(element => element.props.onClick)!.props.onClick!();
beforeEach(() => {
  vi.clearAllMocks(); mocks.states = []; mocks.refs = [];
  for (const action of [mocks.resumeRun, mocks.resumeRange, mocks.resumeRanges, mocks.skipRanges, mocks.verify]) action.mockResolvedValue(undefined);
});

it("renders nothing while VPN downloads only wait for the network, a busy server or the restart resume", () => {
  expect(render(snapshot([range("a", { pauseReason: "offline" }), range("b", { pauseReason: "profile-in-use" }), range("c", { pauseReason: "interrupted" })]))).toEqual([]);
});

it("offers one run-level Resume after a restart that did not resume automatically", async () => {
  const view = render(snapshot([range("a", { pauseReason: "interrupted" }), range("b", { pauseReason: "interrupted" })], "interrupted"));
  expect(view.find(element => element.props["data-vpn-attention"])?.props["data-vpn-attention"]).toBe("interrupted");
  expect(view.filter(element => element.props.onClick)).toHaveLength(1);
  await press(view);
  expect(mocks.resumeRun).toHaveBeenCalledOnce();
});

it("opens the exact verification session, sends exhaustion to server settings and retries failed parts in one batch", async () => {
  await press(render(snapshot([range("a", { pauseReason: "challenge-captcha", challenge: { kind: "captcha", url: "https://source.test" } })])));
  expect(mocks.verify).toHaveBeenCalledWith("plan", "a");
  await press(render(snapshot([range("a", { pauseReason: "profiles-exhausted" })])));
  expect(mocks.navigate).toHaveBeenCalledWith({ to: "/settings", search: { section: "network" } });
  await press(render(snapshot([
    range("a", { pauseReason: "download-failed" }),
    range("b", { pauseReason: "runtime-error" }),
    range("c", { phase: "completed" }),
    range("d", { userPaused: true, pauseReason: "chapter-failed" }),
    range("e", { pauseReason: "offline" }),
  ])));
  expect(mocks.resumeRange).not.toHaveBeenCalled();
  expect(mocks.resumeRanges).toHaveBeenCalledExactlyOnceWith([
    { planId: "plan", rangeId: "a" },
    { planId: "plan", rangeId: "b" },
  ]);
});

it("batches retries across many plans and ranges without duplicate concurrent invocations", async () => {
  let release!: () => void;
  mocks.resumeRanges.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
  const plans: VpnDownloadPlan[] = Array.from({ length: 50 }, (_, planIndex) => ({
    id: `plan-${planIndex}`,
    batchId: "batch",
    pluginId: "source",
    novelId: planIndex + 1,
    title: `Work ${planIndex + 1}`,
    mode: "parallel",
    policies: { captcha: "pause", cloudflare: "pause" },
    createdAt: planIndex + 1,
    revision: 1,
    ranges: Array.from({ length: 10 }, (_, rangeIndex) =>
      range(`plan-${planIndex}-r${rangeIndex}`, { pauseReason: "content-rejected" }),
    ),
  }));
  const view = render(snapshotForPlans(plans));
  const first = press(view);
  const duplicate = press(view);
  expect(mocks.resumeRanges).toHaveBeenCalledOnce();
  expect(mocks.resumeRanges.mock.calls[0]![0]).toHaveLength(500);
  expect(mocks.resumeRange).not.toHaveBeenCalled();
  release();
  await Promise.all([first, duplicate]);
});

it("keeps a failed action visible on the line and recovers after batched retry errors", async () => {
  mocks.resumeRun.mockRejectedValueOnce(new Error("VPN downloads are suspended for device restore."));
  const interrupted = snapshot([range("a", { pauseReason: "interrupted" })], "interrupted");
  await press(render(interrupted));
  expect(render(interrupted).some(element => element.props.children === "VPN downloads are suspended for device restore.")).toBe(true);

  mocks.states = []; mocks.refs = [];
  mocks.resumeRanges.mockRejectedValueOnce(new Error("Resume the paused work before resuming its ranges."));
  const failed = snapshot([range("a", { pauseReason: "download-failed" }), range("b", { pauseReason: "chapter-failed" })]);
  await press(render(failed));
  expect(render(failed).some(element => element.props.children === "Resume the paused work before resuming its ranges.")).toBe(true);
  await press(render(failed));
  expect(mocks.resumeRanges).toHaveBeenCalledTimes(2);
  expect(render(failed).some(element => element.props.children === "Resume the paused work before resuming its ranges.")).toBe(false);
});

it("offers bulk Skip failed chapters only for non-user-paused chapter-failed ranges and prevents duplicate invocations", async () => {
  const noSkippable = render(snapshot([range("a", { pauseReason: "download-failed" }), range("b", { userPaused: true, pauseReason: "chapter-failed" })]));
  expect(noSkippable.filter(element => element.props.onClick)).toHaveLength(1);

  let release!: () => void;
  mocks.skipRanges.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
  const mixed = snapshot([
    range("a", { pauseReason: "download-failed" }),
    range("b", { pauseReason: "chapter-failed" }),
    range("c", { pauseReason: "chapter-failed" }),
    range("d", { userPaused: true, pauseReason: "chapter-failed" }),
  ]);
  const view = render(mixed);
  const skipButton = view.find(element => element.props.label?.includes("vpnDownload.attention.skipFailedChapters"))!;
  expect(skipButton).toBeDefined();
  expect(skipButton.props.label).toBe('vpnDownload.attention.skipFailedChapters{"count":2}');

  const first = skipButton.props.onClick!();
  const duplicate = skipButton.props.onClick!();
  expect(mocks.skipRanges).toHaveBeenCalledExactlyOnceWith([
    { planId: "plan", rangeId: "b" },
    { planId: "plan", rangeId: "c" },
  ]);
  release();
  await Promise.all([first, duplicate]);
});
