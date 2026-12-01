import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { ensureAndroidAllFilesAccess } from "../android-all-files-access";
import { invalidateAllNovelCoverSources } from "../novel-cover-storage";
import { isAndroidRuntime, isTauriRuntime } from "../tauri-runtime";

async function recoverStorageMetadata(): Promise<void> {
  const { startWorkMetadataRecovery } = await import("../../db/client");
  startWorkMetadataRecovery(true);
  invalidateAllNovelCoverSources();
  const { syncStoredPluginVpnProfiles } = await import("../plugin-vpn/profiles");
  void syncStoredPluginVpnProfiles();
}

export async function getChapterMediaStorageRoot(): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  return invoke<string | null>("chapter_media_get_storage_root");
}

export async function setChapterMediaStorageRoot(
  root: string,
): Promise<string> {
  const { cancelWorkMetadataRecovery, startWorkMetadataRecovery } = await import("../../db/client");
  cancelWorkMetadataRecovery();
  try {
    const selectedRoot = await invoke<string>("chapter_media_set_storage_root", { root });
    await recoverStorageMetadata();
    return selectedRoot;
  } catch (error) {
    startWorkMetadataRecovery();
    throw error;
  }
}

export async function useDefaultChapterMediaStorageRoot(): Promise<string> {
  if (isAndroidRuntime()) {
    throw new Error("Android requires selecting an external storage folder.");
  }
  const { cancelWorkMetadataRecovery, startWorkMetadataRecovery } = await import("../../db/client");
  cancelWorkMetadataRecovery();
  try {
    const root = await invoke<string>("chapter_media_use_default_storage_root");
    await recoverStorageMetadata();
    return root;
  } catch (error) {
    startWorkMetadataRecovery();
    throw error;
  }
}

export async function selectChapterMediaStorageRoot(): Promise<string | null> {
  if (isAndroidRuntime()) {
    await ensureAndroidAllFilesAccess();
    const { cancelWorkMetadataRecovery, startWorkMetadataRecovery } = await import("../../db/client");
    cancelWorkMetadataRecovery();
    try {
      const root = await invoke<string | null>("chapter_media_pick_storage_root");
      if (root) await recoverStorageMetadata();
      else startWorkMetadataRecovery();
      return root;
    } catch (error) {
      startWorkMetadataRecovery();
      throw error;
    }
  }

  const selected = await open({
    directory: true,
    multiple: false,
    recursive: true,
  });
  if (selected === null || Array.isArray(selected)) return null;
  return setChapterMediaStorageRoot(selected);
}
