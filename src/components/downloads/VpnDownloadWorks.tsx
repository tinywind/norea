import { useRef, useState } from "react";
import { Group, Progress, Stack, Text } from "@mantine/core";
import { useQuery } from "@tanstack/react-query";
import { useTranslation, type TranslationKey } from "../../i18n";
import { describeError } from "../../lib/errors";
import { AUTOMATIC_PLUGIN_VPN_PROFILES_QUERY_KEY, listAutomaticPluginVpnProfiles } from "../../lib/plugin-vpn/automatic";
import { listSavedPluginVpnProfiles, SAVED_PLUGIN_VPN_PROFILES_QUERY_KEY } from "../../lib/plugin-vpn/profiles";
import type { VpnDownloadDraftWork, VpnDownloadHandoverWork, VpnDownloadRuntimeSnapshot } from "../../lib/tasks/vpn-download-drafts";
import { isVpnDownloadVerificationNeeded } from "../../lib/tasks/vpn-download-notifications";
import { isVpnDownloadFailureHeld } from "../../lib/tasks/vpn-download-coordinator";
import {
  cancelVpnDownloadDraft, cancelVpnDownloadHandoverWork, cancelVpnDownloadRange, openVpnDownloadVerification,
  pauseVpnDownloadWork, resumeVpnDownloadRange, resumeVpnDownloadWork, skipFailedVpnDownloadRange, startVpnDownloadDraft,
} from "../../lib/tasks/vpn-download-runtime";
import type { VpnDownloadPauseReason, VpnDownloadPlan, VpnDownloadRangeState } from "../../lib/tasks/vpn-download-types";
import { DownloadWorkStatusLabel, type DownloadWorkStatus } from "./DownloadWorkStatusLabel";
import { IconButton } from "../IconButton";
import { SettingsInlineControls } from "../SettingsPrimitives";
import { useConfirm } from "../ui/ConfirmDialog";
import { CloseIcon, InfoIcon, PauseIcon, PlayIcon, RetryIcon, SkipIcon, VerifyIcon } from "../ui/icons";
import { OverflowMenu, type OverflowMenuItem } from "../ui/OverflowMenu";
import { ResponsiveSheet } from "../ui/ResponsiveSheet";
import { StatusAlert } from "../ui/StatusAlert";

export interface VpnDownloadWorkActions {
  retryDraft: (draftId: string) => Promise<void>;
  pauseWork: (pluginId: string, novelId: number) => Promise<void>;
  resumeWork: (pluginId: string, novelId: number) => Promise<void>;
  cancelDraft: (draftId: string) => void | Promise<void>;
  cancelHandoverWork: (workId: string) => Promise<void>;
  resumeRange: (planId: string, rangeId: string) => Promise<void>;
  skipFailedChapter: (planId: string, rangeId: string) => Promise<void>;
  cancelRange: (planId: string, rangeId: string) => Promise<void>;
  openVerification: (planId: string, rangeId: string) => Promise<void>;
}

const runtimeActions: VpnDownloadWorkActions = {
  retryDraft: startVpnDownloadDraft, pauseWork: pauseVpnDownloadWork, resumeWork: resumeVpnDownloadWork,
  cancelDraft: cancelVpnDownloadDraft, cancelHandoverWork: cancelVpnDownloadHandoverWork,
  resumeRange: resumeVpnDownloadRange, skipFailedChapter: skipFailedVpnDownloadRange,
  cancelRange: cancelVpnDownloadRange, openVerification: openVpnDownloadVerification,
};

/** One novel's VPN-owned downloads, gathered across its handover waits, preparing drafts and enrolled plans. */
export interface VpnDownloadWork {
  key: string;
  title: string;
  pluginId: string;
  novelId: number;
  drafts: VpnDownloadDraftWork[];
  plans: VpnDownloadPlan[];
  handover: VpnDownloadHandoverWork[];
  completed: number;
  total: number;
  unfinished: { planId: string; range: VpnDownloadRangeState }[];
  /** The user paused the whole work. */
  held: boolean;
  canPause: boolean;
}

const PHASE_KEYS: Record<VpnDownloadRangeState["phase"], TranslationKey> = {
  paused: "vpnDownload.phase.paused", connecting: "vpnDownload.phase.connecting", running: "vpnDownload.phase.running",
  completed: "vpnDownload.phase.completed", cancelled: "vpnDownload.phase.cancelled",
};
const PAUSE_KEYS: Readonly<Partial<Record<VpnDownloadPauseReason, TranslationKey>>> = {
  "profiles-exhausted": "vpnDownload.reason.exhausted", "profile-unavailable": "vpnDownload.reason.unavailable",
  interrupted: "vpnDownload.reason.interrupted", offline: "network.waiting",
  "challenge-captcha": "vpnDownload.reason.captcha", "challenge-cloudflare": "vpnDownload.reason.cloudflare",
  "challenge-forbidden": "errors.forbidden", "site-forbidden": "errors.forbidden",
  "manual-verification": "vpnDownload.reason.verification", "verification-unavailable": "vpnDownload.reason.verificationUnavailable",
  "authentication-required": "vpnDownload.reason.authentication", "download-failed": "vpnDownload.reason.downloadFailed",
  "chapter-failed": "vpnDownload.reason.chapterFailed",
  "source-site-moved": "vpnDownload.reason.siteMoved", "content-rejected": "vpnDownload.reason.contentRejected",
  "runtime-error": "vpnDownload.reason.runtimeError", "user-paused": "vpnDownload.userPaused",
  "automatic-off": "vpnDownload.reason.off", cancelled: "vpnDownload.phase.cancelled",
  "work-paused": "vpnDownload.workPaused",
};
const terminal = (range: VpnDownloadRangeState) => range.phase === "completed" || range.phase === "cancelled";

export function vpnDownloadWorks(snapshot: VpnDownloadRuntimeSnapshot): VpnDownloadWork[] {
  const works = new Map<string, VpnDownloadWork>();
  // A novel's plans, drafts and waits can list the same chapters, so progress counts each chapter once.
  const chapters = new Map<string, { all: Set<number>; done: Set<number> }>();
  for (const item of [...snapshot.plans, ...snapshot.drafts, ...snapshot.handover ?? []]) {
    const key = JSON.stringify([item.pluginId, item.novelId]);
    const work = works.get(key) ?? { key, title: item.title, pluginId: item.pluginId, novelId: item.novelId, drafts: [], plans: [], handover: [],
      completed: 0, total: 0, unfinished: [], held: false, canPause: false };
    const ids = chapters.get(key) ?? { all: new Set<number>(), done: new Set<number>() };
    const add = (chapterIds: readonly number[]) => { for (const id of chapterIds) ids.all.add(id); };
    if ("ranges" in item) {
      work.plans.push(item);
      for (const range of item.ranges) {
        add(range.selectedChapterIds);
        for (const id of range.selectedChapterIds.slice(0, range.checkpoint)) ids.done.add(id);
        if (!terminal(range)) work.unfinished.push({ planId: item.id, range });
      }
    } else if ("chapterIds" in item) {
      work.handover.push(item);
      add(item.chapterIds);
    } else {
      work.drafts.push(item);
      add(item.selectedChapterIds);
    }
    works.set(key, work);
    chapters.set(key, ids);
  }
  for (const [key, work] of works) {
    const ids = chapters.get(key)!;
    work.total = ids.all.size;
    work.completed = ids.done.size;
  }
  return [...works.values()].filter(work => work.unfinished.length || work.drafts.length || work.handover.length).map(work => {
    const held = work.unfinished.some(({ range }) => range.userPaused && range.pauseReason === "work-paused") ||
      work.drafts.some(draft => draft.userPaused) || work.handover.some(waiting => waiting.userPaused);
    return { ...work, held, canPause: !held && (work.unfinished.some(({ range }) => !range.userPaused &&
      !(range.phase === "paused" && isVpnDownloadFailureHeld(range))) || work.drafts.length > 0 || work.handover.length > 0) };
  });
}

/** Reasons a VPN range stops that only the user can resolve; other pauses clear by themselves. */
const ATTENTION_PAUSES: ReadonlySet<VpnDownloadPauseReason> = new Set([
  "profiles-exhausted", "challenge-captcha", "challenge-cloudflare", "challenge-forbidden", "manual-verification",
  "verification-unavailable", "authentication-required", "download-failed", "runtime-error", "site-forbidden", "chapter-failed",
  "source-site-moved", "content-rejected",
]);

/** One status for a VPN work, from its most urgent range, draft or handover state. */
export function vpnDownloadWorkStatus(work: VpnDownloadWork, snapshot: VpnDownloadRuntimeSnapshot): DownloadWorkStatus {
  if (work.drafts.some(draft => draft.phase === "failed") ||
    work.unfinished.some(({ range }) => range.phase === "paused" && range.pauseReason !== null && ATTENTION_PAUSES.has(range.pauseReason))) return "attention";
  if (work.held || (snapshot.run && snapshot.run.status !== "running")) return "paused";
  if (work.unfinished.some(({ range }) => range.phase === "running" || range.phase === "connecting")) return "downloading";
  if (work.drafts.length > 0) return "preparing";
  return "waiting";
}

function usePendingActions() {
  const [pendingKeys, setPendingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [errors, setErrors] = useState<Record<string, string | null>>({});
  const pending = useRef(new Set<string>());
  async function run(key: string, action: () => unknown | Promise<unknown>): Promise<void> {
    if (pending.current.has(key)) return;
    pending.current.add(key); setPendingKeys(new Set(pending.current));
    setErrors(current => ({ ...current, [key]: null }));
    try { await action(); }
    catch (error) { setErrors(current => ({ ...current, [key]: describeError(error) })); }
    finally { pending.current.delete(key); setPendingKeys(new Set(pending.current)); }
  }
  return { pendingKeys, errors, run };
}

/** A novel row in the Downloads list for work that downloads through VPN workers. */
export function VpnDownloadWorkRow({ work, snapshot, actions = runtimeActions }: {
  work: VpnDownloadWork;
  snapshot: VpnDownloadRuntimeSnapshot;
  actions?: VpnDownloadWorkActions;
}) {
  const { t } = useTranslation();
  const confirm = useConfirm();
  const [detailsOpened, setDetailsOpened] = useState(false);
  const { pendingKeys, errors, run } = usePendingActions();
  const busy = pendingKeys.has(work.key);
  const runEnabled = !snapshot.run || snapshot.run.status === "running";
  const items: OverflowMenuItem[] = [];
  items.push({ icon: CloseIcon, label: t("vpnDownload.cancelWork"), danger: true, disabled: busy, onClick: () => { void (async () => {
    const confirmed = await confirm({ title: t("vpnDownload.cancelWorkConfirm.title", { title: work.title }),
      message: t("vpnDownload.cancelWorkConfirm.message", { count: work.drafts.length + work.handover.length + work.unfinished.length }),
      confirmLabel: t("vpnDownload.cancelWork"), cancelLabel: t("common.keep"), danger: true });
    if (confirmed) await run(work.key, () => Promise.all([
      ...work.drafts.map(draft => actions.cancelDraft(draft.id)),
      ...work.handover.map(waiting => actions.cancelHandoverWork(waiting.id)),
      ...work.unfinished.map(({ planId, range }) => actions.cancelRange(planId, range.id)),
    ]));
  })(); } });

  return (
    <div className="norea-task-work-group" data-collapsed="true" data-vpn-work={work.key}>
      <div className="norea-task-work-header">
        <div className="norea-task-work-copy norea-task-work-copy-stacked">
          <Text className="norea-task-work-title" lineClamp={1}>{work.title}</Text>
          <div className="norea-task-work-heading norea-task-work-meta">
            <span className="norea-task-route-label">{t("vpnDownload.routeLabel")}</span>
            <span className="norea-task-group-count">{t("vpnDownload.workProgress", { completed: work.completed, total: work.total })}</span>
            <DownloadWorkStatusLabel status={vpnDownloadWorkStatus(work, snapshot)} />
          </div>
        </div>
        <div className="norea-task-group-actions">
          {work.canPause || work.held ? (
            <IconButton
              disabled={busy || !runEnabled}
              label={t(work.canPause ? "vpnDownload.pauseWorkFor" : "vpnDownload.resumeWorkFor", { title: work.title })}
              loading={busy}
              onClick={() => {
                if (runEnabled) void run(work.key, () => work.canPause
                  ? actions.pauseWork(work.pluginId, work.novelId)
                  : actions.resumeWork(work.pluginId, work.novelId));
              }}
              size="lg"
            >
              {work.canPause ? <PauseIcon /> : <PlayIcon />}
            </IconButton>
          ) : null}
          <IconButton
            aria-expanded={detailsOpened}
            aria-haspopup="dialog"
            label={t("vpnDownload.detailsFor", { title: work.title })}
            onClick={() => setDetailsOpened(true)}
            size="lg"
          >
            <InfoIcon />
          </IconButton>
          <OverflowMenu items={items} label={t("vpnDownload.workOptions", { title: work.title })} />
        </div>
      </div>
      <Progress aria-label={t("vpnDownload.workProgressLabel", { title: work.title })} className="norea-task-work-progress"
        value={work.total ? work.completed / work.total * 100 : 0} size="xs" />
      {errors[work.key] ? <StatusAlert color="danger" role="alert">{errors[work.key]}</StatusAlert> : null}
      <ResponsiveSheet opened={detailsOpened} onClose={() => setDetailsOpened(false)} title={t("vpnDownload.detailsTitle", { title: work.title })}>
        {detailsOpened ? <VpnDownloadWorkDetails work={work} snapshot={snapshot} actions={actions} /> : null}
      </ResponsiveSheet>
    </div>
  );
}

function rangeStateKey(range: VpnDownloadRangeState, runEnabled: boolean): TranslationKey | null {
  if (terminal(range) || range.phase !== "paused") return PHASE_KEYS[range.phase];
  if (range.pauseReason) return PAUSE_KEYS[range.pauseReason] ?? null;
  if (range.userPaused) return "vpnDownload.userPaused";
  return runEnabled ? "vpnDownload.phase.waitingWorker" : PHASE_KEYS.paused;
}

/** The technical breakdown of one work: its ranges, their servers and why each one waits. */
export function VpnDownloadWorkDetails({ work, snapshot, actions = runtimeActions }: {
  work: VpnDownloadWork;
  snapshot: VpnDownloadRuntimeSnapshot;
  actions?: VpnDownloadWorkActions;
}) {
  const { t } = useTranslation();
  const vault = useQuery({ queryKey: SAVED_PLUGIN_VPN_PROFILES_QUERY_KEY, queryFn: listSavedPluginVpnProfiles, meta: { errorPresentation: "inline" } });
  const { pendingKeys, errors, run } = usePendingActions();
  const runEnabled = !snapshot.run || snapshot.run.status === "running";
  const automatic = useQuery({ queryKey: AUTOMATIC_PLUGIN_VPN_PROFILES_QUERY_KEY, queryFn: listAutomaticPluginVpnProfiles, meta: { errorPresentation: "inline" } });
  const profiles = [...vault.data?.profiles ?? [], ...automatic.data ?? []];

  return (
    <Stack gap="md">
      {snapshot.error ? <StatusAlert color="danger" role="alert">{snapshot.error}</StatusAlert> : null}
      {work.handover.map(waiting => <Text key={waiting.id} size="sm" role="status" className="norea-vpn-download-range">{t("vpnDownload.phase.waitingHandover")}</Text>)}
      {work.drafts.map(draft => {
        const key = JSON.stringify(["draft", draft.id]);
        const phaseKey: TranslationKey = !runEnabled || draft.userPaused ? "vpnDownload.phase.paused" :
          draft.phase === "failed" ? "vpnDownload.phase.failed" : "vpnDownload.phase.preparing";
        return <Stack key={draft.id} gap="xs" className="norea-vpn-download-range">
          <Text size="sm" role="status">{t(phaseKey)}</Text>
          {draft.error ? <StatusAlert color="danger" role="alert">{draft.error}</StatusAlert> : null}
          {draft.phase === "failed" ? <SettingsInlineControls>
            <IconButton disabled={pendingKeys.has(key) || !runEnabled || draft.userPaused} label={t("vpnDownload.retryPreparing", { title: draft.title })}
              loading={pendingKeys.has(key)} size="lg"
              onClick={() => { if (runEnabled && !draft.userPaused) return run(key, () => actions.retryDraft(draft.id)); }}><RetryIcon /></IconButton>
          </SettingsInlineControls> : null}
          {errors[key] ? <StatusAlert color="danger" role="alert">{errors[key]}</StatusAlert> : null}
        </Stack>;
      })}
      {work.plans.flatMap(plan => plan.ranges.map(range => {
        const key = JSON.stringify(["range", plan.id, range.id]);
        const label = (id: number) => snapshot.chapterLabels[plan.id]?.[id] ?? t("vpnDownload.chapterId", { id });
        const interval = `${label(range.startChapterId)} / ${label(range.endChapterId)}`;
        const stateKey = rangeStateKey(range, runEnabled);
        // The server is secondary detail, shown only while this range holds a lease on it.
        const leased = range.phase === "connecting" || range.phase === "running";
        const profile = leased ? profiles.find(candidate => candidate.id === range.profileId && candidate.hash === range.profileHash) : undefined;
        const verify = isVpnDownloadVerificationNeeded(plan, range);
        const resume = !terminal(range) && range.phase === "paused" &&
          (isVpnDownloadFailureHeld(range) || range.userPaused && range.pauseReason !== "work-paused");
        const canSkipChapter = !terminal(range) && range.phase === "paused" &&
          range.pauseReason === "chapter-failed" && range.checkpoint < range.selectedChapterIds.length;
        const failedChapterId = canSkipChapter ? range.selectedChapterIds[range.checkpoint] : undefined;
        const canAct = !pendingKeys.has(key) && runEnabled && snapshot.capabilities.supported;
        const actionLabel = (action: string) => t("vpnDownload.rangeAction", { action, title: plan.title, interval });
        return (
          <Stack key={range.id} gap="xs" className="norea-vpn-download-range" data-vpn-range={range.id} component="section" aria-label={`${plan.title}: ${interval}`}>
            <Group justify="space-between" gap="sm">
              <Text size="sm" fw="var(--norea-weight-medium)" className="norea-vpn-download-heading">{interval}</Text>
              <Text size="sm" className="norea-vpn-download-progress">{t("vpnDownload.workProgress", { completed: range.checkpoint, total: range.selectedChapterIds.length })}</Text>
            </Group>
            <Progress aria-label={t("vpnDownload.progressLabel")} value={range.selectedChapterIds.length ? range.checkpoint / range.selectedChapterIds.length * 100 : 100} size="xs" />
            <Text size="sm" c="dimmed">{stateKey ? t(stateKey) : range.pauseReason}</Text>
            {failedChapterId !== undefined ? (
              <Text size="xs" c="dimmed" className="norea-vpn-download-heading">
                {t("vpnDownload.failedChapter", { chapter: label(failedChapterId) })}
              </Text>
            ) : null}
            {profile ? <Text size="xs" c="dimmed" className="norea-vpn-download-heading">
              {t("vpnDownload.server", { ip: profile.ip, protocol: profile.protocol.toUpperCase() })}
            </Text> : null}
            {verify || resume || canSkipChapter ? <SettingsInlineControls>
              {verify ? <IconButton label={actionLabel(t("vpnDownload.openVerification"))} disabled={!canAct} size="lg"
                onClick={() => { if (canAct) return run(key, () => actions.openVerification(plan.id, range.id)); }}><VerifyIcon /></IconButton> : null}
              {resume ? <IconButton label={actionLabel(t("vpnDownload.resume"))} disabled={!canAct || work.held} size="lg"
                onClick={() => { if (canAct && !work.held) return run(key, () => actions.resumeRange(plan.id, range.id)); }}><PlayIcon /></IconButton> : null}
              {canSkipChapter ? <IconButton label={actionLabel(t("vpnDownload.skipChapter"))} disabled={!canAct || work.held} size="lg"
                onClick={() => { if (canAct && !work.held) return run(key, () => actions.skipFailedChapter(plan.id, range.id)); }}><SkipIcon /></IconButton> : null}
            </SettingsInlineControls> : null}
            {errors[key] ? <StatusAlert color="danger" role="alert">{errors[key]}</StatusAlert> : null}
          </Stack>
        );
      }))}
    </Stack>
  );
}
