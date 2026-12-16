// The Apple VM routes a narrow model API over vsock. These checks need no Mac or guest.
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentManifest } from "@axe-protocol/core";
import { z } from "zod";
import { inferenceRoute, modelBase, modelBroker } from "../src/cli/appleModel";
import { appleShares, checkApplePolicy } from "../src/cli/appleVz";
import {
  localGuest,
  localGuestOptions,
  platformImage,
} from "../src/cli/localGuest";
import { buildGuestEnv, modelApiSecret } from "../src/cli/run";

const base = "https://provider.example/v1";
const env = buildGuestEnv({ apiUrl: base, hasAuthSecret: true });
const mounts = [
  { hostPath: "/session/state", guestPath: env.STATE_ROOT },
  { hostPath: "/session/files", guestPath: env.FILES_ROOT },
];
const spec = {
  mounts,
  env,
  internetOff: { allowedUrls: [base] },
  guestPort: 8082,
};

const target = "linux/amd64-glibc";
const manifest: Pick<AgentManifest, "env" | "network"> = {
  network: "none",
  env: { requires: [], target },
};
const options = { bundleOrDir: "agent.axe", apiUrl: base };
const mac = {
  platform: "darwin",
  arch: "arm64",
  home: tmpdir(),
  kernel: join(tmpdir(), "kernel"),
};

test("only an opted-in Apple silicon host can select translation", () => {
  for (const host of [
    { ...mac, platform: "linux" },
    { ...mac, arch: "x64" },
    { ...mac, platform: "win32" },
  ]) {
    expect(localGuest(target, false, host)).toBe("default");
    expect(localGuest(undefined, false, host)).toBe("default");
    expect(() => localGuest(target, true, host)).toThrow("Apple silicon");
  }
  expect(localGuest(target, false, { ...mac, home: undefined })).toBe(
    "default",
  );
  for (const host of [
    { ...mac, kernel: undefined },
    { ...mac, home: "relative" },
    { ...mac, kernel: "relative" },
  ])
    expect(() => localGuest(target, false, host)).toThrow("absolute");
  expect(localGuest(undefined, false, mac)).toBe("arm64");
  expect(localGuest(target, false, mac)).toBe("amd64");
  expect(localGuest(undefined, true, mac)).toBe("amd64");
});

test("unsupported Apple requests fail before a session starts", () => {
  checkApplePolicy(options, manifest);
  for (const override of [
    { internet: true },
    { pull: true },
    { apiUrl: " " },
    { runtimeProfile: "profile" },
    { mounts: ["project"] },
    { workspace: "." },
    { fromExport: "chat.zip" },
  ])
    expect(() =>
      checkApplePolicy({ ...options, ...override }, manifest),
    ).toThrow();
  expect(() =>
    checkApplePolicy(options, { ...manifest, network: "*" }),
  ).toThrow("network");
  expect(() =>
    checkApplePolicy(options, {
      ...manifest,
      env: { ...manifest.env, resources: { diskMiB: 64 } },
    }),
  ).toThrow("disk");
});

const arm = {
  platform: { os: "linux", architecture: "arm64" },
  digest: `sha256:${"a".repeat(64)}`,
};
const amd = {
  platform: { os: "linux", architecture: "amd64" },
  digest: `sha256:${"b".repeat(64)}`,
};
const repo = "registry.example/guest";

/** Hash the exact bytes Docker would cache for a multi-platform release. */
function fixtureIndex(manifests: (typeof arm)[]) {
  const raw = Buffer.from(JSON.stringify({ schemaVersion: 2, manifests }));
  const digest = createHash("sha256").update(raw).digest("hex");
  return { raw, digest, ref: `${repo}@sha256:${digest}` };
}

test("the pinned index must authenticate one unambiguous Linux member", () => {
  for (const entry of [arm, amd]) {
    const arch = entry === arm ? "arm64" : "amd64";
    for (const manifests of [
      [entry, entry],
      [],
      [{ ...entry, platform: { ...entry.platform, os: "windows" } }],
    ]) {
      const { raw, digest } = fixtureIndex(manifests);
      expect(() => platformImage(raw, digest, repo, arch)).toThrow(
        "Expected one",
      );
    }
    const { raw, digest } = fixtureIndex([amd, arm]);
    expect(() =>
      platformImage(Buffer.concat([raw, Buffer.from(" ")]), digest, repo, arch),
    ).toThrow("digest mismatch");
    expect(platformImage(raw, digest, repo, arch)).toBe(
      `${repo}@${entry.digest}`,
    );
  }
});

test("both backends use one prepared release and respect the caller's image selection", async () => {
  const home = await mkdtemp(join(tmpdir(), "aex-index-"));
  const host = { ...mac, home, kernel: join(home, "kernel") };
  const { raw, digest, ref } = fixtureIndex([arm, amd]);
  const seed = join(home, "images", digest);
  const portable = { ...manifest, env: { requires: [] } };
  const opts = { ...options, imageResolver: async () => null };
  try {
    await mkdir(join(home, "images"));
    await writeFile(join(home, "image"), ref);
    await writeFile(`${seed}.json`, raw);
    for (const path of [host.kernel, join(home, "aex-vz"), `${seed}.ext4`])
      await writeFile(path, "");
    const native = await localGuestOptions(opts, portable, host);
    expect(native.image).toBe(`${repo}@${arm.digest}`);
    expect(native.sandboxFactory).toBeUndefined();
    const override = { ...opts, imageResolver: async () => "other:tag" };
    expect((await localGuestOptions(override, portable, host)).image).toBe(
      "other:tag",
    );
    await expect(localGuestOptions(override, manifest, host)).rejects.toThrow(
      "pinned",
    );
    const translated = await localGuestOptions(
      { ...override, image: ref },
      manifest,
      host,
    );
    expect(translated.image).toBe(`${repo}@${amd.digest}`);
    expect(translated.sandboxFactory).toBeDefined();
    await expect(
      localGuestOptions(
        { ...opts, image: fixtureIndex([amd]).ref },
        manifest,
        host,
      ),
    ).rejects.toThrow("No prepared");
    await expect(
      localGuestOptions({ ...opts, internet: true }, manifest, host),
    ).rejects.toThrow("isolated");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("Apple shares expose only session state and files, without a network adapter", () => {
  expect(appleShares(spec)).toEqual(["/session/state", "/session/files"]);
  for (const diff of [
    { mounts: [] },
    { mounts: [...mounts].reverse() },
    { mounts: [...mounts, { hostPath: "/x", guestPath: "/project" }] },
    { internetOff: undefined },
    { internetOff: { allowedUrls: [] } },
    { internetOff: { allowedUrls: [base, base] } },
    { internetOff: { allowedUrls: ["https://other.example"] } },
    { env: { ...env, PIC_TOKENS_URL: "https://other.example" } },
    { env: { ...env, AGENCY_RUNTIME_URL: base } },
    { env: { ...env, RT_URL: base } },
    { env: { ...env, PIC_URL: base } },
    { guestPort: 22 },
    { diskMiB: 8192 },
    { localRuntimePort: 8000 },
  ])
    expect(() => appleShares({ ...spec, ...diff })).toThrow();
});

test("the broker permits only exact inference requests", () => {
  for (const path of ["/chat/completions", "/responses"]) {
    expect(inferenceRoute("POST", `/v1${path}`)).toBe(path);
    for (const method of ["CONNECT", "GET", "PUT", undefined])
      expect(inferenceRoute(method, `/v1${path}`)).toBeUndefined();
    for (const change of ["?x=1", "#fragment", "/", "/../other"])
      expect(inferenceRoute("POST", `/v1${path}${change}`)).toBeUndefined();
  }
  for (const path of [
    undefined,
    "/v1",
    "/",
    "//other.example",
    "https://other.example/v1/responses",
  ])
    expect(inferenceRoute("POST", path)).toBeUndefined();
});

test("a credential stays on its configured HTTPS authority and port", () => {
  const secret = modelApiSecret(base, "test-token");
  const valid = modelBroker(modelBase(base), secret);
  valid.close();
  for (const url of [
    "http://provider.example",
    "https://provider.example:8443",
    "https://other.example",
  ])
    expect(() => modelBroker(modelBase(url), secret)).toThrow("credential");
  for (const url of [
    "ftp://example.org",
    "https://user:pw@example.org",
    `${base}?key=test`,
    `${base}#test`,
  ])
    expect(() => modelBase(url)).toThrow();
});

test("the broker strips guest credentials and never follows upstream redirects", async () => {
  const received: string[] = [];
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      received.push(
        [
          new URL(req.url).pathname,
          req.headers.get("authorization"),
          req.headers.get("x-test"),
        ].join("|"),
      );
      return new Response(null, {
        status: 307,
        headers: { location: "/outside" },
      });
    },
  });
  const server = modelBroker(new URL("/fixture", upstream.url), undefined);
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = z
      .object({ port: z.number().int().positive() })
      .parse(server.address());
    const response = await fetch(
      `http://127.0.0.1:${address.port}/v1/responses`,
      {
        method: "POST",
        body: "{}",
        headers: { authorization: "Bearer guest", "x-test": "ignored" },
        redirect: "manual",
      },
    );
    expect(response.status).toBe(502);
    expect(received).toEqual(["/fixture/responses||"]);
  } finally {
    server.close();
    upstream.stop(true);
  }
});
