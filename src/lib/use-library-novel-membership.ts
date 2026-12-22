import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  listLibraryNovelIdentities,
  type LibraryNovelIdentity,
} from "../db/queries/novel";

const LIBRARY_MEMBERSHIP_QUERY_KEY = [
  "novel",
  "library",
  "membership",
] as const;

function libraryNovelPathKey(pluginId: string, path: string): string {
  return JSON.stringify([pluginId, path]);
}

function libraryNovelSourceIdKey(
  pluginId: string,
  sourceNovelId: string,
): string {
  return JSON.stringify([pluginId, sourceNovelId.trim().toLowerCase()]);
}

export type LibraryNovelMembershipCheck = (
  pluginId: string,
  path: string,
  sourceNovelId?: string | null,
) => boolean;

export function createLibraryNovelMembershipLookup(
  identities: readonly LibraryNovelIdentity[],
): LibraryNovelMembershipCheck {
  const pathKeys = new Set<string>();
  const sourceIdKeys = new Set<string>();
  for (const { pluginId, path, sourceNovelId } of identities) {
    pathKeys.add(libraryNovelPathKey(pluginId, path));
    const normalizedSourceId = sourceNovelId?.trim();
    if (normalizedSourceId) {
      sourceIdKeys.add(libraryNovelSourceIdKey(pluginId, normalizedSourceId));
    }
  }

  return (pluginId, path, sourceNovelId) => {
    if (pathKeys.has(libraryNovelPathKey(pluginId, path))) return true;
    const normalizedSourceId = sourceNovelId?.trim();
    return Boolean(
      normalizedSourceId &&
        sourceIdKeys.has(libraryNovelSourceIdKey(pluginId, normalizedSourceId)),
    );
  };
}

export function useLibraryNovelMembership(): LibraryNovelMembershipCheck {
  const membership = useQuery({
    queryKey: LIBRARY_MEMBERSHIP_QUERY_KEY,
    queryFn: listLibraryNovelIdentities,
    staleTime: Infinity,
  });

  return useMemo(
    () => createLibraryNovelMembershipLookup(membership.data ?? []),
    [membership.data],
  );
}
