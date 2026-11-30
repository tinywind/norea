import { base64ToByteChunksCooperatively, base64ToBytes } from "../base64";
import { SourceAccessRequiredError, sourceAccessErrorFromEnvelope } from "../plugins/source-access";
import {
  SourceAccessChallengeKinds,
  SourceAccessErrorCodes,
} from "../plugins/types";
import { type FetchResultWire, type PluginHttpInit } from "./types";

const CLOUDFLARE_BODY_INSPECTION_BYTES = 512 * 1024;
const TRAILING_DOT_PATTERN = /\.$/;
const CLOUDFLARE_RAY_ID_PATTERN = /cloudflare ray id/i;
const CLOUDFLARE_CHALLENGE_PLATFORM_PATTERN =
  /\/cdn-cgi\/challenge-platform\/|\b(?:cf-chl-|__cf_chl_)/i;

async function bodyFromWire(
  result: FetchResultWire,
  signal?: AbortSignal,
): Promise<BodyInit> {
  if (result.bodyBase64 !== undefined) {
    return new Blob(
      await base64ToByteChunksCooperatively(result.bodyBase64, signal),
    );
  }
  return result.body ?? "";
}

async function responseFromWire(
  result: FetchResultWire,
  signal?: AbortSignal,
): Promise<Response> {
  const response = new Response(await bodyFromWire(result, signal), {
    status: result.status,
    statusText: result.statusText,
    headers: result.headers,
  });
  Object.defineProperty(response, "url", {
    value: result.finalUrl,
    configurable: true,
  });
  return response;
}

function wireHeader(
  headers: Record<string, string>,
  name: string,
): string | undefined {
  const normalizedName = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === normalizedName) return value;
  }
  return undefined;
}

function wireTextBody(result: FetchResultWire): string {
  if (result.body !== undefined) return result.body;
  if (result.bodyBase64 === undefined) return "";
  try {
    const encodedLength = Math.ceil(CLOUDFLARE_BODY_INSPECTION_BYTES / 3) * 4;
    return new TextDecoder().decode(
      base64ToBytes(result.bodyBase64.slice(0, encodedLength)),
    );
  } catch {
    return "";
  }
}

function isCloudflareChallengeResponse(result: FetchResultWire): boolean {
  if (result.cloudflareChallenge) return true;
  if (
    wireHeader(result.headers, "cf-mitigated")?.trim().toLowerCase() === "challenge"
  ) {
    return true;
  }
  const contentType = wireHeader(result.headers, "content-type")?.toLowerCase();
  if (!contentType?.includes("text/html")) return false;
  const body = wireTextBody(result).slice(0, CLOUDFLARE_BODY_INSPECTION_BYTES);
  const title = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(body)?.[1] ?? "";
  const hasCloudflareRayId = CLOUDFLARE_RAY_ID_PATTERN.test(body);
  const hasCloudflareEvidence =
    hasCloudflareRayId || CLOUDFLARE_CHALLENGE_PLATFORM_PATTERN.test(body);
  // JavaScript Detections also inject challenge-platform scripts into normal pages.
  return (
    /id=["']challenge-(?:form|running|stage)["']/i.test(body) ||
    (hasCloudflareEvidence && /just a moment|attention required/i.test(title)) ||
    (hasCloudflareRayId &&
      /sorry, you have been blocked/i.test(body))
  );
}

export function cloudflareAccessError(
  result: FetchResultWire,
  requestUrl: string,
  sourceAccessUrl: string,
): Error | null {
  if (!isCloudflareChallengeResponse(result)) return null;
  const requestHost = new URL(requestUrl).hostname.replace(TRAILING_DOT_PATTERN, "");
  const sourceHost = new URL(sourceAccessUrl).hostname.replace(TRAILING_DOT_PATTERN, "");
  if (requestHost !== sourceHost) {
    const responseHost = new URL(result.finalUrl || requestUrl).hostname;
    return new Error(
      `External resource at ${responseHost} requires Cloudflare verification (HTTP ${result.status}).`,
    );
  }
  return sourceAccessErrorFromEnvelope(
    {
      ok: false,
      code: SourceAccessErrorCodes.ManualActionRequired,
      error: "Cloudflare verification is required.",
      challenge: {
        kind: SourceAccessChallengeKinds.Cloudflare,
        url: result.finalUrl || requestUrl,
      },
    },
    sourceAccessUrl,
  );
}

export function sourceAccessResponseError(
  result: FetchResultWire,
  requestUrl: string,
  sourceAccessUrl: string,
): Error | null {
  if (result.status === 403) {
    const refusedUrl = result.finalUrl || requestUrl;
    const sourceHost = new URL(sourceAccessUrl).hostname.replace(TRAILING_DOT_PATTERN, "");
    const refusedHost = new URL(refusedUrl).hostname.replace(TRAILING_DOT_PATTERN, "");
    return new SourceAccessRequiredError("The site refused access (HTTP 403).", {
      kind: SourceAccessChallengeKinds.Forbidden,
      url: refusedHost === sourceHost ? refusedUrl : sourceAccessUrl,
    });
  }
  return cloudflareAccessError(result, requestUrl, sourceAccessUrl);
}

export async function checkedResponseFromWire(
  result: FetchResultWire,
  requestUrl: string,
  sourceAccessUrl: string,
  signal?: AbortSignal,
): Promise<Response> {
  const accessError = sourceAccessResponseError(result, requestUrl, sourceAccessUrl);
  if (accessError) throw accessError;
  return responseFromWire(result, signal);
}

export function sourceAccessFallbackUrl(
  url: string,
  init: PluginHttpInit,
): string {
  return init.sourceAccessUrl ?? init.contextUrl ?? url;
}
