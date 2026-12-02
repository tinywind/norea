import { Button, Group } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef, useState, type ReactNode } from "react";
import { getNovelById, setNovelInLibrary } from "../../db/queries/novel";
import { useTranslation } from "../../i18n";
import { isAbortError } from "../../lib/abort";
import { openServerNovel, type ServerWorkSummary } from "../../lib/content-sync/browse";
import { userFacingErrorKey } from "../../lib/errors";
import { saveNovelCoverFromSource } from "../../lib/novel-cover-storage";
import { enqueueOpenNovelFromSourceTask } from "../../lib/plugins/open-novel-task";
import type { NovelItem, Plugin } from "../../lib/plugins/types";
import { markUpdatesIndexDirty } from "../../lib/updates/update-index-events";
import { NovelCategoryEditor } from "../novel/NovelCategoryEditor";

export type QuickAddTarget =
  | { kind: "source"; item: NovelItem; plugin: Plugin }
  | { kind: "server"; server: string; work: ServerWorkSummary };

export function quickAddKey(target: QuickAddTarget): string {
  return target.kind === "source"
    ? JSON.stringify(["source", target.plugin.id, target.item.path])
    : JSON.stringify(["server", target.server, target.work.id]);
}

function quickAddName(target: QuickAddTarget): string {
  return target.kind === "source" ? target.item.name : target.work.novel.name;
}

/**
 * Imports a cover-grid item into the library without leaving the grid. A
 * source item runs the background open-novel import; a server work uses the
 * server install path.
 */
export async function addQuickAddTargetToLibrary(
  target: QuickAddTarget,
  taskTitle: string,
): Promise<number> {
  const novelId = target.kind === "source"
    ? await enqueueOpenNovelFromSourceTask({
        item: target.item,
        plugin: target.plugin,
        priority: "user",
        title: taskTitle,
      }).promise
    : await openServerNovel(target.server, target.work);
  await setNovelInLibrary(novelId, true);
  markUpdatesIndexDirty("library-membership");
  if (target.kind === "source") {
    const novel = await getNovelById(novelId);
    if (novel?.cover && !novel.isLocal) {
      void saveNovelCoverFromSource(
        target.plugin,
        { id: novel.id, name: novel.name, path: novel.path, pluginId: novel.pluginId, sourceNovelId: novel.sourceNovelId },
        novel.cover,
        {
          priority: "deferred",
          // Unscheduled cover storage must not inherit a source task's executor ownership.
          signal: new AbortController().signal,
        },
      ).catch((error: unknown) => {
        console.warn("[quick-add] failed to store novel cover", { error, novelId });
      });
    }
  }
  return novelId;
}

/**
 * RD8 quick add: `add` ignores a target that is already pending, then toasts
 * "Added · Change category" or "Couldn't add · Retry". Render `categorySheet`
 * once in the page so the toast action can open it.
 */
export function useQuickAddToLibrary(): {
  add: (target: QuickAddTarget) => void;
  addMany: (targets: readonly QuickAddTarget[]) => void;
  categorySheet: ReactNode;
  isPending: (target: QuickAddTarget) => boolean;
} {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const pendingRef = useRef(new Set<string>());
  const [pendingKeys, setPendingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [categoryTarget, setCategoryTarget] = useState<{ id: number; name: string } | null>(null);

  const setPending = useCallback((key: string, pending: boolean) => {
    if (pending) pendingRef.current.add(key);
    else pendingRef.current.delete(key);
    setPendingKeys(new Set(pendingRef.current));
  }, []);

  const add = useCallback(
    (target: QuickAddTarget) => {
      const key = quickAddKey(target);
      if (pendingRef.current.has(key)) return;
      const name = quickAddName(target);
      setPending(key, true);
      void addQuickAddTargetToLibrary(target, t("tasks.task.addToLibrary", { name }))
        .then((novelId) => {
          void queryClient.invalidateQueries({ queryKey: ["novel"] });
          void queryClient.invalidateQueries({ queryKey: ["category"] });
          const toastId = `quick-add:${key}`;
          notifications.show({
            color: "ok",
            id: toastId,
            message: (
              <Group gap="xs" justify="space-between" wrap="nowrap">
                <span>{t("quickAdd.added", { name })}</span>
                <Button
                  onClick={() => {
                    notifications.hide(toastId);
                    setCategoryTarget({ id: novelId, name });
                  }}
                  size="compact-sm"
                  variant="subtle"
                >
                  {t("quickAdd.changeCategory")}
                </Button>
              </Group>
            ),
          });
        })
        .catch((error: unknown) => {
          if (isAbortError(error)) return;
          const toastId = `quick-add-failed:${key}`;
          notifications.show({
            color: "danger",
            id: toastId,
            message: (
              <Group gap="xs" justify="space-between" wrap="nowrap">
                <span>{t(userFacingErrorKey(error))}</span>
                <Button
                  onClick={() => {
                    notifications.hide(toastId);
                    add(target);
                  }}
                  size="compact-sm"
                  variant="subtle"
                >
                  {t("common.retry")}
                </Button>
              </Group>
            ),
            title: t("quickAdd.failed", { name }),
          });
        })
        .finally(() => setPending(key, false));
    },
    [queryClient, setPending, t],
  );

  const addMany = useCallback(
    (targets: readonly QuickAddTarget[]) => {
      const uniqueTargets: QuickAddTarget[] = [];
      const seen = new Set<string>();
      for (const target of targets) {
        const key = quickAddKey(target);
        if (seen.has(key) || pendingRef.current.has(key)) continue;
        seen.add(key);
        uniqueTargets.push(target);
      }
      if (uniqueTargets.length === 0) return;
      if (uniqueTargets.length === 1) {
        add(uniqueTargets[0]!);
        return;
      }

      for (const target of uniqueTargets) {
        setPending(quickAddKey(target), true);
      }

      void Promise.all(
        uniqueTargets.map(async (target) => {
          const key = quickAddKey(target);
          const name = quickAddName(target);
          try {
            await addQuickAddTargetToLibrary(target, t("tasks.task.addToLibrary", { name }));
            return { ok: true as const, target };
          } catch (error: unknown) {
            return { aborted: isAbortError(error), ok: false as const, target };
          } finally {
            setPending(key, false);
          }
        }),
      ).then((results) => {
        const addedCount = results.filter((entry) => entry.ok).length;
        const failedTargets = results
          .filter((entry): entry is { aborted: boolean; ok: false; target: QuickAddTarget } => !entry.ok && !entry.aborted)
          .map((entry) => entry.target);
        if (addedCount > 0) {
          void queryClient.invalidateQueries({ queryKey: ["novel"] });
          void queryClient.invalidateQueries({ queryKey: ["category"] });
        }
        if (failedTargets.length === 0) {
          if (addedCount === 0) return;
          notifications.show({
            color: "ok",
            message: t("quickAdd.addedMany", { count: addedCount }),
          });
          return;
        }
        const toastId = `quick-add-batch-failed:${failedTargets.map(quickAddKey).join("|")}`;
        notifications.show({
          color: addedCount > 0 ? "warn" : "danger",
          id: toastId,
          message: (
            <Group gap="xs" justify="space-between" wrap="nowrap">
              <span>
                {addedCount > 0
                  ? t("quickAdd.addedPartial", { added: addedCount, failed: failedTargets.length })
                  : t("quickAdd.failedMany", { count: failedTargets.length })}
              </span>
              <Button
                onClick={() => {
                  notifications.hide(toastId);
                  addMany(failedTargets);
                }}
                size="compact-sm"
                variant="subtle"
              >
                {t("common.retry")}
              </Button>
            </Group>
          ),
        });
      });
    },
    [add, queryClient, setPending, t],
  );

  const isPending = useCallback(
    (target: QuickAddTarget) => pendingKeys.has(quickAddKey(target)),
    [pendingKeys],
  );

  const categorySheet = categoryTarget ? (
    <NovelCategoryEditor
      key={categoryTarget.id}
      active
      novel={{ id: categoryTarget.id, name: categoryTarget.name }}
      sheet={{
        mode: "sheet-only",
        opened: true,
        onClose: () => setCategoryTarget(null),
      }}
    />
  ) : null;

  return { add, addMany, categorySheet, isPending };
}
