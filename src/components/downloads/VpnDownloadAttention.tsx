import { useRef, useState } from "react";
import { Group, Text } from "@mantine/core";
import { IconButton } from "../IconButton";
import { PlayIcon, RetryIcon, SearchIcon, SkipIcon, VerifyIcon, WarningIcon } from "../ui/icons";
import { useNavigate } from "@tanstack/react-router";
import { useTranslation } from "../../i18n";
import { describeError } from "../../lib/errors";
import type { VpnDownloadRuntimeSnapshot } from "../../lib/tasks/vpn-download-drafts";
import { vpnDownloadAttention, vpnDownloadSkippableFailedRanges } from "../../lib/tasks/vpn-download-notifications";
import {
  openVpnDownloadVerification,
  resumeVpnDownloadRanges,
  resumeVpnDownloadRun,
  skipFailedVpnDownloadRanges,
} from "../../lib/tasks/vpn-download-runtime";

/** One Needs attention line for the VPN problem the app cannot solve by itself. */
export function VpnDownloadAttention({ snapshot }: { snapshot: VpnDownloadRuntimeSnapshot }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [pendingAction, setPendingAction] = useState<"primary" | "skip" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busy = useRef(false);
  const item = snapshot.loading ? null : vpnDownloadAttention(snapshot.plans, snapshot.run?.status);
  if (!item) return null;

  async function act(kind: "primary" | "skip", action: () => Promise<unknown>): Promise<void> {
    if (busy.current) return;
    busy.current = true; setPendingAction(kind); setError(null);
    try { await action(); }
    catch (error) { setError(describeError(error)); }
    finally { busy.current = false; setPendingAction(null); }
  }

  const skippableRanges = item.kind === "failed"
    ? vpnDownloadSkippableFailedRanges(snapshot.plans, snapshot.run?.status)
    : [];

  const [message, label, action] =
    item.kind === "interrupted" ? [t("vpnDownload.attention.interrupted"), t("vpnDownload.resume"), () => resumeVpnDownloadRun()] as const
    : item.kind === "verification" ? [t("vpnDownload.attention.verification", { title: item.title }), t("vpnDownload.attention.verify"),
      () => openVpnDownloadVerification(item.planId, item.rangeId)] as const
    : item.kind === "exhausted" ? [t("vpnDownload.attention.exhausted", { count: item.ranges }), t("vpnDownload.attention.findServers"),
      () => navigate({ to: "/settings", search: { section: "network" } })] as const
    : [t("vpnDownload.attention.failed", { count: item.ranges.length }), t("common.retry"),
      () => resumeVpnDownloadRanges(item.ranges)] as const;

  return (
    <section
      className="norea-source-access-banner"
      data-tone={item.kind === "failed" ? "danger" : "warn"}
      data-vpn-attention={item.kind}
      role="alert"
    >
      <span aria-hidden="true" className="norea-source-access-icon">
        <WarningIcon size="1.25rem" />
      </span>
      <div className="norea-source-access-copy">
        <Text component="h3" fw="var(--norea-weight-bold)" size="sm">{message}</Text>
        {error ? <Text c="danger" component="p" size="sm">{error}</Text> : null}
      </div>
      <Group gap="xs" justify="flex-end">
        <IconButton
          disabled={pendingAction !== null}
          label={label}
          loading={pendingAction === "primary"}
          onClick={() => act("primary", action)}
          size="lg"
        >
          {item.kind === "interrupted" ? <PlayIcon /> : item.kind === "verification" ? <VerifyIcon />
            : item.kind === "exhausted" ? <SearchIcon /> : <RetryIcon />}
        </IconButton>
        {skippableRanges.length > 0 ? (
          <IconButton
            disabled={pendingAction !== null}
            label={t("vpnDownload.attention.skipFailedChapters", { count: skippableRanges.length })}
            loading={pendingAction === "skip"}
            onClick={() => act("skip", () => skipFailedVpnDownloadRanges(skippableRanges))}
            size="lg"
          >
            <SkipIcon />
          </IconButton>
        ) : null}
      </Group>
    </section>
  );
}
