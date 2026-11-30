export const DEFAULT_SOURCE_REQUEST_TIMEOUT_SECONDS = 30;
const MIN_SOURCE_REQUEST_TIMEOUT_SECONDS = 5;
const MAX_SOURCE_REQUEST_TIMEOUT_SECONDS = 120;

let configuredSourceRequestTimeoutSeconds =
  DEFAULT_SOURCE_REQUEST_TIMEOUT_SECONDS;

export function normalizeSourceRequestTimeoutSeconds(value: unknown): number {
  const numeric =
    typeof value === "number"
      ? value
      : DEFAULT_SOURCE_REQUEST_TIMEOUT_SECONDS;
  if (!Number.isFinite(numeric)) {
    return DEFAULT_SOURCE_REQUEST_TIMEOUT_SECONDS;
  }
  return Math.max(
    MIN_SOURCE_REQUEST_TIMEOUT_SECONDS,
    Math.min(MAX_SOURCE_REQUEST_TIMEOUT_SECONDS, Math.round(numeric)),
  );
}

export function setConfiguredSourceRequestTimeoutSeconds(
  seconds: unknown,
): number {
  configuredSourceRequestTimeoutSeconds =
    normalizeSourceRequestTimeoutSeconds(seconds);
  return configuredSourceRequestTimeoutSeconds;
}

export function getConfiguredSourceRequestTimeoutSeconds(): number {
  return configuredSourceRequestTimeoutSeconds;
}

export function getConfiguredSourceRequestTimeoutMs(): number {
  return configuredSourceRequestTimeoutSeconds * 1000;
}
