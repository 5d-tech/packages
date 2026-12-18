// Security and lifecycle tests for remote bundle resolution, download, and
// caching. Tests use a mocked typed RPC plus real local HTTP response streams;
// no backend, object store, or microsandbox daemon is required.

import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_COMPRESSED_BUNDLE_BYTES } from "@axe-protocol/core";
import { packDirToBytes } from "../src/cli/bundleStaging";
import { hashFile } from "../src/cli/fileHash";
import type {
  AppServiceClient,
  ResolveBundleDownloadResponse,
} from "../src/cli/platformApi";
import { Code, PlatformError } from "../src/cli/platformApi";
import {
  type RemoteBundleOptions,
  resolveAndFetchRemoteBundle,
} from "../src/cli/remoteBundle";
import type { RemoteRef } from "../src/cli/remoteRef";
import { terminalSafeMetadata } from "../src/cli/terminalText";
import { stubFetch } from "./support/fetch";

const REF: RemoteRef = {
  kind: "handle",
  owner: "erik",
  name: "remote-agent",
  display: "@erik/remote-agent",
};

let root: string;
let validBytes: Uint8Array;
let validSha256: string;
const servers: Array<ReturnType<typeof Bun.serve>> = [];

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "aex-remote-bundle-test-"));
  const source = join(root, "source");
  await mkdir(source);
  await writeFile(
    join(source, "agent.json"),
    `{"name":"remote-agent","version":"1.2.3","manifestVersion":1,"entrypoint":"bun agent.js"}\n`,
  );
  await writeFile(join(source, "SOUL.md"), "a remote soul\n");
  await writeFile(join(source, "agent.js"), "");
  validBytes = (await packDirToBytes(source)).bytes;
  const validPath = join(root, "valid.axe");
  await writeFile(validPath, validBytes);
  validSha256 = (await hashFile(validPath)).sha256;
});

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

/** Starts a local byte server and returns its opaque download URL. */
function serveBytes(bytes: Uint8Array): string {
  const server = Bun.serve({
    port: 0,
    fetch: () => new Response(bytes),
  });
  servers.push(server);
  return `http://127.0.0.1:${server.port}/bundle.axe?opaque=1`;
}

/** Produces a complete wire response, allowing one field to be made hostile. */
function responseFor(
  bytes: Uint8Array,
  downloadUrl: string,
  overrides: Partial<ResolveBundleDownloadResponse> = {},
): ResolveBundleDownloadResponse {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(bytes);
  return {
    agentId: crypto.randomUUID(),
    bundleId: crypto.randomUUID(),
    name: "remote-agent",
    version: "1.2.3",
    sha256: hasher.digest("hex"),
    sizeBytes: BigInt(bytes.byteLength),
    downloadUrl,
    expiresAt: {
      seconds: BigInt(Math.floor(Date.now() / 1000) + 600),
      nanos: 0,
    },
    ...overrides,
  } as ResolveBundleDownloadResponse;
}

/** Makes the narrow RPC client surface consumed by remoteBundle.ts. */
function clientReturning(
  response: ResolveBundleDownloadResponse,
): NonNullable<RemoteBundleOptions["client"]> {
  return {
    resolveBundleDownload: async () => response,
  } as unknown as Pick<AppServiceClient, "resolveBundleDownload">;
}

test("streams, verifies, validates, and atomically caches a bundle", async () => {
  const cacheDir = join(root, crypto.randomUUID());
  const logs: string[] = [];
  const response = responseFor(validBytes, serveBytes(validBytes));
  const result = await resolveAndFetchRemoteBundle(REF, {
    cacheDir,
    client: clientReturning(response),
    log: (line) => logs.push(line),
  });

  expect(result.bundlePath).toBe(join(cacheDir, `${validSha256}.axe`));
  expect(Array.from(await Bun.file(result.bundlePath).bytes())).toEqual(
    Array.from(validBytes),
  );
  expect((await stat(cacheDir)).mode & 0o777).toBe(0o700);
  expect((await stat(result.bundlePath)).mode & 0o777).toBe(0o600);
  expect(
    (await readdir(cacheDir)).some((name) => name.includes(".partial-")),
  ).toBe(false);
  expect(logs.join("\n")).toContain("verified");
});

test("an open bundle resolves and downloads without a platform login or Authorization header", async () => {
  const requests: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      expect(request.headers.get("authorization")).toBeNull();
      const url = new URL(request.url);
      requests.push(url.pathname);
      if (url.pathname === "/open.axe") return new Response(validBytes);
      expect(url.pathname).toBe(
        "/api/v1/rpc/silver.v1.AppService/ResolveBundleDownload",
      );
      expect(await request.json()).toMatchObject({
        handle: { owner: REF.owner, name: REF.name },
      });
      const contract = responseFor(validBytes, `${url.origin}/open.axe`);
      return Response.json({
        ...contract,
        sizeBytes: String(validBytes.byteLength),
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      });
    },
  });
  servers.push(server);
  const result = await resolveAndFetchRemoteBundle(REF, {
    platformResolver: async () => `http://127.0.0.1:${server.port}`,
    credentialLoader: async () => null,
    cacheDir: join(root, crypto.randomUUID()),
    log: () => {},
  });
  expect(result.sha256).toBe(validSha256);
  expect(requests).toEqual([
    "/api/v1/rpc/silver.v1.AppService/ResolveBundleDownload",
    "/open.axe",
  ]);
});

test("a valid cache hit re-hashes locally and skips the byte request", async () => {
  const cacheDir = join(root, crypto.randomUUID());
  await mkdir(cacheDir, { recursive: true });
  const finalPath = join(cacheDir, `${validSha256}.axe`);
  await writeFile(finalPath, validBytes);
  let fetched = false;
  const result = await resolveAndFetchRemoteBundle(REF, {
    cacheDir,
    client: clientReturning(
      responseFor(validBytes, "https://unused.example/bundle.axe"),
    ),
    fetchImpl: stubFetch(async () => {
      fetched = true;
      throw new Error("cache hit must not fetch");
    }),
    log: () => {},
  });

  expect(result.bundlePath).toBe(finalPath);
  expect(fetched).toBe(false);
  expect((await stat(finalPath)).mode & 0o777).toBe(0o600);
});

test("a corrupted cache entry is removed and downloaded again", async () => {
  const cacheDir = join(root, crypto.randomUUID());
  await mkdir(cacheDir, { recursive: true });
  const finalPath = join(cacheDir, `${validSha256}.axe`);
  await writeFile(finalPath, "corrupt");
  let requests = 0;
  const url = serveBytes(validBytes);
  const result = await resolveAndFetchRemoteBundle(REF, {
    cacheDir,
    client: clientReturning(responseFor(validBytes, url)),
    fetchImpl: stubFetch(async (input, init) => {
      requests += 1;
      return fetch(input, init);
    }),
    log: () => {},
  });

  expect(requests).toBe(1);
  expect(Array.from(await Bun.file(result.bundlePath).bytes())).toEqual(
    Array.from(validBytes),
  );
});

test("--no-cache uses owner-only temporary storage and cleanup removes it", async () => {
  const tempParent = join(root, crypto.randomUUID());
  await mkdir(tempParent);
  const cacheDir = join(root, crypto.randomUUID());
  const response = responseFor(validBytes, serveBytes(validBytes));
  const result = await resolveAndFetchRemoteBundle(REF, {
    cacheDir,
    client: clientReturning(response),
    noCache: true,
    tempDir: tempParent,
    log: () => {},
  });

  expect((await stat(result.bundlePath)).mode & 0o777).toBe(0o600);
  await expect(stat(cacheDir)).rejects.toThrow();
  await result.cleanup();
  await expect(stat(result.bundlePath)).rejects.toThrow();
  expect(await readdir(tempParent)).toEqual([]);
});

test("rejects oversized contracts before starting a byte request", async () => {
  let fetched = false;
  const response = responseFor(
    validBytes,
    "https://unused.example/bundle.axe",
    {
      sizeBytes: BigInt(MAX_COMPRESSED_BUNDLE_BYTES) + 1n,
    },
  );
  await expect(
    resolveAndFetchRemoteBundle(REF, {
      cacheDir: join(root, crypto.randomUUID()),
      client: clientReturning(response),
      fetchImpl: stubFetch(async () => {
        fetched = true;
        return new Response(validBytes);
      }),
      log: () => {},
    }),
  ).rejects.toThrow(/remote bundle size/);
  expect(fetched).toBe(false);
});

test("aborts when the stream exceeds the advertised size and removes partials", async () => {
  const cacheDir = join(root, crypto.randomUUID());
  const response = responseFor(validBytes, serveBytes(validBytes), {
    sizeBytes: 1n,
  });
  await expect(
    resolveAndFetchRemoteBundle(REF, {
      cacheDir,
      client: clientReturning(response),
      log: () => {},
    }),
  ).rejects.toThrow(/exceeded advertised size/);
  expect(await readdir(cacheDir)).toEqual([]);
});

test("hash mismatches fail closed and remove partials", async () => {
  const cacheDir = join(root, crypto.randomUUID());
  const response = responseFor(validBytes, serveBytes(validBytes), {
    sha256: "0".repeat(64),
  });
  await expect(
    resolveAndFetchRemoteBundle(REF, {
      cacheDir,
      client: clientReturning(response),
      log: () => {},
    }),
  ).rejects.toThrow(/integrity check failed/);
  expect(await readdir(cacheDir)).toEqual([]);
});

test("bundle validation failures use the shared typed issue rendering", async () => {
  const invalidBytes = new Uint8Array([1, 2, 3, 4]);
  const cacheDir = join(root, crypto.randomUUID());
  await expect(
    resolveAndFetchRemoteBundle(REF, {
      cacheDir,
      client: clientReturning(
        responseFor(invalidBytes, serveBytes(invalidBytes)),
      ),
      log: () => {},
    }),
  ).rejects.toThrow(/downloaded bundle failed validation:\n {2}ZIP_STRUCTURE:/);
  expect(await readdir(cacheDir)).toEqual([]);
});

test("rejects malformed server metadata before using it in a cache path", async () => {
  const cacheDir = join(root, crypto.randomUUID());
  const response = responseFor(validBytes, serveBytes(validBytes), {
    sha256: "../../not-a-digest",
  });
  await expect(
    resolveAndFetchRemoteBundle(REF, {
      cacheDir,
      client: clientReturning(response),
      log: () => {},
    }),
  ).rejects.toThrow(/invalid sha256/);
  await expect(stat(cacheDir)).rejects.toThrow();
});

test("rejects malformed expiry metadata before downloading", async () => {
  const cacheDir = join(root, crypto.randomUUID());
  const response = responseFor(validBytes, serveBytes(validBytes), {
    expiresAt: {
      seconds: 1n,
      nanos: 1_000_000_000,
    },
  });
  await expect(
    resolveAndFetchRemoteBundle(REF, {
      cacheDir,
      client: clientReturning(response),
      log: () => {},
    }),
  ).rejects.toThrow(/missing metadata/);
  await expect(stat(cacheDir)).rejects.toThrow();
});

test("escapes terminal and bidi controls in remote metadata", () => {
  expect(terminalSafeMetadata("name\u001b[2J\n\u202eversion")).toBe(
    "name\\u001b[2J\\u000a\\u202eversion",
  );
});

test("maps backend NotFound without revealing private-agent existence", async () => {
  const client = {
    resolveBundleDownload: async () => {
      throw new PlatformError("bundle not found", Code.NotFound);
    },
  } as unknown as Pick<AppServiceClient, "resolveBundleDownload">;
  await expect(
    resolveAndFetchRemoteBundle(REF, { client, log: () => {} }),
  ).rejects.toThrow(
    "no public agent @erik/remote-agent — check the ref, or `aex login` if it's yours",
  );
});

test("maps backend FailedPrecondition to the not-downloadable message", async () => {
  const client: Pick<AppServiceClient, "resolveBundleDownload"> = {
    resolveBundleDownload: async () => {
      throw new PlatformError(
        "the owner of this agent does not allow downloading its bundle",
        Code.FailedPrecondition,
      );
    },
  };
  await expect(
    resolveAndFetchRemoteBundle(REF, { client, log: () => {} }),
  ).rejects.toThrow(
    "@erik/remote-agent cannot be downloaded: its owner lets people use it only on its platform — `aex login` if it's yours",
  );
});
