import { Button, NumberInput, Select, Stack, Switch } from "@mantine/core";
import { useEffect } from "react";
import { ConsoleChip } from "../ConsolePrimitives";
import {
  SettingsFieldRow,
  SettingsInlineControls,
  SettingsSection,
} from "../SettingsPrimitives";
import { IconButton } from "../IconButton";
import { useConfirm } from "../ui/ConfirmDialog";
import { CloseIcon, DownloadIcon, RefreshIcon, TrashIcon } from "../ui/icons";
import { describeError } from "../../lib/errors";
import { useTaskSnapshot } from "../../lib/tasks/hooks";
import { enqueueMainTask } from "../../lib/tasks/main-tasks";
import { taskScheduler } from "../../lib/tasks/scheduler";
import {
  checkForDevUpdate,
  downloadDevUpdate,
  initializeDevUpdates,
  installReadyDevUpdate,
} from "../../lib/updates/dev-update-service";
import { clearWebViewCache } from "../../lib/webview-cache";
import {
  formatDateTimeForLocale,
  useTranslation,
  type AppLocale,
  type TranslationKey,
} from "../../i18n";
import { useBrowseStore } from "../../store/browse";
import { useDevUpdatesStore } from "../../store/dev-updates";
import { LOG_LEVELS, type LogLevel, useLoggingStore } from "../../store/logging";
import type { SettingsBusyProps } from "./settings-busy";
import {
  showSettingsLoadingToast,
  showSettingsToast,
  updateSettingsToast,
} from "./settings-toast";
import {
  canInstallUpdate,
  updateStatusLabel,
  updateStatusMessage,
} from "./use-app-updates";

const LOG_LEVEL_LABEL_KEYS: Record<LogLevel, TranslationKey> = {
  trace: "settings.about.logLevel.trace",
  debug: "settings.about.logLevel.debug",
  info: "settings.about.logLevel.info",
  warn: "settings.about.logLevel.warn",
  error: "settings.about.logLevel.error",
  off: "settings.about.logLevel.off",
};

export function logLevelLabelKey(level: LogLevel): TranslationKey {
  return LOG_LEVEL_LABEL_KEYS[level];
}

function formatOptionalBuildTime(
  locale: AppLocale,
  buildTime: string | null | undefined,
): string {
  if (!buildTime) return "";
  const timestamp = Date.parse(buildTime);
  return Number.isFinite(timestamp)
    ? formatDateTimeForLocale(locale, timestamp)
    : buildTime;
}

export function DeveloperSection({ busyAction, isBusy, onBusyChange }: SettingsBusyProps) {
  const { locale, t } = useTranslation();
  const confirm = useConfirm();
  const buildInfo = useDevUpdatesStore((state) => state.buildInfo);
  const candidate = useDevUpdatesStore((state) => state.latestCandidate);
  const stagedUpdate = useDevUpdatesStore((state) => state.stagedUpdate);
  const checking = useDevUpdatesStore((state) => state.checking);
  const installing = useDevUpdatesStore((state) => state.installing);
  const autoTrackAndDownload = useDevUpdatesStore(
    (state) => state.autoTrackAndDownload,
  );
  const setAutoTrackAndDownload = useDevUpdatesStore(
    (state) => state.setAutoTrackAndDownload,
  );
  const taskSnapshot = useTaskSnapshot();
  const activeDownloadTask =
    taskSnapshot.records.find(
      (task) =>
        task.kind === "app.downloadDevUpdate" &&
        (task.status === "running" || task.status === "queued"),
    ) ?? null;
  const logLevel = useLoggingStore((state) => state.logLevel);
  const setLogLevel = useLoggingStore((state) => state.setLogLevel);
  const sourceRequestTimeoutSeconds = useBrowseStore(
    (s) => s.sourceRequestTimeoutSeconds,
  );
  const setSourceRequestTimeoutSeconds = useBrowseStore(
    (s) => s.setSourceRequestTimeoutSeconds,
  );
  const buildTime = formatOptionalBuildTime(locale, buildInfo?.buildTime);

  useEffect(() => {
    let cancelled = false;
    initializeDevUpdates().catch((error: unknown) => {
      if (!cancelled) {
        showSettingsToast(
          "danger",
          t("settings.about.build.title"),
          t("settings.about.buildInfoFailed", {
            error: describeError(error),
          }),
        );
      }
    });
    return () => {
      cancelled = true;
    };
  }, [t]);

  async function handleCheckDevUpdate(): Promise<void> {
    if (!buildInfo) return;
    const toastId = "settings:update:dev:check";
    const title = t("settings.about.devUpdate.label");
    showSettingsLoadingToast(
      toastId,
      title,
      t("settings.about.update.checkingDev"),
    );
    try {
      const next = await checkForDevUpdate({ manual: true });
      if (next) {
        updateSettingsToast(toastId, "ok", title, updateStatusMessage(t, next));
      }
    } catch (error) {
      updateSettingsToast(
        toastId,
        "danger",
        title,
        t("settings.about.update.checkFailed", {
          error: describeError(error),
        }),
      );
    }
  }

  function handleDownloadCandidate(): void {
    if (!candidate || !canInstallUpdate(candidate)) return;
    const title = t("settings.about.devUpdate.label");
    const handle = downloadDevUpdate(candidate, { automatic: false });
    showSettingsToast(
      "ok",
      title,
      t("settings.about.devUpdate.downloadQueued", {
        name: candidate.displayName,
      }),
    );
    void handle.promise.catch(() => undefined);
  }

  async function handleInstallStaged(): Promise<void> {
    if (!stagedUpdate || installing) return;
    const title = t("settings.about.update.install");
    try {
      const path = await installReadyDevUpdate();
      showSettingsToast(
        "ok",
        title,
        t("settings.about.update.installerOpened", { path }),
      );
    } catch (error) {
      showSettingsToast(
        "danger",
        title,
        t("settings.about.update.installFailed", {
          error: describeError(error),
        }),
      );
    }
  }

  function handleToggleAutoTrack(enabled: boolean): void {
    setAutoTrackAndDownload(enabled);
    if (!enabled) return;
    void checkForDevUpdate({ autoDownload: true, manual: false }).catch(
      (error: unknown) => {
        console.warn("[settings:developer] automatic dev update check failed", error);
      },
    );
  }

  const downloadPercent =
    activeDownloadTask?.progress?.total && activeDownloadTask.progress.total > 0
      ? Math.max(
          0,
          Math.min(
            100,
            Math.round(
              (activeDownloadTask.progress.current /
                activeDownloadTask.progress.total) *
                100,
            ),
          ),
        )
      : null;

  const stagedMatchesCandidate = Boolean(
    stagedUpdate &&
      candidate &&
      stagedUpdate.sha256.toLowerCase() === candidate.integrity.sha256.toLowerCase(),
  );

  const devStatusChip = activeDownloadTask
    ? downloadPercent !== null
      ? t("settings.about.devUpdate.downloading", { percent: downloadPercent })
      : t("settings.about.devUpdate.downloadingQueued")
    : stagedUpdate && (!candidate || stagedMatchesCandidate || candidate.status === "current")
      ? t("settings.about.devUpdate.ready", { name: stagedUpdate.displayName })
      : candidate
        ? updateStatusLabel(t, candidate)
        : null;

  const canQueueDownload = Boolean(
    !activeDownloadTask &&
      candidate &&
      canInstallUpdate(candidate) &&
      !stagedMatchesCandidate,
  );

  async function handleClearWebViewCache(): Promise<void> {
    const kind = "maintenance.clearWebViewCache";
    const title = t("settings.data.webViewCache.button");
    const confirmed = await confirm({
      title,
      message: t("settings.data.webViewCache.warning"),
      confirmLabel: title,
    });
    if (!confirmed) return;
    onBusyChange(kind);
    showSettingsLoadingToast(
      kind,
      title,
      t("settings.data.webViewCache.busy"),
    );
    try {
      await enqueueMainTask({
        kind,
        title,
        run: async () => {
          await clearWebViewCache();
          updateSettingsToast(
            kind,
            "ok",
            title,
            t("settings.data.webViewCache.done"),
          );
        },
      }).promise;
    } catch (error) {
      updateSettingsToast(
        kind,
        "danger",
        title,
        t("settings.data.maintenanceFailed", {
          error: describeError(error),
        }),
      );
    } finally {
      onBusyChange(null);
    }
  }

  return (
    <Stack gap="md">
      <SettingsSection title={t("settings.about.build.title")}>
        <SettingsFieldRow
          label={t("settings.about.buildTime.label")}
          description={t("settings.about.buildTime.description")}
        >
          {buildTime ? <ConsoleChip>{buildTime}</ConsoleChip> : null}
        </SettingsFieldRow>
        <SettingsFieldRow
          label={t("settings.about.platform.label")}
          description={t("settings.about.platform.description")}
        >
          {buildInfo?.platform ? <ConsoleChip>{buildInfo.platform}</ConsoleChip> : null}
        </SettingsFieldRow>
        <SettingsFieldRow
          label={t("settings.about.buildChannel.label")}
          description={t("settings.about.buildChannel.description")}
        >
          {buildInfo ? (
            <ConsoleChip>
              {buildInfo.buildChannel ?? t("settings.about.version.localBuild")}
            </ConsoleChip>
          ) : null}
        </SettingsFieldRow>
        <SettingsFieldRow
          label={t("settings.about.devUpdate.label")}
          description={t("settings.about.devUpdate.description")}
        >
          <SettingsInlineControls>
            {devStatusChip ? <ConsoleChip>{devStatusChip}</ConsoleChip> : null}
            <IconButton
              label={t("settings.about.update.check")}
              size="lg"
              loading={checking}
              disabled={!buildInfo || checking}
              onClick={() => {
                void handleCheckDevUpdate();
              }}
            >
              <RefreshIcon />
            </IconButton>
            {activeDownloadTask ? (
              <IconButton
                label={t("common.cancel")}
                size="lg"
                tone="danger"
                onClick={() => {
                  taskScheduler.cancel(activeDownloadTask.id);
                }}
              >
                <CloseIcon />
              </IconButton>
            ) : canQueueDownload ? (
              <IconButton
                label={t("settings.about.devUpdate.download")}
                size="lg"
                disabled={checking || installing}
                onClick={handleDownloadCandidate}
              >
                <DownloadIcon />
              </IconButton>
            ) : null}
            {stagedUpdate ? (
              <Button
                size="xs"
                variant="filled"
                loading={installing}
                onClick={() => {
                  void handleInstallStaged();
                }}
              >
                {t("settings.about.update.installAction")}
              </Button>
            ) : null}
          </SettingsInlineControls>
        </SettingsFieldRow>
        <SettingsFieldRow
          label={t("settings.about.devAutoDownload.label")}
          description={t("settings.about.devAutoDownload.description")}
        >
          <Switch
            checked={autoTrackAndDownload}
            onChange={(event) => handleToggleAutoTrack(event.currentTarget.checked)}
          />
        </SettingsFieldRow>
      </SettingsSection>

      <SettingsSection title={t("settings.about.diagnostics.title")}>
        <SettingsFieldRow
          label={t("settings.about.logLevel.label")}
          description={t("settings.about.logLevel.description")}
        >
          <Select
            allowDeselect={false}
            data={LOG_LEVELS.map((level) => ({
              value: level,
              label: t(LOG_LEVEL_LABEL_KEYS[level]),
            }))}
            value={logLevel}
            onChange={setLogLevel}
          />
        </SettingsFieldRow>
        <SettingsFieldRow
          label={t("settings.data.webViewCache.label")}
          description={t("settings.data.webViewCache.description")}
        >
          <IconButton
            label={t("settings.data.webViewCache.button")}
            size="lg"
            tone="danger"
            disabled={isBusy}
            loading={busyAction === "maintenance.clearWebViewCache"}
            onClick={() => {
              void handleClearWebViewCache();
            }}
          >
            <TrashIcon />
          </IconButton>
        </SettingsFieldRow>
      </SettingsSection>

      <SettingsSection title={t("settings.data.network.title")}>
        <SettingsFieldRow
          label={t("browseSettings.sourceRequestTimeout")}
          description={t("browseSettings.sourceRequestTimeout.description")}
        >
          <NumberInput
            value={sourceRequestTimeoutSeconds}
            min={5}
            max={120}
            step={5}
            clampBehavior="strict"
            suffix={t("common.secondsInputSuffix")}
            onChange={(value) => {
              if (typeof value === "number") {
                setSourceRequestTimeoutSeconds(value);
              }
            }}
          />
        </SettingsFieldRow>
      </SettingsSection>
    </Stack>
  );
}
