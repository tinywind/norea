import { useRef, useState } from "react";
import { Checkbox, Group, Indicator, Loader, NumberInput, Radio, Stack, Text } from "@mantine/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { listVpnGateServerVerdicts, setVpnGateServerVerdict, type VpnGateServerVerdictValue } from "../../db/queries/vpn-gate-server-verdict";
import { formatDateTimeForLocale, useTranslation, type TranslationKey } from "../../i18n";
import { listVpnDownloadProfileIssues, VPN_DOWNLOAD_PROFILE_ISSUES_QUERY_KEY } from "../../db/queries/vpn-download-profile-issues";
import { describeError } from "../../lib/errors";
import { listManualPluginVpnProfiles, listSavedPluginVpnProfiles, MANUAL_PLUGIN_VPN_PROFILES_QUERY_KEY, SAVED_PLUGIN_VPN_PROFILES_QUERY_KEY, setSavedPluginVpnProfileLimit, type ManualVpnProfile, type SavedVpnProfile } from "../../lib/plugin-vpn/profiles";
import { getPluginVpnStatus, PLUGIN_VPN_QUERY_KEY } from "../../lib/plugin-vpn";
import { notifyVpnDownloadProfilesChanged, reallowVpnDownloadBatchProfile } from "../../lib/tasks/vpn-download-runtime";
import type { VpnDownloadProfileIssueCause } from "../../lib/tasks/vpn-download-types";
import type { PluginVpnUrlTestOutcome, PluginVpnUrlTestTarget } from "../../lib/plugin-vpn/url-test";
import { usePluginVpnUrlTestStore } from "../../store/plugin-vpn-url-test";
import { ChipButton } from "../ChipButton";
import { SettingsFieldRow, SettingsInlineControls } from "../SettingsPrimitives";
import { IconButton } from "../IconButton";
import { PluginVpnSelectionPanel, PluginVpnUrlTestStatus } from "./PluginVpnSelectionPanel";
import { SegmentedToggle } from "../SegmentedToggle";
import { useConfirm } from "../ui/ConfirmDialog";
import { ConnectIcon, ExcludeIcon, RefreshIcon, RestartIcon, RetryIcon, SaveIcon, SelectIcon, SettingsIcon, SortIcon } from "../ui/icons";
import { ResponsiveSheet } from "../ui/ResponsiveSheet";
import { StatusAlert } from "../ui/StatusAlert";
import { VpnGateServerVerdictControl } from "./VpnGateServerVerdictControl";
import "../../styles/library.css";

const VERDICT_QUERY_KEY = ["vpn-gate-server-verdicts"] as const;
const CAUSE_KEYS: Record<VpnDownloadProfileIssueCause, TranslationKey> = {
  captcha: "settings.data.pluginVpn.saved.cause.captcha",
  cloudflare: "settings.data.pluginVpn.saved.cause.cloudflare",
  "connection-failed": "settings.data.pluginVpn.saved.cause.connection-failed",
  "authentication-required": "settings.data.pluginVpn.saved.cause.authentication-required",
  "tunnel-lost": "settings.data.pluginVpn.saved.cause.tunnel-lost",
  "page-unresponsive": "settings.data.pluginVpn.saved.cause.page-unresponsive",
  "site-forbidden": "settings.data.pluginVpn.saved.cause.site-forbidden",
};
const RECENT_ISSUES_PER_PROFILE = 3;

type SavedProfileSort = "name" | "added";
type StagedVerdict = VpnGateServerVerdictValue | null;

/** The rows the manager lists, read when it opens or refreshes, so applied changes keep their rows until then. */
interface ListedProfiles {
  profiles: readonly SavedVpnProfile[];
  manual: readonly ManualVpnProfile[];
}
const compareHosts = (left: string, right: string) => left.localeCompare(right, undefined, { numeric: true });
const CONNECTION_FAILURE_CAUSES: ReadonlySet<VpnDownloadProfileIssueCause> = new Set(["connection-failed", "authentication-required", "tunnel-lost", "page-unresponsive"]);
const CONNECTION_FAILURE_TESTS: ReadonlySet<PluginVpnUrlTestOutcome["kind"]> = new Set(["connectionFailed", "requestFailed", "timedOut"]);

interface SavedVpnProfilesSettingsProps {
  /** The saved profile whose connection is starting, shown as busy on its row. */
  connectingProfileId?: string | null;
  disabled?: boolean;
  /** Connects the browsing VPN with a saved profile; the row hides its button without it. */
  onConnect?: (profile: { id: string; hash: string }) => void;
}

export function SavedVpnProfilesSettings({ connectingProfileId = null, disabled = false, onConnect }: SavedVpnProfilesSettingsProps = {}) {
  const { locale, t } = useTranslation();
  const client = useQueryClient();
  const confirm = useConfirm();
  const vault = useQuery({ queryKey: SAVED_PLUGIN_VPN_PROFILES_QUERY_KEY, queryFn: listSavedPluginVpnProfiles, meta: { errorPresentation: "inline" } });
  const manual = useQuery({ queryKey: MANUAL_PLUGIN_VPN_PROFILES_QUERY_KEY, queryFn: listManualPluginVpnProfiles, meta: { errorPresentation: "inline" } });
  const verdicts = useQuery({ queryKey: VERDICT_QUERY_KEY, queryFn: listVpnGateServerVerdicts, meta: { errorPresentation: "inline" } });
  const [limitDraft, setLimitDraft] = useState<number | string | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [opened, setOpened] = useState(false);
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedIps, setSelectedIps] = useState<ReadonlySet<string>>(new Set());
  const [failuresOnly, setFailuresOnly] = useState(false);
  const [sortBy, setSortBy] = useState<SavedProfileSort>("name");
  const [sortDescending, setSortDescending] = useState(false);
  const [sortOpened, setSortOpened] = useState(false);
  const [blockedOpened, setBlockedOpened] = useState(false);
  const [listed, setListed] = useState<ListedProfiles | null>(null);
  const [staged, setStaged] = useState<ReadonlyMap<string, StagedVerdict>>(new Map());
  const urlTestResults = usePluginVpnUrlTestStore(state => state.results);
  const issues = useQuery({ queryKey: VPN_DOWNLOAD_PROFILE_ISSUES_QUERY_KEY, queryFn: () => listVpnDownloadProfileIssues(), enabled: opened,
    refetchInterval: opened ? 1000 : false, meta: { errorPresentation: "inline" } });
  const status = useQuery({ queryKey: PLUGIN_VPN_QUERY_KEY, queryFn: getPluginVpnStatus, enabled: opened, refetchInterval: opened ? 1000 : false,
    meta: { errorPresentation: "inline" } });
  const pending = useRef(false);
  const limit = limitDraft ?? vault.data?.limit ?? "";
  const validLimit = typeof limit === "number" && Number.isInteger(limit) && limit >= 1 && limit <= 100;
  const locked = disabled || busy || vault.isPending || verdicts.isPending || vault.isError || verdicts.isError;
  const manualByHost = new Map(manual.data?.map(profile => [profile.host, profile]));
  const savedIps = new Set([...(vault.data?.profiles.map(profile => profile.ip) ?? []), ...manualByHost.keys()]);
  const verdictByIp = new Map(verdicts.data?.map(row => [row.ip, row.verdict]));
  const profileByIp = new Map(vault.data?.profiles.map(profile => [profile.ip, profile]));
  const listedProfileByIp = new Map((listed?.profiles ?? vault.data?.profiles ?? []).map(profile => [profile.ip, profile]));
  const listedManualByHost = new Map((listed?.manual ?? manual.data ?? []).map(profile => [profile.host, profile]));
  const listedIps = new Set([...listedProfileByIp.keys(), ...listedManualByHost.keys()]);
  const verdictFor = (ip: string): StagedVerdict => (staged.has(ip) ? staged.get(ip)! : verdictByIp.get(ip) ?? null);
  const hasConnectionFailure = (ip: string) =>
    (issues.data ?? []).some(issue => issue.ip === ip && CONNECTION_FAILURE_CAUSES.has(issue.cause)) ||
    CONNECTION_FAILURE_TESTS.has(urlTestResults[ip]?.outcome.kind ?? "ok");
  // Only profiles with a saved file are listed; a server marked Not used keeps no file.
  const addedAt = (ip: string) => listedProfileByIp.get(ip)?.approvedAt ?? listedManualByHost.get(ip)?.savedAt ?? 0;
  const savedProfileIps = [...listedIps].sort((left, right) => {
    const order = sortBy === "added" ? addedAt(left) - addedAt(right) || compareHosts(left, right) : compareHosts(left, right);
    return sortDescending ? -order : order;
  });
  const ips = savedProfileIps.filter(ip => !failuresOnly || hasConnectionFailure(ip));
  const blockedServers = (verdicts.data ?? []).filter(row => row.verdict === "fails" && !savedIps.has(row.ip));
  const managementLocked = locked || issues.isPending || issues.isError;
  const excludedApprovedIssues = (issues.data ?? []).filter(issue => issue.excluded && savedIps.has(issue.ip));
  const excludedApprovedCount = new Set(excludedApprovedIssues.map(issue => issue.ip)).size;
  const selected = ips.filter(ip => selectedIps.has(ip));
  const testTargets = selected.flatMap((ip): PluginVpnUrlTestTarget[] => {
    const profile = profileByIp.get(ip);
    if (profile) return [{ host: ip, profile: { kind: "saved", id: profile.id, expectedHash: profile.hash } }];
    const manualProfile = manualByHost.get(ip);
    return manualProfile ? [{ host: ip, profile: { kind: "manual", host: ip, expectedHash: manualProfile.hash } }] : [];
  });

  function exitSelection(): void {
    setSelectionMode(false);
    setSelectedIps(new Set());
  }

  function toggleSelected(ip: string): void {
    setSelectedIps(current => {
      const next = new Set(current);
      if (next.has(ip)) next.delete(ip);
      else next.add(ip);
      return next;
    });
  }

  async function run(action: () => Promise<void>): Promise<void> {
    if (locked || pending.current) return;
    pending.current = true;
    setBusy(true);
    setActionError(null);
    try {
      await action();
      await notifyVpnDownloadProfilesChanged();
    } catch (error) {
      setActionError(describeError(error));
    } finally {
      await Promise.all([
        client.invalidateQueries({ queryKey: SAVED_PLUGIN_VPN_PROFILES_QUERY_KEY }),
        client.invalidateQueries({ queryKey: VERDICT_QUERY_KEY }),
        client.invalidateQueries({ queryKey: VPN_DOWNLOAD_PROFILE_ISSUES_QUERY_KEY }),
      ]);
      pending.current = false;
      setBusy(false);
    }
  }

  /**
   * Removing Preferred or choosing Not used deletes the profile file, so the manager only stages it until
   * Apply; choosing the current verdict again drops the staged change. Adding Preferred saves a file and
   * applies at once.
   */
  async function changeVerdict(ip: string, verdict: VpnGateServerVerdictValue | null): Promise<void> {
    if (managementLocked || verdict === verdictFor(ip)) return;
    const current = verdictByIp.get(ip) ?? null;
    if (verdict !== "works" || current === "works") {
      setStaged(previous => {
        const next = new Map(previous);
        if (verdict === current) next.delete(ip);
        else next.set(ip, verdict);
        return next;
      });
      return;
    }
    const active = status.data?.profile;
    const source = active?.remoteHost === ip ? { kind: "active" as const, expectedHash: active.hash } : undefined;
    if (!source) return;
    setStaged(previous => {
      const next = new Map(previous);
      next.delete(ip);
      return next;
    });
    await run(async () => {
      const result = source && verdict === "works" ? await setVpnGateServerVerdict(ip, verdict, source) : await setVpnGateServerVerdict(ip, verdict);
      if (result.cleanupError) setActionError(t("settings.data.pluginVpn.saved.cleanupError", { error: result.cleanupError }));
    });
  }

  async function applyStaged(): Promise<void> {
    if (managementLocked || staged.size === 0) return;
    const changes = [...staged];
    await run(async () => {
      const failures: string[] = [];
      const cleanupErrors: string[] = [];
      for (const [ip, verdict] of changes) {
        try {
          const result = await setVpnGateServerVerdict(ip, verdict);
          if (result.cleanupError) cleanupErrors.push(result.cleanupError);
        } catch (error) {
          failures.push(`${ip}: ${describeError(error)}`);
        }
      }
      setStaged(new Map());
      if (cleanupErrors.length) setActionError(t("settings.data.pluginVpn.saved.cleanupError", { error: cleanupErrors.join("; ") }));
      if (failures.length) throw new Error(t("settings.data.pluginVpn.saved.applyFailed", { count: failures.length, error: failures.join("; ") }));
    });
  }

  /** True when there is nothing staged, or the user chose to drop the staged changes. */
  async function discardStaged(): Promise<boolean> {
    if (staged.size === 0) return true;
    const discard = await confirm({
      title: t("settings.data.pluginVpn.saved.discardChanges.title"),
      message: t("settings.data.pluginVpn.saved.discardChanges.message", { count: staged.size }),
      confirmLabel: t("settings.data.pluginVpn.saved.discardChanges.confirm"),
      cancelLabel: t("common.keep"),
      danger: true,
    });
    if (discard) setStaged(new Map());
    return discard;
  }

  async function refreshList(): Promise<void> {
    if (!(await discardStaged())) return;
    const [nextVault, nextManual] = await Promise.all([vault.refetch(), manual.refetch(), verdicts.refetch(), issues.refetch()]);
    setListed({ profiles: nextVault.data?.profiles ?? [], manual: nextManual.data ?? [] });
  }

  async function closeManager(): Promise<void> {
    if (!(await discardStaged())) return;
    exitSelection();
    setSortOpened(false);
    setOpened(false);
  }

  async function unblock(ip: string): Promise<void> {
    await run(async () => {
      const result = await setVpnGateServerVerdict(ip, null);
      if (result.cleanupError) setActionError(t("settings.data.pluginVpn.saved.cleanupError", { error: result.cleanupError }));
    });
  }

  const loadError = vault.isError || verdicts.isError || manual.isError ? describeError(vault.error ?? verdicts.error ?? manual.error) : null;
  const cleanupError = vault.data?.cleanupError ? t("settings.data.pluginVpn.saved.cleanupError", { error: vault.data.cleanupError }) : null;
  const vaultStatus = vault.isPending || verdicts.isPending ? t("settings.data.pluginVpn.saved.loading") : [
    vault.data ? t("settings.data.pluginVpn.saved.count", { count: vault.data.profiles.length, limit: vault.data.limit }) : null,
    manualByHost.size ? t("settings.data.pluginVpn.saved.manualCount", { count: manualByHost.size }) : null,
    vault.data?.profiles.length === 0 && !manualByHost.size && !vault.isError ? t("settings.data.pluginVpn.saved.empty") : null,
  ].filter(line => line !== null).join("\n");
  const limitError = limitDraft !== null && !validLimit ? t("settings.data.pluginVpn.saved.invalidLimit") : null;

  return (
    <>
      <SettingsFieldRow label={t("settings.data.pluginVpn.saved.title")} description={t("settings.data.pluginVpn.saved.description")}
        status={vaultStatus || null} error={[loadError, cleanupError].filter(Boolean).join("\n") || undefined}>
        <SettingsInlineControls>
          {loadError ? (
            <IconButton label={t("common.retry")} size="lg" onClick={() => { void Promise.all([vault.refetch(), verdicts.refetch(), manual.refetch()]); }}>
              <RetryIcon />
            </IconButton>
          ) : null}
          <IconButton label={t("settings.data.pluginVpn.saved.manage")} size="lg" disabled={disabled}
            onClick={() => {
              setActionError(null);
              setStaged(new Map());
              setListed({ profiles: vault.data?.profiles ?? [], manual: manual.data ?? [] });
              setOpened(true);
            }}>
            <SettingsIcon />
          </IconButton>
        </SettingsInlineControls>
      </SettingsFieldRow>
      <SettingsFieldRow label={t("settings.data.pluginVpn.blocked.title")} description={t("settings.data.pluginVpn.blocked.description")}
        status={verdicts.data ? t("settings.data.pluginVpn.blocked.count", { count: blockedServers.length }) : null}>
        <SettingsInlineControls>
          <IconButton label={t("settings.data.pluginVpn.blocked.manage")} size="lg" disabled={disabled || !verdicts.data}
            onClick={() => { setActionError(null); setBlockedOpened(true); }}>
            <ExcludeIcon />
          </IconButton>
        </SettingsInlineControls>
      </SettingsFieldRow>
      <SettingsFieldRow label={t("settings.data.pluginVpn.saved.limit")}
        error={[limitError, actionError && !opened && !blockedOpened ? actionError : null].filter(Boolean).join("\n") || undefined}>
        <SettingsInlineControls compact>
          <NumberInput aria-label={t("settings.data.pluginVpn.saved.limit")}
            value={limit} min={1} max={100} allowDecimal={false} allowNegative={false} disabled={locked}
            error={limitError !== null} onChange={setLimitDraft} />
          <IconButton label={t("settings.data.pluginVpn.saved.saveLimit")} size="lg"
            disabled={locked || !validLimit || limit === vault.data?.limit} loading={busy}
            onClick={() => {
              if (!validLimit || limit === vault.data?.limit) return;
              return run(async () => {
                const next = await setSavedPluginVpnProfileLimit(limit);
                client.setQueryData(SAVED_PLUGIN_VPN_PROFILES_QUERY_KEY, next);
                setLimitDraft(null);
                if (next.cleanupError) setActionError(t("settings.data.pluginVpn.saved.cleanupError", { error: next.cleanupError }));
              });
            }}><SaveIcon /></IconButton>
        </SettingsInlineControls>
      </SettingsFieldRow>
      <ResponsiveSheet busy={busy} closeLabel={t("settings.data.pluginVpn.saved.close")} fullScreenOnPhone
        opened={opened} onClose={() => { void closeManager(); }} size="lg" title={t("settings.data.pluginVpn.saved.manage")}>
        <Stack gap="md">
          <Text size="sm">{t("settings.data.pluginVpn.saved.managementHelp")}</Text>
          {issues.isPending ? <Text role="status">{t("settings.data.pluginVpn.saved.loading")}</Text> : null}
          {issues.isError ? <StatusAlert color="danger" role="alert" trailing={<IconButton label={t("common.retry")} size="lg" onClick={() => { void issues.refetch(); }}><RetryIcon /></IconButton>}>{describeError(issues.error)}</StatusAlert> : null}
          {actionError ? <StatusAlert color="danger" role="alert">{actionError}</StatusAlert> : null}
          <Group justify="space-between" wrap="nowrap">
            <IconButton label={t("settings.data.pluginVpn.saved.reallowAll", { count: excludedApprovedCount })} size="lg"
              disabled={managementLocked || !excludedApprovedCount} loading={busy} onClick={() => {
              if (managementLocked || !excludedApprovedCount) return;
              return run(async () => {
                const results = await Promise.allSettled(excludedApprovedIssues.map(issue =>
                  reallowVpnDownloadBatchProfile(issue.batchId, issue.ip, issue.revision)));
                const failures = results.filter(result => result.status === "rejected");
                if (failures.length) throw new Error(t("settings.data.pluginVpn.saved.reallowAllFailed", {
                  count: failures.length, error: [...new Set(failures.map(result => describeError(result.reason)))].join("; "),
                }));
              });
            }}><RestartIcon /></IconButton>
            <Group gap={4} wrap="nowrap">
              <IconButton disabled={managementLocked} label={t("common.refresh")} onClick={() => { void refreshList(); }} size="lg">
                <RefreshIcon />
              </IconButton>
              <Indicator disabled={staged.size === 0} label={staged.size} offset={6} size={16}>
                <IconButton disabled={managementLocked || staged.size === 0} label={t("settings.data.pluginVpn.saved.applyChanges", { count: staged.size })}
                  loading={busy} onClick={() => applyStaged()} size="lg">
                  <SaveIcon />
                </IconButton>
              </Indicator>
              <IconButton active={selectionMode} disabled={!ips.length} label={t("library.selection.start")} size="lg"
                onClick={() => (selectionMode ? exitSelection() : setSelectionMode(true))}>
                <SelectIcon />
              </IconButton>
            </Group>
          </Group>
          <Group justify="space-between" gap="xs" wrap="nowrap">
            <Group gap="xs" role="group" aria-label={t("settings.data.pluginVpn.saved.filter.label")}>
              <ChipButton disabled={!savedProfileIps.length} selected={failuresOnly} onClick={() => setFailuresOnly(!failuresOnly)}>
                {t("settings.data.pluginVpn.saved.filter.failures")}
              </ChipButton>
            </Group>
            <Group gap={4} wrap="nowrap">
              <IconButton disabled={!savedProfileIps.length} label={t("library.viewOptions.sort")} onClick={() => setSortOpened(true)} size="lg">
                <SortIcon />
              </IconButton>
            </Group>
          </Group>
          {selectionMode ? (
            <PluginVpnSelectionPanel
              selection={{
                allSelected: ips.length > 0 && selected.length === ips.length,
                count: selected.length,
                onDeselectAll: () => setSelectedIps(new Set()),
                onExit: exitSelection,
                onSelectAll: () => setSelectedIps(new Set(ips)),
                selectAllDisabled: !ips.length,
              }}
              urlTest={{
                targets: testTargets,
                untestableCount: selected.length - testTargets.length,
              }}
            />
          ) : null}
          {!managementLocked && !savedProfileIps.length ? <Text size="sm">{t("settings.data.pluginVpn.saved.noRecords")}</Text> : null}
          {!managementLocked && savedProfileIps.length > 0 && !ips.length ? <Text size="sm">{t("settings.data.pluginVpn.saved.noFilterMatches")}</Text> : null}
          {ips.map(ip => {
            const profile = listedProfileByIp.get(ip);
            const manualProfile = listedManualByHost.get(ip);
            const liveProfile = profileByIp.get(ip);
            const verdict = verdictFor(ip);
            const canApprove = status.data?.profile?.remoteHost === ip || verdictByIp.get(ip) === "works";
            return <Stack key={ip} gap="xs" role="group" aria-label={ip} pb="sm" style={{ borderBottom: "1px solid var(--mantine-color-default-border)" }}>
              <Group justify="space-between" align="flex-start" wrap="wrap">
                {selectionMode ? <Checkbox aria-label={t("settings.data.pluginVpn.selection.select", { ip })} checked={selectedIps.has(ip)}
                  onChange={() => toggleSelected(ip)} radius="xl" size="md" /> : null}
                <Stack gap={0} style={{ minWidth: 0, flex: "1 1 auto" }}>
                  <Text size="sm" fw="var(--norea-weight-bold)" style={{ overflowWrap: "anywhere" }}>{ip}</Text>
                  {profile ? <Text size="sm" c="dimmed">{t("settings.data.pluginVpn.saved.details", { protocol: profile.protocol.toUpperCase(), date: formatDateTimeForLocale(locale, profile.approvedAt * 1000) })}</Text>
                    : manualProfile ? <Text size="sm" c="dimmed">{t("settings.data.pluginVpn.saved.manualDetails", { date: formatDateTimeForLocale(locale, manualProfile.savedAt * 1000) })}</Text>
                    : null}
                  {staged.has(ip) ? <Text size="sm" c="warn">{t("settings.data.pluginVpn.saved.stagedChange")}</Text> : null}
                  <PluginVpnUrlTestStatus host={ip} />
                </Stack>
                <Group gap="xs" wrap="nowrap">
                  <VpnGateServerVerdictControl ip={ip} verdict={verdict} disabled={managementLocked}
                    preferDisabledReason={canApprove ? null : t("settings.data.pluginVpn.saved.approvalUnavailable")}
                    onChange={next => changeVerdict(ip, next)} />
                  {liveProfile && onConnect ? (
                    <IconButton
                      active={connectingProfileId === liveProfile.id}
                      disabled={disabled || connectingProfileId !== null}
                      label={t("settings.data.pluginVpn.saved.connect", { ip })}
                      onClick={() => onConnect({ id: liveProfile.id, hash: liveProfile.hash })}
                      size="lg"
                    >
                      {connectingProfileId === liveProfile.id ? <Loader size={14} /> : <ConnectIcon />}
                    </IconButton>
                  ) : null}
                </Group>
              </Group>
              {(issues.data ?? []).filter(issue => issue.ip === ip).sort((left, right) => right.recordedAt - left.recordedAt)
                .slice(0, RECENT_ISSUES_PER_PROFILE).map(issue => <Stack key={issue.batchId} gap={4}>
                <Group justify="space-between" wrap="wrap">
                  <Text size="sm">{t(CAUSE_KEYS[issue.cause])}</Text>
                  <Text size="sm">{t(issue.excluded ? "settings.data.pluginVpn.saved.excluded" : "settings.data.pluginVpn.saved.allowed")}</Text>
                </Group>
                <Text size="sm" c="dimmed">{formatDateTimeForLocale(locale, issue.recordedAt)}</Text>
                <Text size="xs" c="dimmed" style={{ overflowWrap: "anywhere" }}>{t("settings.data.pluginVpn.saved.issueOwner", { batch: issue.batchId, range: issue.rangeId, generation: issue.generation })}</Text>
                {issue.excluded ? <IconButton label={t("settings.data.pluginVpn.saved.reallow")} size="lg" disabled={managementLocked} onClick={() => {
                  if (managementLocked) return;
                  return run(() => reallowVpnDownloadBatchProfile(issue.batchId, ip, issue.revision));
                }}>
                  <RestartIcon />
                </IconButton> : null}
              </Stack>)}
            </Stack>;
          })}
        </Stack>
      </ResponsiveSheet>
      <ResponsiveSheet nested onClose={() => setSortOpened(false)} opened={opened && sortOpened} title={t("library.viewOptions.sort")}>
        <Stack gap="lg">
          <SegmentedToggle
            aria-label={t("library.viewOptions.direction")}
            data={[{ value: "asc", label: t("librarySettings.sortDirection.asc") }, { value: "desc", label: t("librarySettings.sortDirection.desc") }]}
            fullWidth
            onChange={value => setSortDescending(value === "desc")}
            value={sortDescending ? "desc" : "asc"}
          />
          <Radio.Group label={t("library.viewOptions.sortBy")} onChange={value => setSortBy(value === "added" ? "added" : "name")} value={sortBy}>
            <Stack className="norea-library-option-list" gap={0}>
              <Radio label={t("settings.data.pluginVpn.saved.sort.name")} value="name" />
              <Radio label={t("settings.data.pluginVpn.saved.sort.added")} value="added" />
            </Stack>
          </Radio.Group>
        </Stack>
      </ResponsiveSheet>
      <ResponsiveSheet busy={busy} closeLabel={t("settings.data.pluginVpn.blocked.close")} fullScreenOnPhone
        opened={blockedOpened} onClose={() => setBlockedOpened(false)} size="lg" title={t("settings.data.pluginVpn.blocked.title")}>
        <Stack gap="md">
          <Text size="sm">{t("settings.data.pluginVpn.blocked.description")}</Text>
          {actionError ? <StatusAlert color="danger" role="alert">{actionError}</StatusAlert> : null}
          {!blockedServers.length ? <Text size="sm">{t("settings.data.pluginVpn.blocked.empty")}</Text> : null}
          {blockedServers.map(row => (
            <Group key={row.ip} justify="space-between" wrap="nowrap" pb="sm" style={{ borderBottom: "1px solid var(--mantine-color-default-border)" }}>
              <Stack gap={0} style={{ minWidth: 0, flex: "1 1 auto" }}>
                <Text size="sm" fw="var(--norea-weight-bold)" style={{ overflowWrap: "anywhere" }}>{row.ip}</Text>
                <Text size="sm" c="dimmed">{t("settings.data.pluginVpn.blocked.since", { date: formatDateTimeForLocale(locale, row.updatedAt * 1000) })}</Text>
              </Stack>
              <IconButton label={t("settings.data.pluginVpn.blocked.unblock", { ip: row.ip })} size="lg" disabled={locked} loading={busy}
                onClick={() => unblock(row.ip)}>
                <RestartIcon />
              </IconButton>
            </Group>
          ))}
        </Stack>
      </ResponsiveSheet>
    </>
  );
}
