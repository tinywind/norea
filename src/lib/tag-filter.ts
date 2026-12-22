export const TAG_MATCH_MODES = ["and", "or"] as const;
export type TagMatchMode = (typeof TAG_MATCH_MODES)[number];
export const DEFAULT_TAG_MATCH_MODE: TagMatchMode = "and";

export function isTagMatchMode(value: unknown): value is TagMatchMode {
  return value === "and" || value === "or";
}

export function normalizeTagMatchMode(value: unknown): TagMatchMode {
  return isTagMatchMode(value) ? value : DEFAULT_TAG_MATCH_MODE;
}
