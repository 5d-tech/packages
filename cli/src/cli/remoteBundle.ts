// Resolve, download, authenticate, and locally cache remote agent bundles.
//
// The backend supplies the trusted SHA-256 and byte length. Bytes remain
// untrusted until the streamed download matches both values and the bundle
// validator accepts the archive; only then can they enter the content-addressed
// cache or be staged into a microsandbox.

import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  rename,
  rm,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_FILE_EXTENSION,
  fileSource,
  MAX_COMPRESSED_BUNDLE_BYTES,
  validateBundle,
} from "@axe-protocol/core";
import { formatBundleIssueLines } from "./bundleIssues";
import { resolvePlatformUrl } from "./config";
import { loadCredentials } from "./credentials";
import { hashFile } from "./fileHash";
import { isUuid } from "./ids";
import type {
  AppServiceClient,
  ResolveBundleDownloadResponse,
} from "./platformApi";
import { Code, PlatformError } from "./platformApi";
import type { RemoteRef } from "./remoteRef";
import {
  cliErrorMessage,
  createAnonymousAppClient,
  createAuthenticatedAppClient,
} from "./rpcClient";
import {
  type MemoryGrant,
  memoryGrantsFromWire,
  type PayGrant,
  payGrantsFromWire,
  type UserSummaryGrant,
  userSummaryGrantsFromWire,
  type WebGrant,
  webGrantsFromWire,
} from "./runtimeSession";
import { terminalSafeMetadata } from "./terminalText";

const SHA256_PATTERN = /^[0-9a-f]{64}$/;

/** Test seams and user-facing controls for remote bundle resolution. */
export interface RemoteBundleOptions {
  /** One-off platform URL override, with normal CLI config fallback. */
  platform?: string;
  /** Download to a disposable owner-only directory instead of the cache. */
  noCache?: boolean;
  /** Exact content cache directory override used by tests. */
  cacheDir?: string;
  /** Parent directory for disposable downloads used by tests. */
  tempDir?: string;
  /** Prebuilt RPC client used by tests. */
  client?: Pick<AppServiceClient, "resolveBundleDownload">;
  /** Fetch implementation used by tests. */
  fetchImpl?: typeof fetch;
  /** Platform resolver used by tests. */
  platformResolver?: typeof resolvePlatformUrl;
  /** Credential lookup used by tests. */
  credentialLoader?: typeof loadCredentials;
  /** Progress sink; defaults to one terminal line per milestone. */
  log?: (message: string) => void;
}

/** A verified local bundle and the cleanup its caller must always invoke. */
export interface ResolvedRemoteBundle {
  bundlePath: string;
  /** The published agent's id, for platform-mode runtime session minting. */
  agentId: string;
  /** The released bundle id backing the download contract. */
  bundleId: string;
  /** Verified SHA-256 of the bundle archive, when already checked on disk. */
  sha256?: string;
  cleanup(): Promise<void>;
}

/** Returns the XDG-aware content-addressed remote bundle cache directory. */
function remoteBundleCacheDir(): string {
  const cacheHome =
    process.env.XDG_CACHE_HOME?.trim() || join(homedir(), ".cache");
  return join(cacheHome, "aex", "bundles");
}

/**
 * Resolves a remote ref, reuses a verified cache entry when possible, or
 * streams and validates the bundle before returning a local path.
 */
export async function resolveAndFetchRemoteBundle(
  ref: RemoteRef,
  opts: RemoteBundleOptions = {},
): Promise<ResolvedRemoteBundle> {
  const log = opts.log ?? console.log;
  log(`Resolving ${ref.display}…`);
  const platformUrl = await (opts.platformResolver ?? resolvePlatformUrl)(
    opts.platform,
  );
  const client =
    opts.client ??
    (await createDownloadClient(
      platformUrl,
      opts.credentialLoader ?? loadCredentials,
    ));

  let response: ResolveBundleDownloadResponse;
  try {
    response = await client.resolveBundleDownload(downloadRequest(ref));
  } catch (error) {
    throw mapResolveError(ref, error);
  }
  const contract = validateDownloadContract(response);
  log(
    `Resolved ${terminalSafeMetadata(contract.name)}@${terminalSafeMetadata(contract.version)} (${formatBytes(contract.size)})`,
  );
  // The identity rides along with every return path below so platform-mode
  // runs can mint a runtime session without a second resolve.
  const identity = {
    agentId: contract.agentId,
    bundleId: contract.bundleId,
    sha256: contract.sha256,
  };

  if (opts.noCache) {
    return {
      ...(await downloadWithoutCache(contract, opts, log)),
      ...identity,
    };
  }

  const cacheDir = opts.cacheDir ?? remoteBundleCacheDir();
  await mkdir(cacheDir, { recursive: true, mode: 0o700 });
  await chmod(cacheDir, 0o700);
  const finalPath = join(cacheDir, `${contract.sha256}${AGENT_FILE_EXTENSION}`);
  if (await isValidCacheEntry(finalPath, contract)) {
    await chmod(finalPath, 0o600);
    log(`Using cached bundle (sha256 ${shortSha(contract.sha256)}, verified)`);
    return { bundlePath: finalPath, ...identity, cleanup: async () => {} };
  }
  await rm(finalPath, { force: true }).catch(() => {});

  const partialPath = join(
    cacheDir,
    `${contract.sha256}${AGENT_FILE_EXTENSION}.partial-${process.pid}-${crypto.randomUUID()}`,
  );
  try {
    await downloadAndValidate(
      contract,
      partialPath,
      opts.fetchImpl ?? fetch,
      log,
    );
    await rename(partialPath, finalPath);
    await chmod(finalPath, 0o600);
    return { bundlePath: finalPath, ...identity, cleanup: async () => {} };
  } catch (error) {
    await rm(partialPath, { force: true }).catch(() => {});
    throw error;
  }
}

/** Chooses optional authentication without ever sending credentials cross-origin. */
async function createDownloadClient(
  platformUrl: string,
  credentialLoader: typeof loadCredentials,
): Promise<AppServiceClient> {
  return (await credentialLoader(platformUrl))
    ? createAuthenticatedAppClient(platformUrl)
    : createAnonymousAppClient(platformUrl);
}

/** Converts a parsed ref into the generated RPC oneof shape. */
function downloadRequest(
  ref: RemoteRef,
): Parameters<AppServiceClient["resolveBundleDownload"]>[0] {
  if (ref.kind === "handle") {
    return {
      target: {
        case: "handle",
        value: { owner: ref.owner, name: ref.name },
      },
      version: ref.version ?? "",
    };
  }
  return {
    target: { case: "agentId", value: ref.agentId },
    version: ref.version ?? "",
  };
}

/** Maps visibility-safe backend misses into an actionable CLI error. */
function mapResolveError(ref: RemoteRef, cause: unknown): Error {
  if (cause instanceof PlatformError && cause.code === Code.NotFound) {
    return new Error(
      `no public agent ${ref.display} — check the ref, or \`aex login\` if it's yours`,
    );
  }
  if (
    cause instanceof PlatformError &&
    cause.code === Code.FailedPrecondition
  ) {
    return new Error(
      `${ref.display} cannot be downloaded: its owner lets people use it only on its platform — \`aex login\` if it's yours`,
    );
  }
  if (cause instanceof PlatformError && cause.code === Code.ResourceExhausted) {
    return new Error(
      "the platform rate-limited this resolve — retry in about a minute",
    );
  }
  return new Error(
    `could not resolve ${ref.display}: ${cliErrorMessage(cause)}`,
  );
}

interface DownloadContract {
  agentId: string;
  bundleId: string;
  name: string;
  version: string;
  sha256: string;
  size: number;
  downloadUrl: string;
}

/** Rejects malformed or unsafe server metadata before deriving any local path. */
function validateDownloadContract(
  response: ResolveBundleDownloadResponse,
): DownloadContract {
  if (!isUuid(response.agentId) || !isUuid(response.bundleId)) {
    throw new Error(
      "platform returned an invalid bundle download contract (invalid id)",
    );
  }
  if (
    !response.name ||
    !response.version ||
    !response.expiresAt ||
    response.expiresAt.seconds <= 0n ||
    !Number.isInteger(response.expiresAt.nanos) ||
    response.expiresAt.nanos < 0 ||
    response.expiresAt.nanos >= 1_000_000_000
  ) {
    throw new Error(
      "platform returned an invalid bundle download contract (missing metadata)",
    );
  }
  if (!SHA256_PATTERN.test(response.sha256)) {
    throw new Error(
      "platform returned an invalid bundle download contract (invalid sha256)",
    );
  }
  if (
    response.sizeBytes <= 0n ||
    response.sizeBytes > BigInt(MAX_COMPRESSED_BUNDLE_BYTES) ||
    response.sizeBytes > BigInt(Number.MAX_SAFE_INTEGER)
  ) {
    throw new Error(
      `remote bundle size must be between 1 and ${MAX_COMPRESSED_BUNDLE_BYTES} bytes`,
    );
  }
  let downloadUrl: URL;
  try {
    downloadUrl = new URL(response.downloadUrl);
  } catch {
    throw new Error(
      "platform returned an invalid bundle download contract (invalid URL)",
    );
  }
  if (
    !["http:", "https:"].includes(downloadUrl.protocol) ||
    downloadUrl.username ||
    downloadUrl.password
  ) {
    throw new Error(
      "platform returned an invalid bundle download contract (unsafe URL)",
    );
  }
  return {
    agentId: response.agentId,
    bundleId: response.bundleId,
    name: response.name,
    version: response.version,
    sha256: response.sha256,
    size: Number(response.sizeBytes),
    downloadUrl: downloadUrl.toString(),
  };
}

/** Uses a cache entry only when it is a regular file with the exact contract. */
async function isValidCacheEntry(
  path: string,
  contract: DownloadContract,
): Promise<boolean> {
  const fileStat = await lstat(path).catch(() => null);
  if (!fileStat?.isFile()) return false;
  const actual = await hashFile(path).catch(() => null);
  return actual?.size === contract.size && actual.sha256 === contract.sha256;
}

/** Downloads into an owner-only disposable directory and returns its cleanup. */
async function downloadWithoutCache(
  contract: DownloadContract,
  opts: RemoteBundleOptions,
  log: (message: string) => void,
): Promise<Pick<ResolvedRemoteBundle, "bundlePath" | "cleanup">> {
  const parent = opts.tempDir ?? tmpdir();
  const directory = await mkdtemp(join(parent, "aex-remote-"));
  await chmod(directory, 0o700);
  const bundlePath = join(
    directory,
    `${contract.sha256}${AGENT_FILE_EXTENSION}`,
  );
  try {
    await downloadAndValidate(
      contract,
      bundlePath,
      opts.fetchImpl ?? fetch,
      log,
    );
    return {
      bundlePath,
      cleanup: async () => {
        await rm(directory, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await rm(directory, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

/** Streams bytes to disk with exact length/hash checks, then validates the archive. */
async function downloadAndValidate(
  contract: DownloadContract,
  path: string,
  fetchImpl: typeof fetch,
  log: (message: string) => void,
): Promise<void> {
  log("Downloading…");
  const response = await fetchImpl(contract.downloadUrl);
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(
      `bundle download failed: HTTP ${response.status} ${response.statusText}`.trim(),
    );
  }
  if (!response.body) {
    throw new Error("bundle download failed: response had no body");
  }

  const file = await open(path, "wx", 0o600);
  const hasher = createHash("sha256");
  const reader = response.body.getReader();
  let received = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > contract.size) {
        await reader.cancel().catch(() => {});
        throw new Error(
          `bundle download exceeded advertised size (${contract.size} bytes)`,
        );
      }
      hasher.update(value);
      await writeAll(file, value);
    }
  } finally {
    await file.close();
  }
  await chmod(path, 0o600);

  if (received !== contract.size) {
    throw new Error(
      `bundle download size mismatch: expected ${contract.size} bytes, received ${received}`,
    );
  }
  const actualSha256 = hasher.digest("hex");
  if (actualSha256 !== contract.sha256) {
    throw new Error(
      `bundle integrity check failed: expected sha256 ${contract.sha256}, received ${actualSha256}`,
    );
  }

  const validation = await validateBundle(fileSource(path), {
    computeArchiveSha256: false,
    enforceSummaryLimit: false,
  });
  if (!validation.ok) {
    throw new Error(
      `downloaded bundle failed validation:\n${formatBundleIssueLines(validation.issues).join("\n")}`,
    );
  }
  log(`Downloading… done (sha256 ${shortSha(contract.sha256)}, verified)`);
}

/** Writes a complete chunk even if the filesystem reports a short write. */
async function writeAll(
  file: Awaited<ReturnType<typeof open>>,
  bytes: Uint8Array,
): Promise<void> {
  let offset = 0;
  while (offset < bytes.byteLength) {
    const { bytesWritten } = await file.write(
      bytes,
      offset,
      bytes.byteLength - offset,
    );
    if (bytesWritten <= 0) {
      throw new Error(
        "bundle download failed: filesystem made no write progress",
      );
    }
    offset += bytesWritten;
  }
}

/** Formats byte counts compactly for resolve progress. */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KiB", "MiB", "GiB"];
  let value = bytes / 1024;
  let unit = units[0];
  for (let index = 1; index < units.length && value >= 1024; index += 1) {
    value /= 1024;
    unit = units[index];
  }
  return `${value.toFixed(value >= 10 ? 1 : 2)} ${unit}`;
}

/** Returns a recognizable digest prefix for human progress output. */
function shortSha(sha256: string): string {
  return `${sha256.slice(0, 12)}…`;
}
