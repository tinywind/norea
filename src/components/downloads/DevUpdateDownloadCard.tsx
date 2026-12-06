import { Button, Progress, Text } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useState } from "react";
import { IconButton } from "../IconButton";
import { CloseIcon, RetryIcon, TrashIcon, WarningIcon } from "../ui/icons";
import { useTranslation } from "../../i18n";
import { describeError } from "../../lib/errors";
import { showErrorToast } from "../../lib/runtime/error-toast";
import { taskScheduler, type TaskRecord } from "../../lib/tasks/scheduler";
import {
  discardStagedDevUpdate,
  formatUpdateBytes,
  installReadyDevUpdate,
} from "../../lib/updates/dev-update-service";
import { useDevUpdatesStore } from "../../store/dev-updates";

interface DevUpdateDownloadCardProps {
  tasks: readonly TaskRecord[];
}

function progressPercent(task: TaskRecord): number | null {
  const progress = task.progress;
  if (!progress?.total || progress.total <= 0) return null;
  return Math.max(
    0,
    Math.min(100, Math.round((progress.current / progress.total) * 100)),
  );
}

export function DevUpdateDownloadCard({ tasks }: DevUpdateDownloadCardProps) {
  const { t } = useTranslation();
  const stagedUpdate = useDevUpdatesStore((state) => state.stagedUpdate);
  const installing = useDevUpdatesStore((state) => state.installing);
  const [discarding, setDiscarding] = useState(false);

  const visibleTasks = tasks.filter(
    (task) =>
      task.status === "running" ||
      task.status === "queued" ||
      task.status === "failed",
  );

  if (visibleTasks.length === 0 && !stagedUpdate) {
    return null;
  }

  async function handleInstall(): Promise<void> {
    try {
      const path = await installReadyDevUpdate();
      notifications.show({
        id: "dev-update-install",
        color: "ok",
        title: t("settings.about.update.install"),
        message: t("settings.about.update.installerOpened", { path }),
      });
    } catch (error) {
      showErrorToast(
        t("settings.about.update.install"),
        error,
        "dev-update-install",
      );
    }
  }

  async function handleDiscard(): Promise<void> {
    if (discarding || installing) return;
    setDiscarding(true);
    try {
      await discardStagedDevUpdate();
    } catch (error) {
      showErrorToast(
        t("downloads.devUpdate.discard"),
        error,
        "dev-update-discard",
      );
    } finally {
      setDiscarding(false);
    }
  }

  return (
    <>
      {visibleTasks.map((task) => {
        const percent = progressPercent(task);
        const active = task.status === "running" || task.status === "queued";
        const statusText =
          task.status === "failed"
            ? t("tasks.status.failed")
            : task.waitingForNetwork
              ? t("network.waiting")
              : task.status === "running"
                ? t("downloads.queue.status.downloading")
                : t("tasks.status.queued");
        const metaParts = [
          task.detail,
          percent !== null && active ? `${percent}%` : null,
          statusText,
        ].filter(Boolean);

        return (
          <div
            className="norea-task-work-group"
            data-collapsed="true"
            data-dev-update-task={task.id}
            data-work-status={
              task.status === "failed"
                ? "attention"
                : task.status === "running"
                  ? "downloading"
                  : "waiting"
            }
            key={task.id}
          >
            <div className="norea-task-work-header">
              <div className="norea-task-work-copy norea-task-work-copy-stacked">
                <Text className="norea-task-work-title" lineClamp={1}>
                  {task.title}
                </Text>
                <div className="norea-task-work-heading norea-task-work-meta">
                  <span className="norea-task-group-count">
                    {metaParts.join(" · ")}
                  </span>
                </div>
              </div>
              <div className="norea-task-group-actions">
                {active && task.canCancel ? (
                  <IconButton
                    label={t("common.cancel")}
                    onClick={() => {
                      taskScheduler.cancel(task.id);
                    }}
                    size="lg"
                    tone="danger"
                  >
                    <CloseIcon />
                  </IconButton>
                ) : null}
                {task.status === "failed" && task.canRetry ? (
                  <IconButton
                    label={t("common.retry")}
                    onClick={() => {
                      const handle = taskScheduler.retry(task.id);
                      if (handle) void handle.promise.catch(() => undefined);
                    }}
                    size="lg"
                  >
                    <RetryIcon />
                  </IconButton>
                ) : null}
              </div>
            </div>
            {task.error ? (
              <div className="norea-task-request-error" role="alert">
                <div className="norea-task-row-error">
                  <WarningIcon className="norea-task-row-error-icon" />
                  <span className="norea-task-row-error-text">
                    {describeError(task.error)}
                  </span>
                </div>
              </div>
            ) : null}
            {active ? (
              <Progress
                aria-label={task.title}
                className="norea-task-work-progress"
                size="xs"
                value={percent ?? 100}
                animated={percent === null}
              />
            ) : null}
          </div>
        );
      })}

      {stagedUpdate ? (
        <div
          className="norea-task-work-group"
          data-collapsed="true"
          data-dev-update-staged={stagedUpdate.sha256}
          data-work-status="done"
        >
          <div className="norea-task-work-header">
            <div className="norea-task-work-copy norea-task-work-copy-stacked">
              <Text className="norea-task-work-title" lineClamp={1}>
                {t("downloads.devUpdate.taskTitle", {
                  name: stagedUpdate.displayName,
                })}
              </Text>
              <div className="norea-task-work-heading norea-task-work-meta">
                <span className="norea-task-group-count">
                  {[
                    stagedUpdate.downloadFileName,
                    formatUpdateBytes(stagedUpdate.size),
                    t("downloads.devUpdate.readyStatus"),
                  ].join(" · ")}
                </span>
              </div>
            </div>
            <div className="norea-task-group-actions">
              <Button
                loading={installing}
                disabled={discarding}
                onClick={() => {
                  void handleInstall();
                }}
                size="xs"
                variant="filled"
              >
                {t("settings.about.update.installAction")}
              </Button>
              <IconButton
                disabled={installing || discarding}
                label={t("downloads.devUpdate.discard")}
                onClick={() => {
                  void handleDiscard();
                }}
                size="lg"
              >
                <TrashIcon />
              </IconButton>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
