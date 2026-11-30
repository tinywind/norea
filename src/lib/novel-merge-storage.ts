import { invokeDbMutation } from "../db/ipc";
import { flushPendingWorkMetadata } from "../db/work-metadata";
import type { ChapterCompositionV1 } from "./chapter-composition";
import { novelStorageRelativeDir } from "./chapter-storage-path";
import type {
  ChapterStorageTransferEntry,
  ChapterStorageTransferPreparation,
} from "./chapter-storage-transfer";
import { workMetadataOperation } from "./work-metadata";
import { safeMetadataChild } from "./work-metadata/schema";

export interface MergeStorageWork {
  id: number;
  pluginId: string;
  sourceNovelId: string | null;
  path: string;
}

export interface MergeStorageSnapshot extends MergeStorageWork {
  directory: string;
  metadataBody: string | null;
  nextMetadataBody: string | null;
  fingerprint: string | null;
}

export interface NovelMergeStorageJournal {
  version: 1;
  token: string;
  phase: "preparing" | "committed";
  source: MergeStorageSnapshot;
  target: MergeStorageSnapshot;
  entries: ChapterStorageTransferEntry[];
  cleanupDirectories: string[];
  preparation?: ChapterStorageTransferPreparation;
}

export function parseNovelMergeStorageJournal(
  payload: string,
): NovelMergeStorageJournal {
  const job = JSON.parse(payload) as NovelMergeStorageJournal;
  const validDirectory = (path: string, depth: number) =>
    typeof path === "string" &&
    path.split("/").length === depth &&
    path.startsWith("contents/") &&
    path.split("/").every(safeMetadataChild);
  if (
    job.version !== 1 ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(job.token) ||
    !["preparing", "committed"].includes(job.phase) ||
    !job.source ||
    !job.target ||
    job.source.id === job.target.id ||
    job.source.directory === job.target.directory ||
    [job.source, job.target].some(
      (work) =>
        !Number.isSafeInteger(work.id) ||
        work.id <= 0 ||
        typeof work.pluginId !== "string" ||
        typeof work.sourceNovelId !== "string" ||
        typeof work.path !== "string" ||
        !validDirectory(work.directory, 3) ||
        (work.metadataBody !== null && typeof work.metadataBody !== "string") ||
        (work.nextMetadataBody !== null &&
          typeof work.nextMetadataBody !== "string") ||
        (work.fingerprint !== null && typeof work.fingerprint !== "string"),
    ) ||
    !Array.isArray(job.entries) ||
    !job.entries.length ||
    job.entries.some(
      (entry) =>
        typeof entry.entryId !== "string" ||
        !entry.entryId ||
        !validDirectory(entry.sourceRelativeDir, 4) ||
        !validDirectory(entry.targetRelativeDir, 4) ||
        !entry.sourceRelativeDir.startsWith(job.source.directory + "/") ||
        !entry.targetRelativeDir.startsWith(job.target.directory + "/"),
    ) ||
    !Array.isArray(job.cleanupDirectories) ||
    job.cleanupDirectories.some((path) => path !== job.source.directory)
  ) {
    throw new Error(
      "Work merge storage recovery journal is invalid. Existing files were retained.",
    );
  }
  if (
    job.preparation &&
    (job.preparation.token !== job.token ||
      job.preparation.entries.length !== job.entries.length ||
      job.preparation.entries.some(
        (entry, index) =>
          entry.entryId !== job.entries[index]!.entryId ||
          entry.sourceRelativeDir !== job.entries[index]!.sourceRelativeDir ||
          entry.targetRelativeDir !== job.entries[index]!.targetRelativeDir ||
          ![
            "movedSource",
            "copiedSource",
            "keptTarget",
            "sourceNotDownloaded",
          ].includes(entry.outcome),
      ))
  ) {
    throw new Error(
      "Work merge storage receipt does not match its journal. Existing files were retained.",
    );
  }
  return job;
}

export async function createNovelMergeStorageJournal(
  source: MergeStorageWork,
  target: MergeStorageWork,
  entries: ChapterStorageTransferEntry[],
  cleanupDirectories: string[],
  composition?: ChapterCompositionV1,
): Promise<NovelMergeStorageJournal> {
  await flushPendingWorkMetadata();
  const sourceDirectory = novelStorageRelativeDir(source);
  const targetDirectory = novelStorageRelativeDir(target);
  const [sourceRead, targetRead] = await Promise.all([
    workMetadataOperation({
      operation: "read",
      path: `${sourceDirectory}/novel.json`,
    }),
    workMetadataOperation({
      operation: "read",
      path: `${targetDirectory}/novel.json`,
    }),
  ]);
  return invokeDbMutation<NovelMergeStorageJournal>(
    "db_novel_merge_create_storage_journal",
    {
      input: {
        token: crypto.randomUUID(),
        source,
        sourceDirectory,
        sourceMetadataBody: sourceRead.body ?? null,
        target,
        targetDirectory,
        targetMetadataBody: targetRead.body ?? null,
        entries,
        cleanupDirectories: [
          ...new Set(
            cleanupDirectories.map((path) =>
              path.split("/").slice(0, 3).join("/"),
            ),
          ),
        ],
        ...(composition ? { composition } : {}),
      },
    },
  );
}

export async function saveNovelMergeStoragePreparation(
  job: NovelMergeStorageJournal,
  preparation: ChapterStorageTransferPreparation,
): Promise<void> {
  await invokeDbMutation<void>("db_novel_merge_save_storage_preparation", {
    job,
    preparation,
  });
}

export async function commitNovelMergeStorage(token: string): Promise<void> {
  await invokeDbMutation<void>("db_novel_merge_commit_storage_journal", {
    token,
  });
}

export async function finishNovelMergeStorage(token: string): Promise<void> {
  await invokeDbMutation<void>("db_novel_merge_finish_storage", { token });
}

/** Resolve interrupted moves before metadata scanning can mistake their folders for new downloads. */
export async function recoverNovelMergeStorage(
  workIds?: readonly number[],
): Promise<void> {
  await invokeDbMutation<void>("db_novel_merge_recover_storage", {
    workIds: workIds ? [...workIds] : null,
  });
}
