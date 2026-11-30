import { MantineProvider } from "@mantine/core";
import { load } from "cheerio";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AutomaticVpnProfile } from "../../lib/plugin-vpn/automatic";
import type { VpnDownloadProfileIssue } from "../../lib/tasks/vpn-download-types";

interface MutationOptions {
  mutationFn: (...args: unknown[]) => Promise<unknown>;
  onError?: (error: unknown) => void;
  onMutate?: () => void;
  onSettled?: () => Promise<unknown>;
  onSuccess?: (result: unknown) => void;
}

const mocks = vi.hoisted(() => ({
  servers: [] as AutomaticVpnProfile[],
  issues: [] as VpnDownloadProfileIssue[],
  issuesError: null as Error | null,
  issuesPending: false,
  mutations: [] as MutationOptions[],
  mutationErrors: [null, null, null] as (Error | null)[],
  approve: vi.fn(),
  reallow: vi.fn(),
  invalidate: vi.fn(),
  profilesChanged: vi.fn(),
  toast: vi.fn(),
}));

vi.mock("@tanstack/react-query", () => ({
  useMutation: (options: MutationOptions) => {
    const index = mocks.mutations.push(options) - 1;
    const error = mocks.mutationErrors[index] ?? null;
    return {
      error,
      isError: error !== null,
      isPending: false,
      mutate: vi.fn(),
      reset: vi.fn(),
      variables: undefined,
    };
  },
  useQuery: ({ queryKey }: { queryKey: readonly unknown[] }) => {
    if (queryKey[0] === "vpn-download-profile-issues") {
      return {
        data: mocks.issuesError || mocks.issuesPending ? undefined : mocks.issues,
        error: mocks.issuesError,
        isError: mocks.issuesError !== null,
        isPending: mocks.issuesPending,
        refetch: vi.fn(),
      };
    }
    return { data: mocks.servers, isError: false, isPending: false, refetch: vi.fn() };
  },
  useQueryClient: () => ({ invalidateQueries: mocks.invalidate }),
}));
vi.mock("../../db/queries/vpn-download-profile-issues", () => ({
  VPN_DOWNLOAD_PROFILE_ISSUES_QUERY_KEY: ["vpn-download-profile-issues"],
  listVpnDownloadProfileIssues: vi.fn(),
}));
vi.mock("../../lib/plugin-vpn/automatic", () => ({
  AUTOMATIC_PLUGIN_VPN_PROFILES_QUERY_KEY: ["plugin-vpn", "automatic-profiles"],
  approveWorkingAutomaticPluginVpnProfiles: mocks.approve,
  listAutomaticPluginVpnProfiles: vi.fn(),
}));
vi.mock("../../lib/plugin-vpn/profiles", () => ({
  SAVED_PLUGIN_VPN_PROFILES_QUERY_KEY: ["plugin-vpn", "saved-profiles"],
}));
vi.mock("../../lib/tasks/vpn-download-runtime", () => ({
  notifyVpnDownloadProfilesChanged: mocks.profilesChanged,
  reallowVpnDownloadBatchProfile: mocks.reallow,
}));
vi.mock("./settings-toast", () => ({ showSettingsToast: mocks.toast }));

import { isWorkingTestedServer, TestedVpnServers } from "./TestedVpnServers";

function server(ip: string, failures = 0): AutomaticVpnProfile {
  return { failures, hash: ip.padEnd(64, "0"), id: ip, ip, protocol: "tcp", score: 1, testedAt: 1 };
}

function issue(
  ip: string,
  overrides: Partial<VpnDownloadProfileIssue> = {},
): VpnDownloadProfileIssue {
  return {
    batchId: "batch-1",
    cause: "captcha",
    excluded: true,
    generation: 3,
    ip,
    planId: "plan-1",
    profileHash: ip.padEnd(64, "0"),
    profileId: ip,
    rangeId: "range-1",
    recordedAt: 1000,
    revision: 2,
    ...overrides,
  };
}

function render(disabled = false) {
  mocks.mutations = [];
  return load(
    renderToStaticMarkup(
      <MantineProvider>
        <TestedVpnServers disabled={disabled} />
      </MantineProvider>,
    ),
  );
}

describe("TestedVpnServers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.servers = [server("192.0.2.1"), server("192.0.2.2", 2)];
    mocks.issues = [];
    mocks.issuesError = null;
    mocks.issuesPending = false;
    mocks.mutations = [];
    mocks.mutationErrors = [null, null, null];
  });

  it("lists tested servers with their result apart from any O/X verdict", () => {
    const $ = render();

    expect($("body").text()).toContain("2 tested · 1 working");
    expect($(".norea-tested-vpn-server")).toHaveLength(2);
    expect($(".norea-tested-vpn-server").first().text()).toContain("Working");
    expect($(".norea-tested-vpn-server").last().text()).toContain("2 recent connection failures");
    expect($("body").text()).not.toMatch(/\bO\b|\bX\b/);
    expect(isWorkingTestedServer(server("x", 1))).toBe(false);
  });

  it("offers Add all working to Preferred as one action counting only working servers", () => {
    const button = render()("button[aria-label^='Add all working to Preferred']");

    expect(button).toHaveLength(1);
    expect(button.attr("aria-label")).toBe("Add all working to Preferred (1)");
    expect(button.attr("disabled")).toBeUndefined();
  });

  it("disables Add all working to Preferred when nothing works or settings are busy", () => {
    expect(render(true)("button[aria-label^='Add all working to Preferred']").attr("disabled")).toBeDefined();
    mocks.servers = [server("192.0.2.2", 1)];
    expect(render()("button[aria-label^='Add all working to Preferred']").attr("disabled")).toBeDefined();
    mocks.servers = [];
    expect(render()("body").text()).toContain("No tested servers yet");
  });

  it("approves, tells the VPN downloads about the new preferred files and refreshes every pool view", async () => {
    render();
    const approveMutation = mocks.mutations[0]!;
    const approved = [{ id: "a", ip: "192.0.2.1" }];
    mocks.approve.mockResolvedValue(approved);

    await expect(approveMutation.mutationFn()).resolves.toBe(approved);
    approveMutation.onSuccess?.(approved);
    await approveMutation.onSettled?.();

    expect(mocks.profilesChanged).toHaveBeenCalledOnce();
    expect(mocks.toast).toHaveBeenCalledWith("ok", "Added 1 servers to Preferred");
    expect(mocks.invalidate.mock.calls.map(([{ queryKey }]) => queryKey[1] ?? queryKey[0])).toEqual([
      "automatic-profiles",
      "saved-profiles",
      "vpn-gate-server-verdicts",
    ]);
  });

  it("shows active batch exclusions on tested servers and hides historical or unrelated issues", () => {
    mocks.issues = [
      issue("192.0.2.1", { batchId: "batch-active", cause: "cloudflare", excluded: true, generation: 5, rangeId: "range-a" }),
      issue("192.0.2.1", { batchId: "batch-cleared", cause: "captcha", excluded: false }),
      issue("192.0.2.99", { batchId: "batch-other", cause: "connection-failed", excluded: true }),
    ];

    const $ = render();
    const first = $(".norea-tested-vpn-server").first();
    expect(first.text()).toContain("Cloudflare verification required");
    expect(first.text()).toContain("Excluded from this download");
    expect(first.text()).toContain("Download batch-active · Part range-a · Attempt 5");
    expect(first.text()).not.toContain("batch-cleared");
    expect($("body").text()).not.toContain("192.0.2.99");
    expect(first.find("button[aria-label='Clear exclusion']")).toHaveLength(1);
    expect($("button[aria-label='Clear exclusions for all tested servers (1)']")).toHaveLength(1);
  });

  it("clears one tested server exclusion, notifies downloads, and invalidates profile and issue queries", async () => {
    const active = issue("192.0.2.1", { batchId: "batch-active", revision: 7 });
    mocks.issues = [active];
    render();
    const reallowMutation = mocks.mutations[1]!;

    await reallowMutation.mutationFn(active);
    await reallowMutation.onSettled?.();

    expect(mocks.reallow).toHaveBeenCalledExactlyOnceWith("batch-active", "192.0.2.1", 7);
    expect(mocks.profilesChanged).toHaveBeenCalledOnce();
    expect(mocks.invalidate.mock.calls.map(([{ queryKey }]) => queryKey[1] ?? queryKey[0])).toEqual([
      "vpn-download-profile-issues",
      "automatic-profiles",
    ]);
  });

  it("clears all tested server exclusions in bulk and reports partial failures cleanly", async () => {
    const first = issue("192.0.2.1", { batchId: "batch-1", revision: 2 });
    const second = issue("192.0.2.2", { batchId: "batch-1", revision: 4, cause: "connection-failed" });
    mocks.issues = [first, second];
    const $ = render();
    expect($("button[aria-label='Clear exclusions for all tested servers (2)']")).toHaveLength(1);

    const reallowAllMutation = mocks.mutations[2]!;
    mocks.reallow.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("Stale issue revision"));

    await expect(reallowAllMutation.mutationFn([first, second])).rejects.toThrow(
      "Could not clear 1 download exclusions: Stale issue revision",
    );
    await reallowAllMutation.onSettled?.();

    expect(mocks.reallow).toHaveBeenCalledWith("batch-1", "192.0.2.1", 2);
    expect(mocks.reallow).toHaveBeenCalledWith("batch-1", "192.0.2.2", 4);
    expect(mocks.profilesChanged).toHaveBeenCalledOnce();
    expect(mocks.invalidate.mock.calls.map(([{ queryKey }]) => queryKey[1] ?? queryKey[0])).toEqual([
      "vpn-download-profile-issues",
      "automatic-profiles",
    ]);
  });

  it("shows an inline retry alert when exclusions fail to load and disables Clear exclusion while locked", () => {
    mocks.issuesError = new Error("Issues database busy");
    const $error = render();
    expect($error("[role='alert']").text()).toContain("Issues database busy");
    expect($error(".norea-tested-vpn-server")).toHaveLength(2);

    mocks.issuesError = null;
    mocks.issues = [issue("192.0.2.1")];
    const $disabled = render(true);
    expect($disabled("button[aria-label='Clear exclusion']").attr("disabled")).toBeDefined();
    expect($disabled("button[aria-label='Clear exclusions for all tested servers (1)']").attr("disabled")).toBeDefined();
  });

  it("derives inline action errors directly from mutation status", () => {
    mocks.mutationErrors = [new Error("Approval failed"), null, null];
    expect(render()("[role='alert']").text()).toContain("Approval failed");

    mocks.mutationErrors = [null, new Error("Single reallow failed"), null];
    expect(render()("[role='alert']").text()).toContain("Single reallow failed");

    mocks.mutationErrors = [null, null, new Error("Bulk reallow failed")];
    expect(render()("[role='alert']").text()).toContain("Bulk reallow failed");
  });
});
