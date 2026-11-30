import { invokeDbMutation, invokeDbQuery } from "../ipc";
import type { InstalledPlugin } from "../schema";

/** Persisted plugin row with Unix-seconds `installedAt` over Rust IPC. */
export type InstalledPluginRow = Omit<InstalledPlugin, "installedAt"> & {
  installedAt: number;
};

export type UpsertInstalledPluginInput = Omit<InstalledPlugin, "installedAt">;

export async function listInstalledPlugins(): Promise<InstalledPluginRow[]> {
  return invokeDbQuery<InstalledPluginRow[]>("db_plugin_list_installed");
}

/**
 * Upsert by primary key (`id`). Reinstalling a plugin overwrites the
 * stored source so a freshly published version replaces the old.
 */
export async function upsertInstalledPlugin(
  input: UpsertInstalledPluginInput,
): Promise<void> {
  await invokeDbMutation("db_plugin_upsert_installed", { input });
}

export async function deleteInstalledPlugin(id: string): Promise<void> {
  await invokeDbMutation("db_plugin_delete_installed", { id });
}
