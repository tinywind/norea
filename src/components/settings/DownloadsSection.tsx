import { useEffect, useState } from "react";
import { NumberInput, Select, Stack, Switch } from "@mantine/core";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { ChapterCleanupPanel } from "../ChapterCleanupPanel";
import { AllFilesAccessSetting } from "./AllFilesAccessSetting";
import { BatteryOptimizationSetting } from "./BatteryOptimizationSetting";
import { useConfirm } from "../ui/ConfirmDialog";
import { StorageRecoveryBanner } from "../runtime/StorageRecovery";
import {
  SettingsAdvancedGroup,
  SettingsFieldRow,
  SettingsSection,
} from "../SettingsPrimitives";
import { IconButton } from "../IconButton";
import { CleanupIcon, FolderIcon, RescanIcon } from "../ui/icons";
import { startWorkMetadataRecovery } from "../../db/client";
import {
  getChapterMediaStorageRoot,
  selectChapterMediaStorageRoot,
} from "../../lib/chapter-media/storage-root";
import { restartChapterContentStorageMirrorSweep } from "../../lib/chapter-content/storage";
import { describeError } from "../../lib/errors";
import { isAndroidRuntime } from "../../lib/tauri-runtime";
import { useTranslation } from "../../i18n";
import { useBrowseStore } from "../../store/browse";
import { useContentSyncStore } from "../../store/content-sync";
import { useStorageRecoveryStore } from "../../store/storage-recovery";
import {
  AUTOMATIC_ACTIVE_WINDOW_CHOICES,
  FINISHED_CHAPTER_KEEP_CHOICES,
  type AutomaticActiveWindowChoice,
  type FinishedChapterKeepChoice,
  useDownloadGoalSettingsStore,
} from "../../store/download-goals";
import { showSettingsToast } from "./settings-toast";
import { NovelDownloadGoalSettings } from "./NovelDownloadGoalSettings";
import { DownloadGoalChoices } from "./DownloadGoalChoices";
import { DownloadRecoverySettings } from "./DownloadRecoverySettings";

export const CHAPTER_MEDIA_STORAGE_ROOT_QUERY_KEY = [
  "settings",
  "chapter-media-storage-root",
] as const;

const ANDROID_TREE_DOCUMENT = /^content:\/\/[^/]+\/tree\/([^/]+)/;
const ANDROID_PRIMARY_FS_PREFIX = "/storage/emulated/0";
const ANDROID_REMOVABLE_FS_PATTERN =
  /^\/storage\/([0-9A-Fa-f]{4}-[0-9A-Fa-f]{4})(?:\/(.*))?$/;
const TRAILING_SLASHES_PATTERN = /\/+$/;

/**
 * A storage folder as people read it. Android storage roots may be a resolved
 * `/storage/emulated/0/...` path or a legacy `content://…/tree/primary%3A...`
 * URI; both show as the volume and path, with the built-in volume named
 * "Internal storage".
 */
export function formatStorageFolder(root: string, internalStorageLabel: string): string {
  if (root === ANDROID_PRIMARY_FS_PREFIX || root === `${ANDROID_PRIMARY_FS_PREFIX}/`) {
    return internalStorageLabel;
  }
  if (root.startsWith(`${ANDROID_PRIMARY_FS_PREFIX}/`)) {
    const rel = root.slice(ANDROID_PRIMARY_FS_PREFIX.length + 1).replace(TRAILING_SLASHES_PATTERN, "");
    return rel ? `${internalStorageLabel}/${rel}` : internalStorageLabel;
  }
  const removable = ANDROID_REMOVABLE_FS_PATTERN.exec(root);
  if (removable) {
    const volume = removable[1]!;
    const rel = (removable[2] ?? "").replace(TRAILING_SLASHES_PATTERN, "");
    return rel ? `${volume}/${rel}` : volume;
  }
  const treeId = ANDROID_TREE_DOCUMENT.exec(root)?.[1];
  if (!treeId) return root;
  let documentId: string;
  try {
    documentId = decodeURIComponent(treeId);
  } catch {
    return root;
  }
  const separator = documentId.indexOf(":");
  const volume = separator < 0 ? documentId : documentId.slice(0, separator);
  const path = separator < 0 ? "" : documentId.slice(separator + 1);
  const volumeLabel = volume === "primary" ? internalStorageLabel : volume;
  return path ? `${volumeLabel}/${path}` : volumeLabel;
}

export function reconcileChapterStorage(queryClient: QueryClient): void {
  restartChapterContentStorageMirrorSweep({
    onComplete: () => {
      void queryClient.invalidateQueries({ queryKey: ["chapter"] });
      void queryClient.invalidateQueries({ queryKey: ["download-cache"] });
      void queryClient.invalidateQueries({ queryKey: ["novel"] });
    },
  });
}

/**
 * Lets the user pick the storage folder and refreshes what depends on it.
 * Resolves the chosen root, or null when the picker was dismissed.
 */
export async function chooseStorageFolder(queryClient: QueryClient): Promise<string | null> {
  const root = await selectChapterMediaStorageRoot();
  if (!root) return null;
  queryClient.setQueryData(CHAPTER_MEDIA_STORAGE_ROOT_QUERY_KEY, root);
  reconcileChapterStorage(queryClient);
  void queryClient.invalidateQueries({ queryKey: ["novel"] });
  void queryClient.invalidateQueries({ queryKey: ["category"] });
  return root;
}

function MediaStorageSettings({ isBusy }: { isBusy: boolean }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const recoveryStatus = useStorageRecoveryStore((state) => state.status);
  const [mediaStorageRoot, setMediaStorageRoot] = useState<string | null>(null);
  const [mediaStorageBusy, setMediaStorageBusy] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    void getChapterMediaStorageRoot()
      .then((root) => {
        setMediaStorageRoot(root);
        setLoadError(null);
      })
      .catch((error: unknown) => {
        setLoadError(
          t("settings.data.mediaStorage.loadFailed", {
            error: describeError(error),
          }),
        );
      });
  }, [t]);

  async function chooseMediaStorageRoot(): Promise<void> {
    setMediaStorageBusy(true);
    try {
      const root = await chooseStorageFolder(queryClient);
      if (root) {
        setMediaStorageRoot(root);
        setLoadError(null);
        showSettingsToast("ok", t("settings.toast.saved"));
      }
    } catch (error) {
      showSettingsToast(
        "danger",
        t("settings.data.mediaStorage.selectFailed", {
          error: describeError(error),
        }),
      );
    } finally {
      setMediaStorageBusy(false);
    }
  }

  return (
    <SettingsSection title={t("settings.data.mediaStorage.title")}>
      <StorageRecoveryBanner />
      <div className="norea-media-storage-folder">
        <SettingsFieldRow
          label={t("settings.data.mediaStorage.folder.label")}
          description={[
            isAndroidRuntime()
              ? t("settings.data.mediaStorage.folder.androidDefaultDescription")
              : t("settings.data.mediaStorage.folder.description"),
            isAndroidRuntime()
              ? t("settings.data.mediaStorage.change.androidDefaultDescription")
              : t("settings.data.mediaStorage.change.description"),
          ].join(" ")}
          status={mediaStorageRoot
            ? formatStorageFolder(mediaStorageRoot, t("settings.data.mediaStorage.folder.internal"))
            : t("settings.data.mediaStorage.folder.empty")}
          error={loadError}
        >
          <IconButton
            label={isAndroidRuntime()
              ? t("storageSetup.selectExternalFolder")
              : t("storageSetup.selectFolder")}
            size="lg"
            loading={mediaStorageBusy}
            disabled={mediaStorageBusy || isBusy}
            onClick={() => {
              void chooseMediaStorageRoot();
            }}
          >
            <FolderIcon />
          </IconButton>
        </SettingsFieldRow>
      </div>
      <SettingsFieldRow
        label={t("settings.data.mediaStorage.rebuildIndex.label")}
        description={t("settings.data.mediaStorage.rebuildIndex.description")}
      >
        <IconButton
          label={t("settings.data.mediaStorage.rebuildIndex.button")}
          size="lg"
          loading={recoveryStatus === "scanning"}
          disabled={
            isBusy ||
            mediaStorageBusy ||
            !mediaStorageRoot ||
            recoveryStatus === "scanning"
          }
          onClick={() => {
            startWorkMetadataRecovery(true);
          }}
        >
          <RescanIcon />
        </IconButton>
      </SettingsFieldRow>
      <AllFilesAccessSetting />
    </SettingsSection>
  );
}

function FinishedChapterCleanupRow() {
  const { t } = useTranslation();
  const confirm = useConfirm();
  const keep = useDownloadGoalSettingsStore((state) => state.finishedChapterKeep);
  const withoutServer = useDownloadGoalSettingsStore((state) => state.finishedCleanupWithoutServer);
  const automaticGoal = useDownloadGoalSettingsStore((state) => state.automaticGoal);
  const hasServer = useContentSyncStore((state) => Boolean(state.serverUrl));

  async function choose(next: FinishedChapterKeepChoice): Promise<void> {
    const { setFinishedChapterCleanup } = useDownloadGoalSettingsStore.getState();
    if (next === "off" || hasServer || withoutServer) {
      setFinishedChapterCleanup(next, withoutServer);
      return;
    }
    const accepted = await confirm({
      title: t("settings.downloads.finishedCleanup.noServer.title"),
      message: t("settings.downloads.finishedCleanup.noServer.message"),
      confirmLabel: t("settings.downloads.finishedCleanup.noServer.confirm"),
      cancelLabel: t("common.cancel"),
      danger: true,
    });
    if (accepted) setFinishedChapterCleanup(next, true);
  }

  return (
    <SettingsFieldRow
      label={t("settings.downloads.finishedCleanup.label")}
      description={t(hasServer
        ? "settings.downloads.finishedCleanup.serverDescription"
        : "settings.downloads.finishedCleanup.description")}
      status={automaticGoal.kind === "entire" && keep !== "off"
        ? t("settings.downloads.finishedCleanup.entireGoalNotice")
        : null}
    >
      <Select
        allowDeselect={false}
        data={FINISHED_CHAPTER_KEEP_CHOICES.map((choice) => ({
          value: String(choice),
          label: choice === "off"
            ? t("settings.downloads.finishedCleanup.off")
            : choice === 0
              ? t("settings.downloads.finishedCleanup.keepZero")
              : t("settings.downloads.finishedCleanup.keep", { count: choice }),
        }))}
        value={String(keep)}
        onChange={(value) => {
          if (value !== null) {
            void choose(value === "off" ? "off" : (Number(value) as FinishedChapterKeepChoice));
          }
        }}
      />
    </SettingsFieldRow>
  );
}

export function DownloadsSection({ isBusy }: { isBusy: boolean }) {
  const { t } = useTranslation();
  const [cleanupOpened, setCleanupOpened] = useState(false);
  const sourceWorkConcurrency = useBrowseStore((s) => s.sourceWorkConcurrency);
  const setSourceWorkConcurrency = useBrowseStore(
    (s) => s.setSourceWorkConcurrency,
  );
  const chapterDownloadCooldownSeconds = useBrowseStore(
    (s) => s.chapterDownloadCooldownSeconds,
  );
  const setChapterDownloadCooldownSeconds = useBrowseStore(
    (s) => s.setChapterDownloadCooldownSeconds,
  );
  const goalSettings = useDownloadGoalSettingsStore();

  return (
    <Stack gap="md">
      <MediaStorageSettings isBusy={isBusy} />

      <SettingsSection title={t("browseSettings.group.downloads")}>
        <SettingsFieldRow
          label={t("settings.downloads.automaticGoal.label")}
          description={t("settings.downloads.automaticGoal.description")}
          layout="stacked"
        >
          <DownloadGoalChoices current={goalSettings.automaticGoal} disabled={isBusy}
            onChoose={goalSettings.setAutomaticGoal} />
        </SettingsFieldRow>
        <SettingsFieldRow
          label={t("settings.downloads.automaticActiveWindow.label")}
          description={t("settings.downloads.automaticActiveWindow.description")}
        >
          <Select
            allowDeselect={false}
            disabled={isBusy || goalSettings.automaticGoal.kind === "none"}
            data={AUTOMATIC_ACTIVE_WINDOW_CHOICES.map((choice) => ({
              value: String(choice),
              label: choice === "unlimited"
                ? t("settings.downloads.automaticActiveWindow.unlimited")
                : t("settings.downloads.automaticActiveWindow.days", { days: choice }),
            }))}
            value={String(goalSettings.automaticActiveWindow)}
            onChange={(value) => {
              if (value !== null) {
                goalSettings.setAutomaticActiveWindow(
                  value === "unlimited"
                    ? "unlimited"
                    : (Number(value) as AutomaticActiveWindowChoice),
                );
              }
            }}
          />
        </SettingsFieldRow>
        {isAndroidRuntime() ? (
          <SettingsFieldRow
            label={t("settings.downloads.mobileData.label")}
            description={t("settings.downloads.mobileData.description")}
          >
            <Switch
              checked={goalSettings.automaticOnMobileData}
              onChange={(event) =>
                goalSettings.setAutomaticOnMobileData(event.currentTarget.checked)
              }
            />
          </SettingsFieldRow>
        ) : null}
        <FinishedChapterCleanupRow />
        <SettingsFieldRow
          label={t("settings.data.downloadedContent.label")}
          description={t("settings.data.downloadedContent.description")}
        >
          <IconButton
            label={t("settings.data.downloadedContent.button")}
            size="lg"
            tone="danger"
            disabled={isBusy}
            onClick={() => setCleanupOpened(true)}
          >
            <CleanupIcon />
          </IconButton>
        </SettingsFieldRow>
        <SettingsAdvancedGroup>
          <SettingsFieldRow
            label={t("browseSettings.sourceWorkConcurrency")}
            description={t("browseSettings.sourceWorkConcurrency.description")}
          >
            <NumberInput
              value={sourceWorkConcurrency}
              min={1}
              max={10}
              step={1}
              clampBehavior="strict"
              onChange={(value) => {
                if (typeof value === "number") {
                  setSourceWorkConcurrency(value);
                }
              }}
            />
          </SettingsFieldRow>
          <SettingsFieldRow
            label={t("browseSettings.chapterDownloadCooldown")}
            description={t("browseSettings.chapterDownloadCooldown.description")}
          >
            <NumberInput
              value={chapterDownloadCooldownSeconds}
              min={0}
              max={60}
              step={1}
              clampBehavior="strict"
              suffix={t("common.secondsInputSuffix")}
              onChange={(value) => {
                if (typeof value === "number") {
                  setChapterDownloadCooldownSeconds(value);
                }
              }}
            />
          </SettingsFieldRow>
        </SettingsAdvancedGroup>
      </SettingsSection>
      <DownloadRecoverySettings isBusy={isBusy} />
      <BatteryOptimizationSetting />
      <NovelDownloadGoalSettings isBusy={isBusy} />
      <ChapterCleanupPanel
        opened={cleanupOpened}
        onClose={() => setCleanupOpened(false)}
      />
    </Stack>
  );
}
