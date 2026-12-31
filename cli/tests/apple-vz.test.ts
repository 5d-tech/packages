// The Apple VM routes a narrow model API over vsock. These checks need no Mac or guest.
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentManifest } from "@axe-protocol/core";
import { z } from "zod";
import { activateAppleRuntime } from "../src/cli/appleInstall";
import { inferenceRoute, modelBase, modelBroker } from "../src/cli/appleModel";
import { runtimeDirectory } from "../src/cli/appleRuntime";
import { appleShares, bootShim, checkApplePolicy } from "../src/cli/appleVz";
import {
  localGuest,
  localGuestOptions,
  platformImage,
} from "../src/cli/localGuest";
import {
  buildGuestEnv,
  modelApiSecret,
  platformRuntimeSecret,
} from "../src/cli/run";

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
    { ...mac, kernel: "" },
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
  checkApplePolicy(
    { ...options, workspace: ".", mounts: ["./src:/code"] },
    manifest,
  );
  for (const override of [
    { pull: true },
    { apiUrl: " " },
    { fromExport: "chat.zip" },
  ])
    expect(() =>
      checkApplePolicy({ ...options, ...override }, manifest),
    ).toThrow();
  checkApplePolicy(
    { bundleOrDir: "agent.axe", runtimeProfile: "profile", internet: true },
    { ...manifest, network: "*" },
  );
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

/** Stage the same files as prepare.sh with small stand-ins for the helper, kernel and disk. */
async function stageRuntime(
  home: string,
  version: string,
  index = fixtureIndex([arm, amd]),
) {
  const stage = await mkdtemp(join(home, "install-"));
  const seed = join(stage, "images", index.digest);
  await mkdir(join(stage, "images"));
  await writeFile(join(stage, "image"), index.ref);
  await writeFile(`${seed}.json`, index.raw);
  await writeFile(
    `${seed}.receipt.json`,
    JSON.stringify({
      image: `${repo}@${amd.digest}`,
      shim: bootShim,
      disk: "c".repeat(64),
    }),
  );
  for (const path of [
    join(stage, "aex-vz"),
    join(stage, "vmlinux"),
    `${seed}.ext4`,
  ])
    await writeFile(path, version);
  return { stage, ...index };
}

/** An active or already selected runtime must have a complete matching set. */
async function expectRuntime(dir: string, digest: string, version: string) {
  for (const name of ["aex-vz", "vmlinux", `images/${digest}.ext4`])
    expect(await readFile(join(dir, name), "utf8")).toBe(version);
}

test.skipIf(process.platform === "win32")(
  "failed Apple installs leave the active generation intact, including a first install and a legacy upgrade",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "aex-activate-"));
    const marker = join(home, "installed");
    try {
      for (const previous of [undefined, "", "active"]) {
        if (previous === "") await writeFile(marker, "");
        if (previous === "active") {
          const good = await stageRuntime(home, "good");
          activateAppleRuntime(home, good.stage, good.ref);
        }
        const before = await readFile(marker, "utf8").catch(() => undefined);
        const selected = runtimeDirectory(home);
        for (const fault of ["missing kernel", "marker collision"]) {
          const bad = await stageRuntime(home, "bad");
          if (fault === "missing kernel") await rm(join(bad.stage, "vmlinux"));
          // Fail the exclusive marker write after all four moves into the new directory.
          else await writeFile(join(bad.stage, "installed"), "occupied");
          expect(() =>
            activateAppleRuntime(home, bad.stage, bad.ref),
          ).toThrow();
          expect(await readFile(marker, "utf8").catch(() => undefined)).toBe(
            before,
          );
          expect(runtimeDirectory(home)).toBe(selected);
          if (previous === "active")
            await expectRuntime(selected, bad.digest, "good");
        }
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32")(
  "Apple upgrades pin in-flight runs and preserve other prepared image selections",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "aex-versions-"));
    try {
      const first = await stageRuntime(home, "first");
      activateAppleRuntime(home, first.stage, first.ref);
      const pinned = runtimeDirectory(home);
      const replacement = await stageRuntime(home, "replacement");
      activateAppleRuntime(home, replacement.stage, replacement.ref);
      expect(runtimeDirectory(home)).not.toBe(pinned);
      const other = await stageRuntime(home, "other", fixtureIndex([amd, arm]));
      activateAppleRuntime(home, other.stage, other.ref);
      await expectRuntime(pinned, first.digest, "first");
      await expectRuntime(
        runtimeDirectory(home, first.ref),
        first.digest,
        "replacement",
      );
      await expectRuntime(runtimeDirectory(home), other.digest, "other");
      const host = { ...mac, home, kernel: undefined };
      for (const image of [undefined, first.ref, other.ref]) {
        const opts = { ...options, image, imageResolver: async () => null };
        const launch = await localGuestOptions(opts, manifest, host);
        expect(launch.sandboxFactory).toBeDefined();
        const native = await localGuestOptions(
          opts,
          { ...manifest, env: { requires: [] } },
          host,
        );
        expect(native.image).toBe(`${repo}@${arm.digest}`);
      }
      const bad = join(home, "installed");
      for (const body of [
        "[",
        "[]",
        JSON.stringify([{ directory: "../other", digest: first.digest }]),
      ]) {
        await writeFile(bad, body);
        expect(() => runtimeDirectory(home)).toThrow();
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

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
    const receipt = {
      image: `${repo}@${amd.digest}`,
      shim: bootShim,
      disk: "c".repeat(64),
    };
    const path = `${seed}.receipt.json`;
    await expect(localGuestOptions(opts, manifest, host)).rejects.toThrow(
      "receipt",
    );
    for (const change of [
      { image: `${repo}@${arm.digest}` },
      { shim: "old" },
      { disk: "" },
    ]) {
      await writeFile(path, JSON.stringify({ ...receipt, ...change }));
      await expect(localGuestOptions(opts, manifest, host)).rejects.toThrow(
        "receipt",
      );
    }
    await writeFile(path, JSON.stringify(receipt));
    const translated = await localGuestOptions(
      { ...override, image: ref },
      manifest,
      host,
    );
    expect(translated.image).toBe(`${repo}@${amd.digest}`);
    expect(translated.sandboxFactory).toBeDefined();
    await expect(
      localGuestOptions({ ...opts, workspace: "." }, manifest, host),
    ).rejects.toThrow("aex apple-vm install");
    await expect(
      localGuestOptions(
        { ...opts, image: fixtureIndex([amd]).ref },
        manifest,
        host,
      ),
    ).rejects.toThrow("No prepared");
    const online = await localGuestOptions(
      { ...opts, internet: true },
      manifest,
      host,
    );
    expect(online.appleVz).toBe(true);
    expect(online.sandboxFactory).toBeDefined();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("Apple shares keep session folders separate from ordered project mounts", () => {
  const workspace = { hostPath: "/checkout", guestPath: "/workspace" };
  const extra = { hostPath: "/extra", guestPath: "/work/other project" };
  for (const projects of [[workspace, extra], [extra]]) {
    for (const internetOff of [undefined, spec.internetOff]) {
      const shares = appleShares({
        ...spec,
        internetOff,
        mounts: [...projects, ...mounts],
        env: { ...env, AEX_PROJECT_DIR: projects[0]?.guestPath },
      });
      expect(shares).toEqual({
        session: ["/session/state", "/session/files"],
        projects,
      });
    }
  }
  expect(() =>
    appleShares({ ...spec, mounts: [workspace, ...mounts] }),
  ).toThrow("first share");
  for (const guestPath of [
    "/",
    "relative",
    "/x/../app",
    "/mnt/state/child",
    "/mnt",
    "/mnt/bundle",
    "/rosetta",
    "/guest.py",
    "/init",
    "/usr/local/lib",
    "/workspace/nested",
    "/workspace",
  ]) {
    expect(() =>
      appleShares({
        ...spec,
        env: { ...env, AEX_PROJECT_DIR: workspace.guestPath },
        mounts: [workspace, { ...extra, guestPath }, ...mounts],
      }),
    ).toThrow();
  }
});

test("Apple shares require both session folders and enforce the service policy", () => {
  for (const internetOff of [undefined, spec.internetOff])
    expect(appleShares({ ...spec, internetOff })).toEqual({
      session: ["/session/state", "/session/files"],
      projects: [],
    });
  for (const diff of [
    { mounts: [] },
    { mounts: [...mounts].reverse() },
    { mounts: [...mounts, { hostPath: "/x", guestPath: "/project" }] },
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

test("the required disk receipt changes whenever the guest boot code changes", async () => {
  const hash = createHash("sha256");
  for (const file of ["init.c", "guest.py"]) {
    hash.update(await readFile(join(import.meta.dir, "../prototype/vz", file)));
  }
  expect(hash.digest("hex")).toBe(bootShim);
});

test("model limits reject excess work and recover after a stalled request", async () => {
  const seen: string[] = [];
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const text = await req.text();
      seen.push(text);
      if (text === "feed") {
        return new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              for (let n = 0; n < 5; n++) {
                controller.enqueue(Buffer.from("event\n"));
                await Bun.sleep(80);
              }
              controller.close();
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      if (text === "wait") {
        started.resolve();
        await finish.promise;
      }
      return new Response("ok");
    },
  });
  const broker = modelBroker(provider.url, undefined, {
    concurrent: 1,
    bodyBytes: 4,
    idleMs: 250,
  });
  try {
    broker.listen(0, "127.0.0.1");
    await once(broker, "listening");
    const { port } = z.object({ port: z.number() }).parse(broker.address());
    const post = (body: string | ReadableStream<Uint8Array>) =>
      fetch(`http://127.0.0.1:${port}/v1/responses`, {
        method: "POST",
        body,
      });
    expect((await post("large")).status).toBe(413);
    const chunks = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.from("123"));
        controller.enqueue(Buffer.from("45"));
        controller.close();
      },
    });
    expect((await post(chunks)).status).toBe(413);
    const waiting = post("wait");
    await started.promise;
    expect((await post("busy")).status).toBe(429);
    expect((await waiting).status).toBe(504);
    expect(await (await post("ok")).text()).toBe("ok");
    // The total stream duration exceeds the idle limit.
    expect(await (await post("feed")).text()).toBe("event\n".repeat(5));
    expect(seen).toEqual(["wait", "ok", "feed"]);
  } finally {
    finish.resolve();
    broker.close();
    provider.stop(true);
  }
});

test("a local PIC requires both exact host endpoints and an authorized port", () => {
  const origin = "http://host.microsandbox.internal:8000";
  const runtime = new URL(origin + "/rt");
  const tokens = new URL(origin + "/tokens");
  const secret = platformRuntimeSecret(tokens.href, runtime.href, "test");
  for (const [models, rt, port] of [
    [tokens, runtime, 8001],
    [tokens, runtime, undefined],
    [tokens, new URL("/other", runtime), 8000],
    [new URL("/other", tokens), runtime, 8000],
    [new URL(base), runtime, 8000],
    [new URL(base), new URL("https://other.example/rt"), undefined],
  ] as const) {
    expect(() =>
      modelBroker(models, secret, {}, { runtime: rt, localPort: port }),
    ).toThrow();
  }
  const pic = { runtime, localPort: 8000 };
  for (const auth of [undefined, { ...secret, allowedHosts: [] }])
    expect(() => modelBroker(tokens, auth, {}, pic)).toThrow("credential");
  const remote = modelApiSecret(base, "secret");
  expect(() =>
    modelBroker(
      new URL(base),
      remote,
      {},
      { runtime: new URL("https://other.example/rt") },
    ),
  ).toThrow("credential");
});

test("PIC accepts only the authenticated protocol routes, methods and headers", async () => {
  const paths: string[] = [];
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      paths.push(
        [
          req.method,
          new URL(req.url).pathname,
          req.headers.get("authorization"),
          req.headers.get("mcp-name"),
          req.headers.get("cookie"),
        ].join("|"),
      );
      return Response.json({});
    },
  });
  const origin = "http://host.microsandbox.internal:" + upstream.port;
  const runtime = new URL(origin + "/rt");
  const tokens = new URL(origin + "/tokens");
  const secret = platformRuntimeSecret(tokens.href, runtime.href, "test");
  const broker = modelBroker(
    tokens,
    secret,
    {},
    { runtime, localPort: upstream.port },
  );
  try {
    broker.listen(0, "127.0.0.1");
    await once(broker, "listening");
    const { port } = z.object({ port: z.number() }).parse(broker.address());
    const local = "http://127.0.0.1:" + port;
    const auth = {
      authorization: "Bearer " + secret.placeholder,
      "mcp-name": "info",
      cookie: "guest=secret",
    };
    const expected: string[] = [];
    for (const path of [
      "/rt/mcp",
      "/v1/models",
      "/v1/chat/completions",
      "/v1/images/generations",
      "/v1/images/edits",
      "/v1/audio/speech",
      "/v1/systemone",
    ]) {
      const method = path === "/v1/models" ? "GET" : "POST";
      const response = await fetch(local + path, { method, headers: auth });
      expect(response.status).toBe(200);
      const rt = path === "/rt/mcp";
      expected.push(
        [
          method,
          rt ? path : path.replace("/v1", "/tokens"),
          "Bearer test",
          rt ? "info" : "",
          "",
        ].join("|"),
      );
      for (const change of [
        { method: "DELETE" },
        { headers: new Headers() },
        { headers: { authorization: "Bearer other" } },
      ])
        expect(
          (await fetch(local + path, { method, headers: auth, ...change }))
            .status,
        ).toBe(403);
    }
    for (const path of [
      "/rt/mcp?next=1",
      "/rt/mcp/",
      "/rt/%6dcp",
      "/v1/responses",
      "/v1/models",
      "/other",
    ])
      expect(
        (await fetch(local + path, { method: "POST", headers: auth })).status,
      ).toBe(403);
    expect(
      (
        await fetch(local + "/rt/mcp", {
          method: "POST",
          headers: { ...auth, origin: "https://other.example" },
        })
      ).status,
    ).toBe(403);
    expect(paths).toEqual(expected);
  } finally {
    broker.close();
    upstream.stop(true);
  }
});
