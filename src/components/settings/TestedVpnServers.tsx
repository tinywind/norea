import { Group, Stack, Text } from "@mantine/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { listVpnDownloadProfileIssues, VPN_DOWNLOAD_PROFILE_ISSUES_QUERY_KEY } from "../../db/queries/vpn-download-profile-issues";
import { formatDateTimeForLocale, useTranslation, type TranslationKey } from "../../i18n";
import { describeError } from "../../lib/errors";
import {
  approveWorkingAutomaticPluginVpnProfiles,
  AUTOMATIC_PLUGIN_VPN_PROFILES_QUERY_KEY,
  listAutomaticPluginVpnProfiles,
  type AutomaticVpnProfile,
} from "../../lib/plugin-vpn/automatic";
import { SAVED_PLUGIN_VPN_PROFILES_QUERY_KEY } from "../../lib/plugin-vpn/profiles";
import { notifyVpnDownloadProfilesChanged, reallowVpnDownloadBatchProfile } from "../../lib/tasks/vpn-download-runtime";
import type { VpnDownloadProfileIssue, VpnDownloadProfileIssueCause } from "../../lib/tasks/vpn-download-types";
import { showSettingsToast } from "./settings-toast";
import { IconButton } from "../IconButton";
import { PreferIcon, RestartIcon, RetryIcon } from "../ui/icons";
import { StatusAlert } from "../ui/StatusAlert";

const VPN_GATE_SERVER_VERDICTS_QUERY_KEY = ["vpn-gate-server-verdicts"] as const;
const CAUSE_KEYS: Record<VpnDownloadProfileIssueCause, TranslationKey> = {
  captcha: "settings.data.pluginVpn.saved.cause.captcha",
  cloudflare: "settings.data.pluginVpn.saved.cause.cloudflare",
  "connection-failed": "settings.data.pluginVpn.saved.cause.connection-failed",
  "authentication-required": "settings.data.pluginVpn.saved.cause.authentication-required",
  "tunnel-lost": "settings.data.pluginVpn.saved.cause.tunnel-lost",
  "page-unresponsive": "settings.data.pluginVpn.saved.cause.page-unresponsive",
  "site-forbidden": "settings.data.pluginVpn.saved.cause.site-forbidden",
};

/** A tested server without a recent worker tunnel failure. */
export function isWorkingTestedServer(server: AutomaticVpnProfile): boolean {
  return server.failures === 0;
}

/**
 * The automatic pool of tested VPN Gate servers, for review and batch exclusion recovery.
 * VPN downloads use it by default; these servers carry no O/X verdict, and
 * "Approve all working" is the one action that turns them into O files.
 */
export function TestedVpnServers({ disabled = false }: { disabled?: boolean }) {
  const { locale, t } = useTranslation();
  const client = useQueryClient();
  const servers = useQuery({
    queryKey: AUTOMATIC_PLUGIN_VPN_PROFILES_QUERY_KEY,
    queryFn: listAutomaticPluginVpnProfiles,
    meta: { errorPresentation: "inline" },
  });
  const issues = useQuery({
    queryKey: VPN_DOWNLOAD_PROFILE_ISSUES_QUERY_KEY,
    queryFn: () => listVpnDownloadProfileIssues(),
    meta: { errorPresentation: "inline" },
  });
  const working = (servers.data ?? []).filter(isWorkingTestedServer);
  const serverIps = new Set((servers.data ?? []).map((server) => server.ip));
  const activeExclusionsByIp = new Map<string, VpnDownloadProfileIssue[]>();
  for (const issue of issues.data ?? []) {
    if (!issue.excluded || !serverIps.has(issue.ip)) continue;
    const list = activeExclusionsByIp.get(issue.ip) ?? [];
    list.push(issue);
    activeExclusionsByIp.set(issue.ip, list);
  }
  for (const list of activeExclusionsByIp.values()) {
    list.sort((left, right) => right.recordedAt - left.recordedAt);
  }
  const excludedIssues = [...activeExclusionsByIp.values()].flat();
  const excludedServerCount = activeExclusionsByIp.size;
  const approve = useMutation({
    meta: { errorPresentation: "inline" },
    mutationFn: async () => {
      const approved = await approveWorkingAutomaticPluginVpnProfiles();
      await notifyVpnDownloadProfilesChanged();
      return approved;
    },
    onSuccess: (approved) => {
      showSettingsToast("ok", t("settings.data.pluginVpn.tested.approved", { count: approved.length }));
    },
    onSettled: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: AUTOMATIC_PLUGIN_VPN_PROFILES_QUERY_KEY }),
        client.invalidateQueries({ queryKey: SAVED_PLUGIN_VPN_PROFILES_QUERY_KEY }),
        client.invalidateQueries({ queryKey: VPN_GATE_SERVER_VERDICTS_QUERY_KEY }),
      ]),
  });
  const reallow = useMutation({
    meta: { errorPresentation: "inline" },
    mutationFn: async (issue: VpnDownloadProfileIssue) => {
      await reallowVpnDownloadBatchProfile(issue.batchId, issue.ip, issue.revision);
      await notifyVpnDownloadProfilesChanged();
    },
    onSettled: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: VPN_DOWNLOAD_PROFILE_ISSUES_QUERY_KEY }),
        client.invalidateQueries({ queryKey: AUTOMATIC_PLUGIN_VPN_PROFILES_QUERY_KEY }),
      ]),
  });
  const reallowAll = useMutation({
    meta: { errorPresentation: "inline" },
    mutationFn: async (targets: readonly VpnDownloadProfileIssue[]) => {
      const results = await Promise.allSettled(
        targets.map((issue) => reallowVpnDownloadBatchProfile(issue.batchId, issue.ip, issue.revision)),
      );
      await notifyVpnDownloadProfilesChanged();
      const failures = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
      if (failures.length) {
        throw new Error(
          t("settings.data.pluginVpn.saved.reallowAllFailed", {
            count: failures.length,
            error: [...new Set(failures.map((result) => describeError(result.reason)))].join("; "),
          }),
        );
      }
    },
    onSettled: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: VPN_DOWNLOAD_PROFILE_ISSUES_QUERY_KEY }),
        client.invalidateQueries({ queryKey: AUTOMATIC_PLUGIN_VPN_PROFILES_QUERY_KEY }),
      ]),
  });

  if (servers.isPending) {
    return <Text role="status" size="sm">{t("settings.data.pluginVpn.saved.loading")}</Text>;
  }
  if (servers.isError) {
    return (
      <StatusAlert
        color="danger"
        role="alert"
        trailing={
          <IconButton label={t("common.retry")} size="lg" onClick={() => void servers.refetch()}>
            <RetryIcon />
          </IconButton>
        }
      >
        {describeError(servers.error)}
      </StatusAlert>
    );
  }

  const actionDisabled = disabled || approve.isPending || reallow.isPending || reallowAll.isPending;
  const reallowLocked = actionDisabled || issues.isPending || issues.isError;
  const actionError = approve.isError
    ? approve.error
    : reallow.isError
      ? reallow.error
      : reallowAll.isError
        ? reallowAll.error
        : null;

  return (
    <Stack gap="sm">
      <Group justify="space-between" wrap="wrap">
        <Text role="status" size="sm">
          {t("settings.data.pluginVpn.tested.count", {
            count: servers.data.length,
            working: working.length,
          })}
        </Text>
        <Group gap="xs" wrap="nowrap">
          {excludedIssues.length > 0 ? (
            <IconButton
              label={t("settings.data.pluginVpn.tested.reallowAll", { count: excludedServerCount })}
              size="lg"
              disabled={reallowLocked}
              loading={reallowAll.isPending}
              onClick={() => {
                approve.reset();
                reallow.reset();
                reallowAll.mutate(excludedIssues);
              }}
            >
              <RestartIcon />
            </IconButton>
          ) : null}
          <IconButton
            label={t("settings.data.pluginVpn.tested.approveAll", { count: working.length })}
            size="lg"
            disabled={actionDisabled || working.length === 0}
            loading={approve.isPending}
            onClick={() => {
              reallow.reset();
              reallowAll.reset();
              approve.mutate();
            }}
          >
            <PreferIcon />
          </IconButton>
        </Group>
      </Group>
      {issues.isError ? (
        <StatusAlert
          color="danger"
          role="alert"
          trailing={
            <IconButton label={t("common.retry")} size="lg" onClick={() => void issues.refetch()}>
              <RetryIcon />
            </IconButton>
          }
        >
          {describeError(issues.error)}
        </StatusAlert>
      ) : null}
      {actionError !== null ? (
        <StatusAlert color="danger" role="alert">{describeError(actionError)}</StatusAlert>
      ) : null}
      {servers.data.length === 0 ? (
        <Text c="dimmed" size="sm">{t("settings.data.pluginVpn.tested.empty")}</Text>
      ) : (
        <ul className="norea-tested-vpn-servers">
          {servers.data.map((server) => {
            const activeExclusions = activeExclusionsByIp.get(server.ip) ?? [];
            return (
              <li className="norea-tested-vpn-server" key={server.id}>
                <Text fw="var(--norea-weight-bold)" size="sm">{server.ip}</Text>
                <Text c="dimmed" size="sm">
                  {t("settings.data.pluginVpn.tested.details", {
                    date: formatDateTimeForLocale(locale, server.testedAt * 1000),
                    protocol: server.protocol.toUpperCase(),
                  })}
                </Text>
                <Text c={isWorkingTestedServer(server) ? "dimmed" : "danger"} size="sm">
                  {isWorkingTestedServer(server)
                    ? t("settings.data.pluginVpn.tested.working")
                    : t("settings.data.pluginVpn.tested.failing", { count: server.failures })}
                </Text>
                {activeExclusions.map((issue) => (
                  <Stack key={issue.batchId} gap={4}>
                    <Group justify="space-between" wrap="wrap">
                      <Text size="sm">{t(CAUSE_KEYS[issue.cause])}</Text>
                      <Text c="warn" size="sm">{t("settings.data.pluginVpn.saved.excluded")}</Text>
                    </Group>
                    <Text c="dimmed" size="sm">{formatDateTimeForLocale(locale, issue.recordedAt)}</Text>
                    <Text c="dimmed" size="xs" style={{ overflowWrap: "anywhere" }}>
                      {t("settings.data.pluginVpn.saved.issueOwner", {
                        batch: issue.batchId,
                        range: issue.rangeId,
                        generation: issue.generation,
                      })}
                    </Text>
                    <IconButton
                      label={t("settings.data.pluginVpn.saved.reallow")}
                      size="lg"
                      disabled={reallowLocked}
                      loading={
                        reallow.isPending &&
                        reallow.variables?.batchId === issue.batchId &&
                        reallow.variables?.ip === issue.ip
                      }
                      onClick={() => {
                        approve.reset();
                        reallowAll.reset();
                        reallow.mutate(issue);
                      }}
                    >
                      <RestartIcon />
                    </IconButton>
                  </Stack>
                ))}
              </li>
            );
          })}
        </ul>
      )}
    </Stack>
  );
}
