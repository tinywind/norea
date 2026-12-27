import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { appendFile, mkdir, rename, stat, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

// Keep the CLI version already selected by the CodeQL Action in these workflows.
// Asset IDs, sizes and SHA-256 digests come from the official release API:
// https://api.github.com/repos/github/codeql-action/releases/tags/codeql-bundle-v2.27.7
// Update all four assets together when updating the CodeQL CLI version.
export const CODEQL_VERSION = "2.27.7";
export const CODEQL_BUNDLES = {
  actions: {
    language: "actions", id: 833155674, bytes: 97_123_504,
    sha256: "c6adcfa0f826514a1540ab4b04a0e0f9ce5a8a202f4de239469e89f1bc1a773e",
  },
  "javascript-typescript": {
    language: "javascript", id: 833156666, bytes: 136_133_904,
    sha256: "89ebdf1db6e4ef18e0e7a0112e04f085b5e01b75ac5341121ce75caab654b680",
  },
  rust: {
    language: "rust", id: 833157315, bytes: 98_470_280,
    sha256: "dd26c2b3ac35582b6001b67a55165fc335f9678ca01634bf050688d3f4ed5ed9",
  },
  "java-kotlin": {
    language: "java", id: 833156491, bytes: 278_410_124,
    sha256: "9796271edcf3707a876d7c72bd89c15b126bc95d1e0d23997bf2f3283bf7e309",
  },
};

async function isVerified(path, asset) {
  try {
    if ((await stat(path)).size !== asset.bytes) return false;
    const digest = createHash("sha256");
    for await (const chunk of createReadStream(path)) digest.update(chunk);
    return digest.digest("hex") === asset.sha256;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

/** Publish only a complete, verified archive; let CodeQL init or CLI extract it. */
export async function downloadCodeqlBundle(destination, asset, {
  fetchImpl = fetch,
  token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || "",
  wait = delay,
} = {}) {
  if (await isVerified(destination, asset)) return;
  await mkdir(dirname(destination), { recursive: true });
  const assetUrl = `https://api.github.com/repos/github/codeql-action/releases/assets/${asset.id}`;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const partial = `${destination}.part-${process.pid}-${randomUUID()}`;
    try {
      const headers = {
        Accept: "application/octet-stream",
        "User-Agent": "norea-ci",
        "X-GitHub-Api-Version": "2022-11-28",
      };
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
      let response = await fetchImpl(assetUrl, {
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(180_000),
      });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get("location");
        if (!location) {
          throw new Error(`The official CodeQL asset redirect (${response.status}) lacked a Location header.`);
        }
        response = await fetchImpl(location, {
          headers: { "User-Agent": "norea-ci" },
          signal: AbortSignal.timeout(180_000),
        });
      }
      if (!response.ok || !response.body) {
        throw new Error(`The official CodeQL asset download failed (HTTP ${response.status}).`);
      }
      await pipeline(Readable.fromWeb(response.body), createWriteStream(partial, { flags: "wx" }));
      if (!await isVerified(partial, asset)) {
        throw new Error("The CodeQL bundle failed its pinned size or SHA-256 verification.");
      }
      await rename(partial, destination);
      return;
    } catch (error) {
      if (attempt === 3) throw error;
      console.warn(`CodeQL preparation attempt ${attempt} failed: ${error.message}`);
      await wait(attempt * 1_000);
    } finally {
      await unlink(partial).catch(error => { if (error.code !== "ENOENT") throw error; });
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const asset = Object.hasOwn(CODEQL_BUNDLES, process.env.CODEQL_LANGUAGE ?? "")
    ? CODEQL_BUNDLES[process.env.CODEQL_LANGUAGE] : undefined;
  if (process.platform !== "linux" || process.arch !== "x64" || !asset) {
    throw new Error("CodeQL bundle preparation requires Linux x64 and a supported CODEQL_LANGUAGE.");
  }
  if (!process.env.RUNNER_TEMP || !isAbsolute(process.env.RUNNER_TEMP) ||
      /[\r\n]/.test(process.env.RUNNER_TEMP) || !process.env.GITHUB_OUTPUT) {
    throw new Error("CodeQL bundle preparation requires RUNNER_TEMP and GITHUB_OUTPUT from GitHub Actions.");
  }
  const destination = join(process.env.RUNNER_TEMP, "norea-codeql", CODEQL_VERSION,
    `codeql-bundle-${asset.language}-linux64.tar.zst`);
  await downloadCodeqlBundle(destination, asset);
  await appendFile(process.env.GITHUB_OUTPUT, `tools=${destination}\n`);
  console.log(`Prepared verified CodeQL ${CODEQL_VERSION} bundle for ${asset.language}.`);
}
