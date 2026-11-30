import { UserCategoryName, withCategoryNames } from "../UserCategoryName";
import { useEffect, useRef, useState } from "react";
import { Button, Group, NumberInput, Paper, ScrollArea, SimpleGrid, Stack, Switch, Text, TextInput } from "@mantine/core";
import { useQuery } from "@tanstack/react-query";
import { formatDateTimeForLocale, useTranslation, type AppLocale, type TranslationKey } from "../../i18n";
import { describeError } from "../../lib/errors";
import { subscribeAppLifecycle } from "../../lib/app-lifecycle";
import { ContentServerError } from "../../lib/content-sync/client";
import { DEFAULT_DEVICE_NAME_QUERY_KEY, getDefaultDeviceName } from "../../lib/content-sync/device";
import { userStateErrorKey } from "../../lib/content-sync/error-summary";
import {
  getUserStateStatus, rebindUserStateWorkspace, resolveUserStateConflict,
  resumeUserStateAfterRestore, synchronizeUserState,
} from "../../lib/user-state/sync";
import { clearBackgroundSyncFailure } from "../../lib/tasks/sync-runtime";
import { subscribeUserStateLedgerChanges } from "../../db/user-state";
import type { ResolveUserStateConflictInput, UserStateConflict, UserStateEntity, UserStateKind, UserStateValue, UserStateValueMap } from "../../lib/user-state/types";
import { useContentSyncStore } from "../../store/content-sync";
import { USER_STATE_IDLE_RUNTIME, useUserStateStore, type UserStateLocalRetentionConfig } from "../../store/user-state";
import { SettingsAdvancedGroup, SettingsFieldRow, SettingsInlineControls, SettingsSection } from "../SettingsPrimitives";
import { IconButton } from "../IconButton";
import { ChevronRightIcon, ConnectIcon, UploadIcon } from "../ui/icons";
import { ResponsiveSheet } from "../ui/ResponsiveSheet";

const DEFAULT_RETENTION_CONFIG: UserStateLocalRetentionConfig = {
  pruneNonLibraryEnabled: false,
  pruneNonLibraryDays: 90,
  stripTimestampsEnabled: false,
  stripTimestampsDays: 90,
};

type Translate = ReturnType<typeof useTranslation>["t"];

const multilineButtonStyles = {
  root: { height: "auto", minHeight: 36, maxWidth: "100%", paddingBlock: 8 },
  label: { whiteSpace: "normal", overflow: "visible", textAlign: "center" },
} as const;

const KIND_LABELS: Record<UserStateKind, TranslationKey> = {
  library: "userState.kind.library",
  category: "userState.kind.category",
  membership: "userState.kind.membership",
  reading: "userState.kind.reading",
  bookmark: "userState.kind.bookmark",
  resume: "userState.kind.resume",
  composition: "userState.kind.composition",
};

export function userStateEntityLabel(entity: UserStateEntity, t: Translate): string {
  const work = "work" in entity ? entity.work.name : "";
  const chapter = "chapter" in entity ? entity.chapter.name || entity.chapter.chapterPath : "";
  return [t(KIND_LABELS[entity.kind]), work, chapter].filter(Boolean).join(" · ");
}

export function userStateValueSummary(kind: UserStateKind, value: UserStateValue | null, t: Translate, locale: AppLocale): string {
  if (value === null) return t("userState.value.absent");
  switch (kind) {
    case "library":
      return t((value as UserStateValueMap["library"]).inLibrary ? "userState.value.inLibrary" : "userState.value.outOfLibrary");
    case "category": {
      const category = value as UserStateValueMap["category"];
      return t(category.deleted ? "userState.value.categoryDeleted" : "userState.value.category", { name: category.name, order: category.sort });
    }
    case "membership":
      return t((value as UserStateValueMap["membership"]).included ? "userState.value.inCategory" : "userState.value.outOfCategory");
    case "reading": {
      const reading = value as UserStateValueMap["reading"];
      return t("userState.value.reading", {
        progress: reading.progress,
        state: t(reading.progress >= 100 ? "userState.value.read" : "userState.value.unread"),
        time: reading.readAt === null ? t("userState.value.noHistory") : formatDateTimeForLocale(locale, reading.readAt * 1000),
      });
    }
    case "bookmark":
      return t((value as UserStateValueMap["bookmark"]).bookmarked ? "userState.value.bookmarked" : "userState.value.unbookmarked");
    case "resume": {
      const resume = value as UserStateValueMap["resume"];
      if (resume.chapter === null) return t("userState.value.resumeCleared");
      return t("userState.value.resume", {
        chapter: resume.chapter.name || resume.chapter.chapterPath,
        position: resume.anchor === null ? t("userState.value.chapterPosition") : t("userState.value.progress", { progress: resume.anchor.progress }),
      });
    }
    case "composition": {
      const composition = (value as UserStateValueMap["composition"]).composition;
      if (!composition) return t("userState.value.noComposition");
      const included = composition.entries.filter(entry => entry.user.included).length;
      return t("userState.value.composition", { included, excluded: composition.entries.length - included });
    }
  }
}

const CATEGORY_NAME_COLLISION_PATTERN =
  /category.*(?:name|collision)|name.*(?:conflict|collision)/i;
const CATEGORY_MISSING_PATTERN = /category.*(?:deleted|missing)/i;

function reasonLabel(reason: string, deferred: boolean, t: Translate): string {
  if (CATEGORY_NAME_COLLISION_PATTERN.test(reason)) return t("userState.reason.categoryName");
  if (CATEGORY_MISSING_PATTERN.test(reason)) return t("userState.reason.categoryDeleted");
  if (/ownership/i.test(reason) || (/storage|body|composition/i.test(reason) && deferred)) return t("userState.reason.storage");
  if (/chapter|catalog|metadata|work.*(?:missing|unknown)|unresolved/i.test(reason) && deferred) return t("userState.reason.metadata");
  return t(deferred ? "userState.reason.deferred" : "userState.reason.conflict");
}

function CompositionDetails({ value }: { value: UserStateValueMap["composition"] }) {
  const { t } = useTranslation();
  const [page, setPage] = useState(0);
  const composition = value.composition;
  if (!composition) return null;
  const entries = [...composition.entries].sort((a, b) =>
    Number(b.user.included) - Number(a.user.included) || a.user.order - b.user.order || a.id.localeCompare(b.id));
  const pageSize = 100;
  const pages = Math.max(1, Math.ceil(entries.length / pageSize));
  const current = Math.min(page, pages - 1);
  return (
    <details>
      <summary>{t("userState.composition.details")}</summary>
      <ScrollArea h={240} mt="xs" type="auto">
        <Stack gap="xs">
          {entries.slice(current * pageSize, (current + 1) * pageSize).map(entry => {
            const source = entry.sources[entry.primarySource]!;
            return (
              <Text key={entry.id} size="sm" style={{ overflowWrap: "anywhere" }}>
                {t(entry.user.included ? "userState.composition.included" : "userState.composition.excluded", {
                  order: entry.user.order, number: entry.user.chapterNumber || source.chapterNumber || "—",
                  name: entry.user.name || source.name,
                  source: [source.pluginId, source.novelId, source.sourceChapterId || source.chapterPath].join(" / "),
                })}
              </Text>
            );
          })}
        </Stack>
      </ScrollArea>
      {pages > 1 ? (
        <Group gap="xs" mt="xs">
          <Button variant="subtle" size="xs" disabled={current === 0} onClick={() => setPage(current - 1)}>{t("userState.previous")}</Button>
          <Text size="xs">{t("userState.page", { page: current + 1, total: pages })}</Text>
          <Button variant="subtle" size="xs" disabled={current + 1 === pages} onClick={() => setPage(current + 1)}>{t("userState.next")}</Button>
        </Group>
      ) : null}
    </details>
  );
}

function ConflictValue({ label, entity, value, deviceName }: {
  label: string; entity: UserStateEntity; value: UserStateValue | null; deviceName?: string;
}) {
  const { t, locale } = useTranslation();
  const category = entity.kind === "category" ? value as UserStateValueMap["category"] | null : null;
  return (
    <Paper withBorder p="sm">
      <Stack gap="xs">
        <Text fw="var(--norea-weight-bold)" size="sm">{label}</Text>
        {deviceName ? <Text size="xs" c="dimmed">{deviceName}</Text> : null}
        <Text size="sm">{category
          ? withCategoryNames(userStateValueSummary(entity.kind, { ...category, name: "{categories}" }, t, locale),
              <UserCategoryName name={category.name} />)
          : userStateValueSummary(entity.kind, value, t, locale)}</Text>
        {entity.kind === "composition" && value ? <CompositionDetails value={value as UserStateValueMap["composition"]} /> : null}
      </Stack>
    </Paper>
  );
}

function UserStateConflictCard({ conflict, busy, onResolve }: {
  conflict: UserStateConflict; busy: boolean; onResolve: (input: ResolveUserStateConflictInput) => void;
}) {
  const { t } = useTranslation();
  const category = conflict.entity.kind === "category" ? conflict.local as UserStateValueMap["category"] : null;
  const sharedCategory = conflict.shared?.entity.kind === "category"
    ? conflict.shared.value as UserStateValueMap["category"] : null;
  const needsCategory = category !== null || (conflict.entity.kind === "membership" && CATEGORY_MISSING_PATTERN.test(conflict.reason));
  const [categoryName, setCategoryName] = useState(category?.name || sharedCategory?.name || conflict.categoryName || "");
  const nameCollision = CATEGORY_NAME_COLLISION_PATTERN.test(conflict.reason);
  const restoringCategory = (sharedCategory?.deleted === true || CATEGORY_MISSING_PATTERN.test(conflict.reason)) && category?.deleted !== true;
  const nameRequired = needsCategory && category?.deleted !== true;
  const collidingCategoryName = conflict.shared?.entity.kind === "category"
    && conflict.entity.kind === "category"
    && conflict.shared.entity.categoryId !== conflict.entity.categoryId
    ? sharedCategory?.name
    : category?.name;
  const validName = !nameRequired || (categoryName.trim().length > 0 &&
    (!nameCollision || categoryName.trim() !== collidingCategoryName));
  const choose = (choice: "local" | "shared") => onResolve({
    conflictId: conflict.id, version: conflict.version, choice,
    ...(choice === "local" && nameRequired ? { categoryName: categoryName.trim() } : {}),
  });
  return (
    <Paper withBorder p="md">
      <Stack gap="sm">
        <Text fw="var(--norea-weight-bold)">{userStateEntityLabel(conflict.entity, t)}{conflict.categoryName ? <> · <UserCategoryName name={conflict.categoryName} /></> : null}</Text>
        <Text size="sm">{reasonLabel(conflict.reason, false, t)}</Text>
        <SimpleGrid cols={{ base: 1, sm: 2 }}>
          <ConflictValue label={t("userState.local")} entity={conflict.entity} value={conflict.local} />
          <ConflictValue label={t("userState.shared")} entity={conflict.shared?.entity ?? conflict.entity}
            value={conflict.shared?.value ?? null} deviceName={conflict.shared?.deviceName} />
        </SimpleGrid>
        {nameRequired ? <TextInput classNames={{ input: "norea-user-category-name" }} label={t("userState.categoryName")} value={categoryName} disabled={busy}
          description={nameCollision ? t("userState.categoryNameHint") : undefined} maxLength={200}
          onChange={event => setCategoryName(event.currentTarget.value)} /> : null}
        {restoringCategory && conflict.entity.kind === "membership" ? (
          <Text size="sm">{t("userState.restoreCategoryMembershipDescription")}</Text>
        ) : null}
        <Group gap="sm">
          <Button styles={multilineButtonStyles} disabled={busy || !validName} onClick={() => choose("local")}>
            {t(restoringCategory ? conflict.entity.kind === "membership" ? "userState.restoreCategoryMembership" : "userState.restoreCategory" : "userState.keepLocal")}
          </Button>
          <Button styles={multilineButtonStyles} variant="default" disabled={busy} onClick={() => choose("shared")}>
            {t(restoringCategory ? "userState.acceptDeletion" : "userState.useShared")}
          </Button>
        </Group>
      </Stack>
    </Paper>
  );
}

/** A user-state failure as one plain sentence; the raw error stays one tap away for reports. */
function UserStateErrorLine({ error }: { error: string }) {
  const { t } = useTranslation();
  const [showRaw, setShowRaw] = useState(false);
  return (
    <>
      {t(userStateErrorKey(error))}
      <button aria-expanded={showRaw} className="norea-settings-form-error-details" type="button"
        onClick={() => setShowRaw(!showRaw)}>{t("common.details")}</button>
      <Text className="norea-settings-form-error-raw" hidden={!showRaw} size="sm">{error}</Text>
    </>
  );
}

export function ReadingStateSettings({ serverUrl }: { serverUrl: string }) {
  const { locale, t } = useTranslation();
  const deviceName = useContentSyncStore(state => state.deviceName);
  const enabled = useUserStateStore(state => state.enabledByServer[serverUrl] === true);
  const runtime = useUserStateStore(state => state.runtimeByServer[serverUrl] ?? USER_STATE_IDLE_RUNTIME);
  const retentionConfig = useUserStateStore(state => state.retentionByServer?.[serverUrl] ?? DEFAULT_RETENTION_CONFIG);
  const setEnabled = useUserStateStore(state => state.setEnabled);
  const setRetention = useUserStateStore(state => state.setRetention);
  const defaultName = useQuery({
    queryKey: DEFAULT_DEVICE_NAME_QUERY_KEY, queryFn: getDefaultDeviceName,
    staleTime: Infinity, meta: { errorPresentation: "inline" },
  });
  const status = useQuery({
    queryKey: ["user-state", "status", serverUrl], queryFn: getUserStateStatus,
    retry: false,
    meta: { errorPresentation: "inline" },
  });
  const [busy, setBusy] = useState(false);
  const [showStatus, setShowStatus] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const action = useRef(false);
  const working = busy || runtime.phase === "syncing";
  useEffect(() => { if (serverUrl) void status.refetch({ cancelRefetch: false }); }, [serverUrl, runtime.revision, status.refetch]);
  useEffect(() => {
    if (!serverUrl) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;
    let refetching = false;
    let pending = false;
    const triggerRefetch = () => {
      if (disposed) return;
      if (refetching) {
        pending = true;
        return;
      }
      refetching = true;
      pending = false;
      void Promise.resolve(status.refetch({ cancelRefetch: false })).finally(() => {
        refetching = false;
        if (pending && !disposed) {
          pending = false;
          schedule();
        }
      });
    };
    const schedule = () => {
      if (disposed) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        triggerRefetch();
      }, 300);
    };
    const focus = () => { triggerRefetch(); };
    const unsubscribe = subscribeUserStateLedgerChanges(schedule);
    const unsubscribeLifecycle = subscribeAppLifecycle((active) => {
      if (active) focus();
    });
    window.addEventListener("focus", focus);
    return () => {
      disposed = true;
      clearTimeout(timer);
      unsubscribe();
      unsubscribeLifecycle();
      window.removeEventListener("focus", focus);
    };
  }, [serverUrl, status.refetch]);

  async function run(operation: () => Promise<void>) {
    if (action.current) return;
    action.current = true;
    setBusy(true); setActionError(null);
    clearBackgroundSyncFailure("userState", serverUrl, { force: true });
    try {
      await operation();
    } catch (cause) {
      setActionError(cause instanceof ContentServerError && cause.status === 403 ? t("contentSync.blocked") : describeError(cause));
    } finally {
      action.current = false; setBusy(false);
      await status.refetch();
    }
  }

  const data = status.data;
  const pausedAfterRestore = data?.pausedAfterRestore === true;
  const epochMismatch = data?.epochMismatch ?? null;
  const blockedMessage = t("contentSync.blocked");
  const effectiveBlocked =
    actionError === blockedMessage ||
    (!actionError && (
      runtime.error
        ? runtime.blocked === true
        : runtime.backgroundError
          ? runtime.backgroundBlocked === true
          : false
    ));
  const rawError =
    actionError && actionError !== blockedMessage
      ? actionError
      : runtime.error || runtime.backgroundError || (status.error ? describeError(status.error) : null);
  const error = effectiveBlocked
    ? blockedMessage
    : rawError
      ? <UserStateErrorLine error={rawError} />
      : null;
  const lastSuccess = data?.lastSuccessAt ? t("userState.lastSuccess", {
    time: formatDateTimeForLocale(locale, data.lastSuccessAt),
  }) : null;
  const recoveryStatus = pausedAfterRestore ? t("userState.restorePaused") : epochMismatch ? t("userState.epochMismatchTitle") : null;
  const syncStatus = recoveryStatus ?? (working ? t("userState.syncing") : lastSuccess ?? t("userState.never"));
  const compactSyncStatus = error ? t("tasks.status.failed")
    : recoveryStatus ?? (working ? t("contentSync.status.syncing") : lastSuccess ?? t("contentSync.status.never"));
  const counts = data ? t("userState.counts", { pending: data.pending, conflicts: data.conflicts.length }) : null;
  const projectionCounts = data ? t("userState.projectionCounts", {
    pending: data.projectionPending ?? 0, failed: data.projectionFailed ?? 0,
  }) : null;
  const statusSummary = recoveryStatus ?? (status.error ? t("tasks.status.failed")
    : data?.projectionFailed && !data.conflicts.length ? projectionCounts : counts) ?? t("common.loading");
  return (
    <SettingsSection title={t("userState.title")} description={t("userState.description")}>
      <SettingsFieldRow label={t("userState.workspace")} description={t("userState.workspaceScope")}
        compactStatus={t(data?.workspaceId && serverUrl ? "contentSync.status.connected" : "contentSync.status.disconnected")}
        status={!serverUrl ? t("userState.serverRequired") : data?.workspaceId ? t("userState.connected") : t("userState.notConnected")}>
        <Text size="sm" style={{ overflowWrap: "anywhere" }}>{serverUrl}</Text>
      </SettingsFieldRow>
      <SettingsFieldRow label={t("userState.thisDevice")}>
        <Text size="sm">{deviceName || defaultName.data || t("common.loading")}</Text>
      </SettingsFieldRow>
      <SettingsFieldRow label={t("userState.automatic")} description={t("userState.automaticDescription")}>
        <Switch checked={enabled} disabled={!serverUrl || pausedAfterRestore} aria-label={t("userState.automatic")}
          onChange={event => setEnabled(serverUrl, event.currentTarget.checked)} />
      </SettingsFieldRow>
      <SettingsFieldRow label={t("userState.syncNow")} description={t(pausedAfterRestore ? "userState.restorePausedDescription" : "userState.offDescription")}
        compactStatus={compactSyncStatus} error={error} status={syncStatus}>
        <SettingsInlineControls compact>
          <Button variant="default" loading={working} disabled={!serverUrl || working || pausedAfterRestore || Boolean(epochMismatch)}
            onClick={() => { void run(synchronizeUserState); }}>{t("contentSync.syncNow")}</Button>
        </SettingsInlineControls>
      </SettingsFieldRow>
      <SettingsFieldRow label={t("userState.status")} compactStatus={statusSummary}>
        <IconButton label={t("settings.row.moreInfo", { label: t("userState.status") })} size="lg" disabled={!data && !error}
          aria-haspopup="dialog" aria-expanded={showStatus} onClick={() => setShowStatus(true)}><ChevronRightIcon /></IconButton>
      </SettingsFieldRow>
      <ResponsiveSheet title={t("userState.status")} opened={showStatus} onClose={() => setShowStatus(false)}>
        <Stack gap="sm">
          {pausedAfterRestore ? (
            <Paper withBorder p="md" role="status">
              <Stack gap="sm">
                <Text fw="var(--norea-weight-bold)">{t("userState.restorePaused")}</Text>
                <Text size="sm">{t("userState.restorePausedDescription")}</Text>
                <Text size="sm">{t("userState.restoreMergeDescription")}</Text>
                <Text size="sm">{t("userState.restoreOverwriteDescription")}</Text>
                <Text size="sm">{t("userState.restoreSnapshotDescription")}</Text>
                <Button styles={multilineButtonStyles} leftSection={<ConnectIcon />} variant="default" loading={working} disabled={!serverUrl || working}
                  onClick={() => { void run(resumeUserStateAfterRestore); }}>
                  {t("userState.reconnectAfterRestore")}
                </Button>
              </Stack>
            </Paper>
          ) : null}
          {epochMismatch ? (
            <Paper withBorder p="md" role="status">
              <Stack gap="sm">
                <Text fw="var(--norea-weight-bold)">{t("userState.epochMismatchTitle")}</Text>
                <Text size="sm">{t("userState.epochMismatchDescription")}</Text>
                <Text size="sm">{t("userState.epochMismatchReseedDescription")}</Text>
                <Text size="sm">{t("userState.epochMismatchFreshDescription")}</Text>
                <Group gap="sm">
                  <Button styles={multilineButtonStyles} leftSection={<UploadIcon />} variant="default" loading={working}
                    disabled={!serverUrl || working || pausedAfterRestore}
                    onClick={() => { void run(() => rebindUserStateWorkspace("reseed")); }}>
                    {t("userState.epochMismatchReseed")}
                  </Button>
                  <Button styles={multilineButtonStyles} leftSection={<ConnectIcon />} variant="default" loading={working}
                    disabled={!serverUrl || working || pausedAfterRestore}
                    onClick={() => { void run(() => rebindUserStateWorkspace("start_fresh")); }}>
                    {t("userState.epochMismatchFresh")}
                  </Button>
                </Group>
              </Stack>
            </Paper>
          ) : null}
          {error ? <Text component="div" size="sm" c="danger" role="alert" style={{ overflowWrap: "anywhere" }}>{error}</Text> : null}
          {data ? (
            <>
              <Text size="sm" role="status">{counts}</Text>
              <Text size="sm" c={data.projectionFailed ? "danger" : "dimmed"}>
                {projectionCounts}
              </Text>
              {data.seedCutoffAt != null ? (
                <Text size="sm" c="dimmed">
                  {t("userState.retentionCutoffStatus", {
                    date: formatDateTimeForLocale(locale, data.seedCutoffAt),
                  })}
                </Text>
              ) : null}
              {data.conflicts.length ? <Text size="sm">{t("userState.conflictsDescription")}</Text> : null}
              {data.conflicts.map(conflict => (
                <UserStateConflictCard key={conflict.id + ":" + conflict.version} conflict={conflict} busy={working || pausedAfterRestore}
                  onResolve={input => { void run(() => resolveUserStateConflict(input)); }} />
              ))}
            </>
          ) : null}
        </Stack>
      </ResponsiveSheet>
      <SettingsAdvancedGroup>
        <SettingsFieldRow label={t("userState.retentionPruneNonLibrary")} description={t("userState.retentionPruneNonLibraryDescription")}>
          <Switch checked={retentionConfig.pruneNonLibraryEnabled} disabled={!serverUrl || pausedAfterRestore}
            aria-label={t("userState.retentionPruneNonLibrary")}
            onChange={event => setRetention?.(serverUrl, { pruneNonLibraryEnabled: event.currentTarget.checked })} />
        </SettingsFieldRow>
        {retentionConfig.pruneNonLibraryEnabled ? (
          <SettingsFieldRow label={t("userState.retentionPruneNonLibraryDays")}>
            <NumberInput aria-label={t("userState.retentionPruneNonLibraryDays")} value={retentionConfig.pruneNonLibraryDays}
              min={1} max={3650} allowDecimal={false} allowNegative={false} disabled={!serverUrl || pausedAfterRestore}
              onChange={value => { if (typeof value === "number") setRetention?.(serverUrl, { pruneNonLibraryDays: value }); }} />
          </SettingsFieldRow>
        ) : null}
        <SettingsFieldRow label={t("userState.retentionStripTimestamps")} description={t("userState.retentionStripTimestampsDescription")}>
          <Switch checked={retentionConfig.stripTimestampsEnabled} disabled={!serverUrl || pausedAfterRestore}
            aria-label={t("userState.retentionStripTimestamps")}
            onChange={event => setRetention?.(serverUrl, { stripTimestampsEnabled: event.currentTarget.checked })} />
        </SettingsFieldRow>
        {retentionConfig.stripTimestampsEnabled ? (
          <SettingsFieldRow label={t("userState.retentionStripTimestampsDays")}>
            <NumberInput aria-label={t("userState.retentionStripTimestampsDays")} value={retentionConfig.stripTimestampsDays}
              min={1} max={3650} allowDecimal={false} allowNegative={false} disabled={!serverUrl || pausedAfterRestore}
              onChange={value => { if (typeof value === "number") setRetention?.(serverUrl, { stripTimestampsDays: value }); }} />
          </SettingsFieldRow>
        ) : null}
      </SettingsAdvancedGroup>
    </SettingsSection>
  );
}
