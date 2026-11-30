import { invokeDbMutation, invokeDbQuery } from "../ipc";
import type { Repository, RepositoryInsert } from "../schema";

function debugRepositoryQuery(message: string, data?: unknown): void {
  console.debug(`[repository-db] ${message}`, data);
}

/** Persisted repository row with Unix-seconds `addedAt` over Rust IPC. */
export type PluginRepository = Omit<Repository, "addedAt"> & {
  addedAt: number;
};

/** Every repository, in priority order. */
export async function listRepositories(): Promise<PluginRepository[]> {
  const rows = await invokeDbQuery<PluginRepository[]>("db_repo_list");
  debugRepositoryQuery("list complete", { count: rows.length });
  return rows;
}

export type AddRepositoryInput = Pick<RepositoryInsert, "url" | "name">;

/**
 * Appends a repository after the others, enabled. Returns the affected row count
 * (`1` when inserted, `0` when the URL is already in the list).
 */
export async function addRepository(
  input: AddRepositoryInput,
): Promise<number> {
  debugRepositoryQuery("add start", { url: input.url });
  const rowsAffected = await invokeDbMutation<number>("db_repo_add", {
    input: {
      url: input.url,
      name: input.name ?? null,
    },
  });
  debugRepositoryQuery("add complete", { url: input.url, rowsAffected });
  return rowsAffected;
}

export async function setRepositoryEnabled(
  id: number,
  enabled: boolean,
): Promise<void> {
  await invokeDbMutation("db_repo_set_enabled", { id, enabled });
}

/** Stores `orderedIds` as priorities 1..n in one transaction. */
export async function reorderRepositories(
  orderedIds: readonly number[],
): Promise<void> {
  if (orderedIds.length === 0) return;
  await invokeDbMutation("db_repo_reorder", { orderedIds: [...orderedIds] });
}

export async function removeRepository(id: number): Promise<void> {
  debugRepositoryQuery("remove start", { id });
  await invokeDbMutation("db_repo_remove", { id });
  debugRepositoryQuery("delete repository complete", { id });
}
