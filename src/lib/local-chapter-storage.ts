import { runWorkContentStorageOperation } from "./content-sync/storage-operation";
import {
  getNovelById,
  renumberLocalNovelChapters,
  reorderLocalNovelChapters,
  type NovelDetailRecord,
} from "../db/queries/novel";

type LocalChapterStorageNovel = Pick<
  NovelDetailRecord,
  "id" | "path" | "pluginId"
>;

export async function reorderLocalNovelChaptersWithStorage(
  novel: LocalChapterStorageNovel,
  chapterIds: number[],
): Promise<void> {
  await runWorkContentStorageOperation(novel.pluginId, novel.path, () =>
    reorderLocalNovelChapters(novel.id, chapterIds),
  );
}

export async function repairLocalNovelChapterOrderStorage(
  novelId: number,
): Promise<void> {
  const novel = await getNovelById(novelId);
  if (!novel?.isLocal) return;
  await runWorkContentStorageOperation(novel.pluginId, novel.path, async () => {
    await renumberLocalNovelChapters(novelId);
  });
}
