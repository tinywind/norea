import type { PluginVpnServerProtocol } from "../plugin-vpn";
import type { SavedVpnProfile } from "../plugin-vpn/profiles";
import type { SourceAccessChallenge } from "../plugins/types";
import type { VpnDownloadRangePlan } from "./vpn-download-ranges";
import type { vpnDownloadProfileIssueTable } from "../../db/schema";

export type VpnDownloadMode = "off" | "single" | "parallel";
export type VpnDownloadChallengePolicy = "pause" | "nextProfile";

export const MAX_VPN_DOWNLOAD_WORKERS = 10;
export type VpnDownloadWorkerSlot = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;

export function isVpnDownloadWorkerSlot(value: unknown): value is VpnDownloadWorkerSlot {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value < MAX_VPN_DOWNLOAD_WORKERS;
}

export interface VpnDownloadPolicies {
  captcha: VpnDownloadChallengePolicy;
  cloudflare: VpnDownloadChallengePolicy;
}

export interface VpnDownloadLaunchOptions {
  workerCount: number;
  captchaPolicy: VpnDownloadChallengePolicy;
  cloudflarePolicy: VpnDownloadChallengePolicy;
}

export interface VpnDownloadRunSnapshot extends VpnDownloadLaunchOptions {
  id: string;
  status: "starting" | "running" | "paused" | "completed" | "cancelling" | "cancelled" | "interrupted";
  activeWorkers: number;
  connectingWorkers: number;
  closingWorkers: number;
}

/** A server a VPN download worker can lease: an approved (O) saved profile, or a tested server from the automatic pool. */
export type VpnDownloadProfile = Pick<SavedVpnProfile, "id" | "ip" | "hash" | "protocol"> & {
  automatic?: boolean;
  /** The VPN Gate score recorded when an automatic server passed its test. */
  score?: number;
};

/** An untested VPN Gate server from the cached server list. */
export interface VpnDownloadProfileCandidate {
  candidateId: string;
  ip: string;
  score: number;
  protocol?: PluginVpnServerProtocol;
}

export interface VpnDownloadRangeTarget {
  planId: string;
  rangeId: string;
}

export interface VpnDownloadWorkerRef {
  rangeId: string;
  slot: VpnDownloadWorkerSlot;
  generation: number;
}

export const VPN_DOWNLOAD_RANGE_PHASES = [
  "paused",
  "connecting",
  "running",
  "completed",
  "cancelled",
] as const;

export type VpnDownloadRangePhase = (typeof VPN_DOWNLOAD_RANGE_PHASES)[number];

export const VPN_DOWNLOAD_PAUSE_REASONS = [
  "profiles-exhausted",
  "profile-unavailable",
  "profile-in-use",
  "interrupted",
  "offline",
  "challenge-captcha",
  "challenge-cloudflare",
  "challenge-forbidden",
  "site-forbidden",
  "manual-verification",
  "verification-unavailable",
  "authentication-required",
  "download-failed",
  "chapter-failed",
  "source-site-moved",
  "content-rejected",
  "runtime-error",
  "user-paused",
  "automatic-off",
  "cancelled",
  "work-paused",
] as const;

export type VpnDownloadPauseReason = (typeof VPN_DOWNLOAD_PAUSE_REASONS)[number];

export interface VpnDownloadRangeState extends VpnDownloadRangePlan {
  id: string;
  /** The profile this range leased last; a scheduling hint only, never a reservation. */
  profileId: string | null;
  profileHash: string | null;
  checkpoint: number;
  phase: VpnDownloadRangePhase;
  userPaused: boolean;
  pauseReason: VpnDownloadPauseReason | null;
  attemptedProfileIds: string[];
  consumedReallowRevisions?: Record<string, number>;
  attemptProfileId: string | null;
  generation: number;
  challenge: SourceAccessChallenge | null;
}

export interface VpnDownloadPlan {
  id: string;
  batchId: string;
  pluginId: string;
  novelId: number;
  title: string;
  mode: "single" | "parallel";
  policies: VpnDownloadPolicies;
  createdAt: number;
  revision: number;
  ranges: VpnDownloadRangeState[];
}

export type VpnDownloadProfileIssue = typeof vpnDownloadProfileIssueTable.$inferSelect;
export type VpnDownloadProfileIssueCause = VpnDownloadProfileIssue["cause"];
export type VpnDownloadProfileIssueInput = Omit<VpnDownloadProfileIssue, "recordedAt" | "excluded" | "revision">;
