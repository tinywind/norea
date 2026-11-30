import {
  ChapterCaptureErrorCodes,
  SourceAccessChallengeKinds,
  SourceAccessErrorCodes,
  type SourceAccessChallenge,
  type SourceAccessChallengeKind,
} from "./types";

export type { SourceAccessChallenge, SourceAccessChallengeKind } from "./types";

export interface SourceAccessRequiredErrorShape extends Error {
  challenge: SourceAccessChallenge;
  code: typeof SourceAccessErrorCodes.SourceAccessRequired;
}

export class SourceAccessRequiredError
  extends Error
  implements SourceAccessRequiredErrorShape
{
  readonly challenge: SourceAccessChallenge;
  readonly code = SourceAccessErrorCodes.SourceAccessRequired;

  constructor(message: string, challenge: SourceAccessChallenge) {
    super(message);
    this.name = "SourceAccessRequiredError";
    this.challenge = challenge;
  }
}

function isChallengeKind(value: unknown): value is SourceAccessChallengeKind {
  return (
    value === SourceAccessChallengeKinds.Captcha ||
    value === SourceAccessChallengeKinds.Cloudflare ||
    value === SourceAccessChallengeKinds.Forbidden
  );
}

function safeHttpUrl(value: unknown): URL | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.username !== "" ||
      url.password !== ""
    ) {
      return null;
    }
    return url;
  } catch {
    return null;
  }
}

function normalizeHostname(url: URL): string {
  return url.hostname.toLowerCase().replace(/\.$/, "");
}

function challengeFromEnvelope(
  envelope: Record<string, unknown>,
  fallbackUrl: string,
): SourceAccessChallenge | null {
  if (envelope.code !== SourceAccessErrorCodes.ManualActionRequired) return null;
  if (envelope.challenge === null || typeof envelope.challenge !== "object") {
    return null;
  }
  const challenge = envelope.challenge as Record<string, unknown>;
  if (!isChallengeKind(challenge.kind)) return null;

  const fallback = safeHttpUrl(fallbackUrl);
  if (!fallback) return null;
  const candidate = safeHttpUrl(challenge.url);
  const url =
    candidate && normalizeHostname(candidate) === normalizeHostname(fallback)
      ? candidate
      : fallback;
  return { kind: challenge.kind, url: url.href };
}

export function sourceAccessErrorFromEnvelope(
  envelope: Record<string, unknown>,
  fallbackUrl: string,
): Error {
  const code =
    typeof envelope.code === "string"
      ? envelope.code
      : ChapterCaptureErrorCodes.CaptureFailed;
  const message =
    typeof envelope.error === "string"
      ? envelope.error
      : "Chapter page capture failed.";
  const challenge = challengeFromEnvelope(envelope, fallbackUrl);
  if (challenge) return new SourceAccessRequiredError(message, challenge);
  return new Error(`${code}: ${message}`);
}

export function isSourceAccessRequiredError(
  value: unknown,
): value is SourceAccessRequiredErrorShape {
  if (value === null || typeof value !== "object") return false;
  const error = value as Record<string, unknown>;
  if (
    error.code !== SourceAccessErrorCodes.SourceAccessRequired ||
    error.challenge === null ||
    typeof error.challenge !== "object"
  ) {
    return false;
  }
  const challenge = error.challenge as Record<string, unknown>;
  return (
    isChallengeKind(challenge.kind) && safeHttpUrl(challenge.url) !== null
  );
}

export function normalizeSourceAccessRequiredError(
  value: unknown,
  fallbackUrl?: string,
): SourceAccessRequiredErrorShape | null {
  const typed = isSourceAccessRequiredError(value);
  const message = typeof value === "string"
    ? value
    : value !== null && typeof value === "object" && "message" in value && typeof value.message === "string"
      ? value.message
      : null;
  if (message && /(?:^|[\s(])(?:HTTP|status(?: code)?)\s*:?\s*403\b|(?:^|\s)\(403\)/i.test(message)) {
    const nativeUrl = /\bat\s+(https?:\/\/\S+)\s*$/i.exec(message)?.[1];
    const url = safeHttpUrl(fallbackUrl ?? (typed ? value.challenge.url : nativeUrl));
    return url
      ? new SourceAccessRequiredError(message, {
          kind: SourceAccessChallengeKinds.Forbidden,
          url: url.href,
        })
      : null;
  }
  if (typed && fallbackUrl === undefined) return value;
  if (value === null || typeof value !== "object") return null;
  const error = value as Record<string, unknown>;
  if (
    error.code !== SourceAccessErrorCodes.ManualActionRequired &&
    error.code !== SourceAccessErrorCodes.SourceAccessRequired
  ) {
    return null;
  }
  const challenge =
    error.challenge !== null && typeof error.challenge === "object"
      ? (error.challenge as Record<string, unknown>)
      : null;
  const trustedFallback = fallbackUrl ??
    (typeof challenge?.url === "string" ? challenge.url : undefined);
  if (!trustedFallback) return null;
  const normalized = sourceAccessErrorFromEnvelope(
    {
      code: SourceAccessErrorCodes.ManualActionRequired,
      error:
        typeof error.message === "string"
          ? error.message
          : "The source page requires manual action.",
      challenge,
    },
    trustedFallback,
  );
  return isSourceAccessRequiredError(normalized) ? normalized : null;
}

export function sourceAccessChallengeTitleKey(kind: SourceAccessChallengeKind) {
  return ({
    captcha: "sourceAccess.captchaTitle",
    cloudflare: "sourceAccess.cloudflareTitle",
    forbidden: "sourceAccess.forbiddenTitle",
  } as const)[kind];
}

export function sourceAccessScopeKey(url: string, sourceId: string, rangeId?: string): string {
  const parsed = safeHttpUrl(url);
  if (!parsed) throw new Error("Source access URL must be an absolute HTTP URL.");
  if (!sourceId.trim()) throw new Error("Source access requires a plugin id.");
  if (rangeId !== undefined && (!rangeId.trim() || rangeId.length > 128)) {
    throw new Error("Source access VPN range identity is invalid.");
  }
  const range = rangeId === undefined ? "" : `:range:${encodeURIComponent(rangeId)}`;
  return `plugin:${encodeURIComponent(sourceId)}:site:${normalizeHostname(parsed)}${range}`;
}
