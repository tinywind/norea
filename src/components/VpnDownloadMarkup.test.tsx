import { MantineProvider } from "@mantine/core";
import { load } from "cheerio";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import koMessages from "../../strings/languages/ko/app.json";
import type { VpnDownloadRuntimeSnapshot } from "../lib/tasks/vpn-download-drafts";

const mocks = vi.hoisted(() => ({ snapshot: undefined as VpnDownloadRuntimeSnapshot | undefined, locale: "en" as "en" | "ko" }));
vi.mock("../i18n", async original => {
  const actual = await original<typeof import("../i18n")>();
  return { ...actual, useTranslation: () => ({ locale: mocks.locale,
    t: (key: Parameters<typeof actual.translate>[1], values?: Parameters<typeof actual.translate>[2]) => actual.translate(mocks.locale, key, values),
  }) };
});
vi.mock("@tanstack/react-query", () => ({
  useQuery: ({ queryKey }: { queryKey: readonly string[] }) => ({
    data: queryKey[0] === "vpn-download-profile-issues" || queryKey[1] === "automatic-profiles" || queryKey[2] === "manual" ? [] : queryKey[0] === "plugin-vpn" && queryKey.length === 1 ? { profile: null }
      : queryKey[0] === "vpn-gate-server-verdicts"
      ? [1, 2, 3].map(id => ({ ip: `192.0.2.${id}`, verdict: "works", updatedAt: 1 }))
      : { limit: 20, cleanupError: null, profiles: [1, 2].map(id => ({ id: `profile-${id}`, ip: `192.0.2.${id}`, protocol: "udp", hash: "a".repeat(64), approvedAt: 1, approvalSequence: id })) },
    isPending: false, isError: false, error: null, refetch: vi.fn(),
  }),
  useQueryClient: () => ({ invalidateQueries: vi.fn(), setQueryData: vi.fn() }),
}));
vi.mock("../lib/plugin-vpn/profiles", () => ({
  SAVED_PLUGIN_VPN_PROFILES_QUERY_KEY: ["plugin-vpn", "saved-profiles"], listSavedPluginVpnProfiles: vi.fn(), setSavedPluginVpnProfileLimit: vi.fn(),
  MANUAL_PLUGIN_VPN_PROFILES_QUERY_KEY: ["plugin-vpn", "saved-profiles", "manual"], listManualPluginVpnProfiles: vi.fn(),
}));
vi.mock("../db/queries/vpn-gate-server-verdict", () => ({ listVpnGateServerVerdicts: vi.fn(), setVpnGateServerVerdict: vi.fn() }));
vi.mock("../store/vpn-download", () => ({ useVpnDownloadStore: (select: (state: unknown) => unknown) => select({
  mode: "parallel", workerCount: 2, captchaPolicy: "pause", cloudflarePolicy: "pause",
  setMode: vi.fn(), setWorkerCount: vi.fn(), setCaptchaPolicy: vi.fn(), setCloudflarePolicy: vi.fn(),
}) }));
vi.mock("../lib/tasks/vpn-download-runtime", () => ({
  getVpnDownloadRuntimeSnapshot: () => mocks.snapshot,
  subscribeVpnDownloadRuntime: () => () => undefined,
  startVpnDownloadDraft: vi.fn(), cancelVpnDownloadDraft: vi.fn(), cancelVpnDownloadHandoverWork: vi.fn(), resumeVpnDownloadRange: vi.fn(),
  skipFailedVpnDownloadRange: vi.fn(), skipFailedVpnDownloadRanges: vi.fn(),
  startVpnDownloadRun: vi.fn(), pauseVpnDownloadRun: vi.fn(), resumeVpnDownloadRun: vi.fn(), cancelVpnDownloadRun: vi.fn(),
  pauseVpnDownloadWork: vi.fn(), resumeVpnDownloadWork: vi.fn(),
  pauseVpnDownloadRange: vi.fn(), cancelVpnDownloadRange: vi.fn(), openVpnDownloadVerification: vi.fn(),
  reallowVpnDownloadBatchProfile: vi.fn(), notifyVpnDownloadProfilesChanged: vi.fn(),
}));
import { SavedVpnProfilesSettings } from "./settings/SavedVpnProfilesSettings";
import { SettingsSection } from "./SettingsPrimitives";
import { VpnDownloadWorkDetails, VpnDownloadWorkRow, vpnDownloadWorks } from "./downloads/VpnDownloadWorks";

it.each(["en", "ko"] as const)("renders real Mantine controls and resolved %s copy with bounded large-catalog markup", locale => {
  mocks.locale = locale;
  const chapters = Array.from({ length: 20_000 }, (_, index) => ({ id: index + 1, name: `Chapter ${index + 1}`, chapterNumber: String(index + 1) }));
  mocks.snapshot = {
    drafts: [{ id: "draft", batchId: "batch", title: "Catalog fixture", pluginId: "source", novelId: 42, chapters, selectedChapterIds: [1, 10_000, 20_000], error: null }],
    plans: [], loading: false, error: null, capabilities: { supported: true, parallelSupported: true, maxWorkers: 2 }, chapterLabels: {},
  };
  const work = vpnDownloadWorks(mocks.snapshot)[0]!;
  const html = renderToStaticMarkup(<MantineProvider>
    <SettingsSection title="Plugin VPN"><SavedVpnProfilesSettings /></SettingsSection>
    <VpnDownloadWorkRow work={work} snapshot={mocks.snapshot} />
    <VpnDownloadWorkDetails work={work} snapshot={mocks.snapshot} />
  </MantineProvider>);
  const $ = load(html);
  expect($("input").length).toBeLessThan(20);
  expect($("*").length).toBeLessThan(600);
  const row = $("[data-vpn-work]");
  expect(row.text()).toContain("Catalog fixture");
  expect(row.find(".norea-task-route-label").text()).toBe(koMessages["vpnDownload.routeLabel"]);
  expect(row.text()).toContain("0 / 3");
  expect(row.find("input, select").length).toBe(0);
  expect($.text()).toContain(locale === "en" ? "Preparing downloads" : koMessages["vpnDownload.phase.preparing"]);
  expect($.text()).toContain(locale === "en" ? "Saved profiles: 2 / 20" : koMessages["settings.data.pluginVpn.saved.count"].replace("{count}", "2").replace("{limit}", "20"));
  expect($.text()).toContain(locale === "en" ? "Not used: 0" : koMessages["settings.data.pluginVpn.blocked.count"].replace("{count}", "0"));
  expect($.text()).not.toContain("vpnDownload.");
  expect($.text()).not.toContain("settings.data.pluginVpn.saved.");
  expect($.text()).not.toContain("settings.data.pluginVpn.blocked.");
});

it.each(["en", "ko"] as const)("renders localized %s copy for a chapter-failed range with skip control", locale => {
  mocks.locale = locale;
  mocks.snapshot = {
    drafts: [],
    plans: [{
      id: "plan-1",
      batchId: "batch-1",
      pluginId: "source",
      novelId: 42,
      title: "Sample Work",
      mode: "single",
      policies: { captcha: "pause", cloudflare: "pause" },
      createdAt: 1,
      revision: 1,
      ranges: [{
        id: "range-1",
        profileId: null,
        profileHash: null,
        startChapterId: 1,
        endChapterId: 3,
        chapterIds: [1, 2, 3],
        selectedChapterIds: [1, 2, 3],
        checkpoint: 1,
        phase: "paused",
        userPaused: false,
        pauseReason: "chapter-failed",
        attemptedProfileIds: [],
        attemptProfileId: null,
        generation: 1,
        challenge: null,
      }],
    }],
    loading: false,
    error: null,
    capabilities: { supported: true, parallelSupported: false, maxWorkers: 1 },
    chapterLabels: { "plan-1": { 1: "Chapter 1", 2: "Chapter 2", 3: "Chapter 3" } },
    run: { id: "run-1", status: "running", workerCount: 1, captchaPolicy: "pause", cloudflarePolicy: "pause", activeWorkers: 0, connectingWorkers: 0, closingWorkers: 0 },
  };
  const work = vpnDownloadWorks(mocks.snapshot)[0]!;
  const $ = load(renderToStaticMarkup(<MantineProvider><VpnDownloadWorkDetails work={work} snapshot={mocks.snapshot} /></MantineProvider>));
  expect($.text()).toContain(
    locale === "en"
      ? "Failed chapter: Chapter 2"
      : koMessages["vpnDownload.failedChapter"].replace("{chapter}", "Chapter 2"),
  );
  expect($("button").map((_, el) => $(el).attr("aria-label")).get()).toContain(
    locale === "en"
      ? "Skip failed chapter: Sample Work, Chapter 1 / Chapter 3"
      : koMessages["vpnDownload.rangeAction"]
        .replace("{action}", koMessages["vpnDownload.skipChapter"])
        .replace("{title}", "Sample Work")
        .replace("{interval}", "Chapter 1 / Chapter 3"),
  );
  expect($.text()).not.toContain("vpnDownload.");
});
