import { useEffect } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useTranslation } from "../i18n";
import type { TaskNotificationAction } from "../lib/tasks/native-notification-actions";
import { startWindowsTaskNotifications } from "../lib/tasks/windows-notifications";
import type { TaskNotificationMode } from "../store/notifications";

interface WindowsTaskNotificationBridgeProps {
  onAction?: (action: TaskNotificationAction) => void;
  taskProgressMode: TaskNotificationMode;
}

export function WindowsTaskNotificationBridge({
  onAction,
  taskProgressMode,
}: WindowsTaskNotificationBridgeProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();

  useEffect(
    () =>
      startWindowsTaskNotifications({
        t,
        taskProgressMode,
        onAction,
        onOpenTasksFallback: () => {
          void navigate({ to: "/downloads", search: { view: "queue" } });
        },
      }),
    [navigate, onAction, t, taskProgressMode],
  );

  return null;
}
