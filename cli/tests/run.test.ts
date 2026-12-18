// Tests for `aex run`. The pure helpers (image resolution, guest env, loopback
// detection, port picking) are unit-tested directly. The lifecycle test drives
// runLocalAgent end-to-end with a fake sandbox factory plus a real Bun.serve
// answering the Portal card, so the boot → agrt-launch → readiness → teardown sequence is
// exercised without a microsandbox daemon.

import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentManifestSchema,
  GUEST_ENV_OPTIONAL,
  GUEST_ENV_REQUIRED,
} from "@axe-protocol/core";
import {
  AgentClient,
  type AgentEvent,
  createFixtureAgent,
  type TurnContext,
  transcriptFromEvents,
} from "@portal-protocol/core/v1";
import type { NetworkPolicy } from "microsandbox";
import { packDirToBytes } from "../src/cli/bundleStaging";
import { createChatController } from "../src/cli/chatCommand";
import type { ConnectorRef } from "../src/cli/connectors";
import { isHostLocalUrl } from "../src/cli/hostLocal";
import type {
  AppServiceClient,
  ResolveBundleDownloadResponse,
} from "../src/cli/platformApi";
import type {
  RemoteBundleOptions,
  ResolvedRemoteBundle,
} from "../src/cli/remoteBundle";
import {
  approvalWebOrigin,
  backupAndResetMicrosandboxDb,
  browserOpenCommand,
  buildGuestEnv,
  buildWebChatUrl,
  dumpAgentLog,
  ensureImageReady,
  internetOffPolicy,
  isMicrosandboxDbCorruption,
  isMicrosandboxSchemaMismatch,
  launchPermissionInputs,
  modelApiSecret,
  openWebChatPage,
  parseLocalImageRef,
  parseModelAliasArgs,
  pickFreePort,
  platformRuntimeSecret,
  printReadyBanner,
  type RunLocalAgentOptions,
  resolveImage,
  resolveProjectMounts,
  runInternet,
  runLocalAgent,
  type SandboxLike,
  type SandboxSpec,
  tailAgentLog,
  waitForHealthy,
  warnIfHostLocalApiUrl,
  webChatOrigin,
} from "../src/cli/run";
import type { RunSession } from "../src/cli/runSession";
import type { MintRuntimeSessionRequest } from "../src/cli/runtimeSession";
import { canOpenWindow, offscreenBackends } from "../src/cli/sceneRendererMode";
import { sceneMountRestriction } from "../src/cli/sceneRuntime";
import {
  lockSession,
  makeSessionFolders,
  readSessionMeta,
  sessionFolders,
  writeSessionMeta,
} from "../src/cli/sessionFolders";
import { fetchUrl, stubFetch } from "./support/fetch";

test("project mounts use independent guest paths and reject overlaps before boot", async () => {
  const host = await realpath(import.meta.dir);
  expect(
    await resolveProjectMounts({
      workspace: host,
      mounts: [`${host}:/work/second repo`],
    }),
  ).toEqual([
    { hostPath: host, guestPath: "/workspace" },
    { hostPath: host, guestPath: "/work/second repo" },
  ]);
  for (const path of [
    "/app",
    "/app/agrt",
    "/etc",
    "/etc/ssl",
    "/usr",
    "/usr/bin",
    "/usr/bin/x",
    "/bin",
    "/mnt/state/project",
    "/mnt/files",
    "/mnt",
    "/var/tmp/aex/bundle",
    "/workspace/nested",
    "/",
  ]) {
    await expect(
      resolveProjectMounts({ workspace: host, mounts: [`${host}:${path}`] }),
    ).rejects.toThrow("overlaps");
  }
  await expect(
    resolveProjectMounts({ mounts: [`${host}:relative`] }),
  ).rejects.toThrow("absolute");
  await expect(
    resolveProjectMounts({ workspace: import.meta.path }),
  ).rejects.toThrow("directory");
});

test("mounted projects may use scenes when the host renderer is outside the mount", async () => {
  const project = await mkdtemp(join(tmpdir(), "aex-scene-project-"));
  try {
    expect(
      await sceneMountRestriction([await realpath(project)]),
    ).toBeUndefined();
    const renderer = await realpath(
      join(import.meta.dir, "../../tools/terminal-scene"),
    );
    expect(await sceneMountRestriction([renderer])).toContain(
      "VM can write host renderer files",
    );
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test("auto tries Pixel first and keeps the local Rex raw fallback", () => {
  const rex = { REX_BLOCK: "scene" };
  const ssh = { ...rex, SSH_TTY: "/dev/pts/0" };
  expect(offscreenBackends("auto", rex, "darwin")).toEqual(["pixel", "raw"]);
  expect(offscreenBackends("auto", {}, "darwin")).toEqual(["pixel"]);
  expect(offscreenBackends("auto", ssh, "darwin")).toEqual(["pixel"]);
  expect(offscreenBackends("auto", rex, "linux")).toEqual(["pixel"]);
  expect(offscreenBackends("auto", {}, "win32")).toEqual([]);
  expect(offscreenBackends("raw", rex, "darwin")).toEqual(["raw"]);
  expect(offscreenBackends("raw", ssh, "darwin")).toEqual([]);
  expect(offscreenBackends("png", rex, "darwin")).toEqual([]);
  expect(offscreenBackends("pixel", rex, "darwin")).toEqual(["pixel"]);
  expect(offscreenBackends("window", rex, "darwin")).toEqual([]);
});

test("a scene window opens only on a local display", () => {
  expect(canOpenWindow({}, "darwin")).toBe(true);
  expect(canOpenWindow({ SSH_CONNECTION: "1 2 3 4" }, "darwin")).toBe(false);
  expect(canOpenWindow({}, "linux")).toBe(false);
  expect(canOpenWindow({ WAYLAND_DISPLAY: "wayland-0" }, "linux")).toBe(true);
  expect(canOpenWindow({ DISPLAY: ":0" }, "win32")).toBe(true);
});

test("a Pixel presenter symlink cannot load host code from a writable guest mount", async () => {
  const root = await mkdtemp(join(tmpdir(), "aex-pixel-runtime-"));
  const previous = process.env.AEX_SCENE_RUNTIME;
  try {
    const runtime = join(root, "runtime");
    const project = join(root, "project");
    await mkdir(runtime);
    await mkdir(project);
    await writeFile(join(project, "binding.node"), "");
    await symlink(join(project, "binding.node"), join(runtime, "pixel.node"));
    process.env.AEX_SCENE_RUNTIME = runtime;
    expect(
      await sceneMountRestriction([await realpath(project)], "pixel"),
    ).toContain("VM can write host renderer files");
    // A scene window runs the same Electron runtime.
    await symlink(
      project,
      join(
        runtime,
        process.platform === "darwin" ? "Electron.app" : "electron",
      ),
    );
    expect(
      await sceneMountRestriction([await realpath(project)], "window"),
    ).toContain("VM can write host renderer files");
    if (process.platform === "darwin" || process.platform === "linux")
      expect(await sceneMountRestriction([await realpath(project)])).toContain(
        "VM can write host renderer files",
      );
  } finally {
    if (previous === undefined) delete process.env.AEX_SCENE_RUNTIME;
    else process.env.AEX_SCENE_RUNTIME = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test("resolveImage rewrites local:// to the insecure local registry", () => {
  expect(resolveImage("local://silver/agrt:dev")).toEqual({
    image: "localhost:5050/silver/agrt:dev",
    insecure: true,
    pull: "always",
  });
});

test("resolveImage passes a normal image through as secure with if-missing by default", () => {
  expect(resolveImage("ghcr.io/5d-tech/silver/agrt:latest")).toEqual({
    image: "ghcr.io/5d-tech/silver/agrt:latest",
    insecure: false,
    pull: "if-missing",
  });
});

test("resolveImage pulls non-local images with always only when --pull is set", () => {
  const pinned = `ghcr.io/5d-tech/silver/agrt@sha256:${"a".repeat(64)}`;
  expect(resolveImage(pinned).pull).toBe("if-missing");
  expect(resolveImage("ghcr.io/5d-tech/silver/agrt").pull).toBe("if-missing");
  expect(
    resolveImage("ghcr.io/5d-tech/silver/agrt:latest", { pull: true }).pull,
  ).toBe("always");
});

test("isMicrosandboxDbCorruption matches only confirmed SQLite corruption, not schema mismatches", () => {
  expect(
    isMicrosandboxDbCorruption(
      "connect to /tmp/msb.db: error returned from database: (code: 26) file is not a database",
    ),
  ).toBe(true);
  expect(isMicrosandboxDbCorruption("database disk image is malformed")).toBe(
    true,
  );
  const schemaMsg =
    'runtime error: database schema is newer than this msb binary; applied migration "m20260719" is not in this binary\'s migration prefix';
  expect(isMicrosandboxDbCorruption(schemaMsg)).toBe(false);
  expect(isMicrosandboxSchemaMismatch(schemaMsg)).toBe(true);
  expect(isMicrosandboxDbCorruption("connection refused")).toBe(false);
  expect(isMicrosandboxSchemaMismatch("connection refused")).toBe(false);
});

test("backupAndResetMicrosandboxDb backs up msb.db and -wal, removes -shm, and keeps other files", async () => {
  const root = await mkdtemp(join(tmpdir(), "aex-msb-reset-"));
  try {
    const dbDir = join(root, "db");
    await mkdir(dbDir, { recursive: true });
    await writeFile(join(dbDir, "msb.db"), "corrupt");
    await writeFile(join(dbDir, "msb.db-wal"), "wal");
    await writeFile(join(dbDir, "msb.db-shm"), "shm");
    await writeFile(join(dbDir, "keep.txt"), "keep");

    const { dbDir: returned, backupPath } = await backupAndResetMicrosandboxDb(
      root,
      12345,
    );
    expect(returned).toBe(dbDir);
    expect(backupPath).toBe(join(dbDir, "msb.db.corrupt-12345"));
    expect(await stat(join(dbDir, "msb.db")).catch(() => null)).toBeNull();
    expect(await readFile(backupPath ?? "", "utf8")).toBe("corrupt");
    expect(await stat(join(dbDir, "msb.db-wal")).catch(() => null)).toBeNull();
    expect(await readFile(`${backupPath}-wal`, "utf8")).toBe("wal");
    expect(await stat(join(dbDir, "msb.db-shm")).catch(() => null)).toBeNull();
    expect(await readFile(join(dbDir, "keep.txt"), "utf8")).toBe("keep");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("buildGuestEnv forwards the Tokens config and sets agent defaults", () => {
  const env = buildGuestEnv({
    apiUrl: "https://api.example/v1",
    model: "my-model",
    hasAuthSecret: true,
  });
  expect(env).toEqual({
    PIC_VERSION: "2026-12-11",
    AGRT_VERSION: "2026-12-11",
    HOST: "0.0.0.0",
    PORT: "8082",
    BUNDLE_ROOT: "/var/tmp/aex/bundle",
    WORKSPACE_ROOT: "/var/tmp/aex/bundle",
    STATE_ROOT: "/mnt/state",
    FILES_ROOT: "/mnt/files",
    ARTIFACTS_ROOT: "/mnt/files",
    PIC_TOKENS_URL: "https://api.example/v1",
    TOKENS_URL: "https://api.example/v1",
    PIC_AUTH_TOKEN: "$MSB_AGRT_AUTH_TOKEN",
    AGRT_AUTH_TOKEN: "$MSB_AGRT_AUTH_TOKEN",
    TOKENS_MODEL: "my-model",
  });
  // agrt receives the bundle as a file:// arg, never via env.
  expect(env).not.toHaveProperty("BUNDLE_URL");
});

test("buildGuestEnv adds the platform runtime env and omits an unresolved model", () => {
  const env = buildGuestEnv({
    apiUrl: "https://app.example/api/tokens/v1",
    hasAuthSecret: true,
    runtimeUrl: "https://app.example/api/v1/rt",
  });
  expect(env).toEqual({
    PIC_VERSION: "2026-12-11",
    AGRT_VERSION: "2026-12-11",
    HOST: "0.0.0.0",
    PORT: "8082",
    BUNDLE_ROOT: "/var/tmp/aex/bundle",
    WORKSPACE_ROOT: "/var/tmp/aex/bundle",
    STATE_ROOT: "/mnt/state",
    FILES_ROOT: "/mnt/files",
    ARTIFACTS_ROOT: "/mnt/files",
    PIC_TOKENS_URL: "https://app.example/api/tokens/v1",
    TOKENS_URL: "https://app.example/api/tokens/v1",
    PIC_AUTH_TOKEN: "$MSB_AGRT_AUTH_TOKEN",
    AGRT_AUTH_TOKEN: "$MSB_AGRT_AUTH_TOKEN",
    AGENCY_RUNTIME_URL: "https://app.example/api/v1/rt",
    PIC_URL: "https://app.example/api/v1/rt",
    RT_URL: "https://app.example/api/v1/rt",
  });
  expect(env).not.toHaveProperty("TOKENS_MODEL");
});

test("model API secrets are scoped to the endpoint host and stay out of guest env", () => {
  expect(modelApiSecret("https://api.example:8443/v1", "sk-secret")).toEqual({
    value: "sk-secret",
    placeholder: "$MSB_AGRT_AUTH_TOKEN",
    allowedHosts: ["api.example:8443"],
    tlsPorts: [8443],
  });
  expect(
    modelApiSecret("https://api.example/v1", "sk-secret").tlsPorts,
  ).toEqual([443]);
  expect(() =>
    modelApiSecret("http://10.0.0.5:11434/v1", "local-token"),
  ).toThrow(/requires an https/);
  expect(() => modelApiSecret("file:///tmp/model", "secret")).toThrow(
    /requires an https/,
  );
});

test('runInternet: a "*" agent always has internet, a "none" agent only when the owner turns it on', () => {
  expect(runInternet({ network: "*" }, false)).toBe(true);
  expect(runInternet({ network: "none" }, false)).toBe(false);
  expect(runInternet({ network: "none" }, true)).toBe(true);
});

type PolicyRule = NetworkPolicy["rules"][number];

test("internetOffPolicy denies egress except DNS and each allowed host and port", () => {
  const { policy, tlsPorts } = internetOffPolicy([
    "https://app.example/api/tokens/v1",
    "https://app.example/api/v1/rt",
    "https://rt.example:8443/v1",
    "http://10.0.0.5:11434/v1",
    "http://[fd00::1]/v1",
  ]);
  expect(policy.defaultEgress).toBe("deny");
  // The published Portal port must still answer.
  expect(policy.defaultIngress).toBe("allow");
  const allowTcp = (
    destination: PolicyRule["destination"],
    port: number,
  ): PolicyRule => ({
    direction: "egress",
    destination,
    protocols: ["tcp"],
    ports: [{ start: port, end: port }],
    action: "allow",
  });
  expect(policy.rules).toEqual([
    {
      direction: "egress",
      destination: { kind: "group", group: "host" },
      protocols: ["udp", "tcp"],
      ports: [{ start: 53, end: 53 }],
      action: "allow",
    },
    allowTcp({ kind: "domain", domain: "app.example" }, 443),
    allowTcp({ kind: "domain", domain: "app.example" }, 443),
    allowTcp({ kind: "domain", domain: "rt.example" }, 8443),
    allowTcp({ kind: "cidr", cidr: "10.0.0.5/32" }, 11434),
    allowTcp({ kind: "cidr", cidr: "fd00::1/128" }, 80),
  ]);
  // An https host is matched by name only on an intercepted port.
  expect(tlsPorts).toEqual([443, 8443]);
  expect(() => internetOffPolicy(["not a url"])).toThrow("invalid URL");
  expect(() => internetOffPolicy(["file:///tmp/x"])).toThrow("non-http");
});

test("platformRuntimeSecret scopes the token to both the tokens and rt.v1 hosts", () => {
  // Same host: one entry, no duplicates.
  expect(
    platformRuntimeSecret(
      "https://app.example/api/tokens/v1",
      "https://app.example/api/v1/rt",
      "rt-token",
    ),
  ).toEqual({
    value: "rt-token",
    placeholder: "$MSB_AGRT_AUTH_TOKEN",
    allowedHosts: ["app.example"],
    tlsPorts: [443],
  });
  // Diverged hosts: both must substitute, else rt.v1 calls silently send the
  // placeholder instead of the token.
  expect(
    platformRuntimeSecret(
      "https://tokens.example:8443/v1",
      "https://rt.example/api/v1/rt",
      "rt-token",
    ),
  ).toEqual({
    value: "rt-token",
    placeholder: "$MSB_AGRT_AUTH_TOKEN",
    allowedHosts: ["tokens.example:8443", "rt.example"],
    tlsPorts: [8443, 443],
  });
  // No runtime URL (BYO-adjacent minimal mint): tokens host only.
  expect(
    platformRuntimeSecret("https://app.example/api/tokens/v1", undefined, "t")
      .allowedHosts,
  ).toEqual(["app.example"]);
});

test("buildGuestEnv satisfies the shared guest env parity contract", () => {
  const env = buildGuestEnv({
    apiUrl: "https://app.example/api/tokens/v1",
    model: "m",
    hasAuthSecret: true,
    runtimeUrl: "https://app.example/api/v1/rt",
  });
  const allowed = new Set<string>([
    ...GUEST_ENV_REQUIRED,
    ...GUEST_ENV_OPTIONAL,
  ]);
  expect(GUEST_ENV_REQUIRED).toContain("AGRT_VERSION");
  for (const key of GUEST_ENV_REQUIRED) {
    expect(env).toHaveProperty(key);
  }
  for (const key of Object.keys(env)) {
    expect(allowed.has(key)).toBe(true);
  }
});

test("buildGuestEnv uses a placeholder token when none is given", () => {
  const env = buildGuestEnv({
    apiUrl: "https://api.example/v1",
    model: "m",
    hasAuthSecret: false,
  });
  expect(env.AGRT_AUTH_TOKEN).toBe("local-dev");
});

test("isHostLocalUrl flags host-local URLs the guest cannot reach", () => {
  expect(isHostLocalUrl("http://localhost:11434")).toBe(true);
  expect(isHostLocalUrl("http://127.0.0.1:1234/v1")).toBe(true);
  expect(isHostLocalUrl("http://[::1]:1234")).toBe(true);
  expect(isHostLocalUrl("http://0.0.0.0:8080")).toBe(true);
  expect(isHostLocalUrl("https://api.openai.com/v1")).toBe(false);
  expect(isHostLocalUrl("http://10.0.0.5:11434")).toBe(false);
  // A non-URL never throws — just isn't host-local.
  expect(isHostLocalUrl("not a url")).toBe(false);
});

test("buildWebChatUrl defaults to the production web chat with remoteUrl", () => {
  const webUrl = buildWebChatUrl("http://localhost:18080");
  expect(webUrl).toBe(
    "https://app.agency/?remoteUrl=http%3A%2F%2Flocalhost%3A18080",
  );
});

test("buildWebChatUrl targets an explicit web origin when one is given", () => {
  const webUrl = buildWebChatUrl(
    "http://localhost:18080",
    "cs-1",
    "https://app.agency",
  );
  const parsed = new URL(webUrl);
  expect(parsed.origin).toBe("https://app.agency");
  expect(parsed.searchParams.get("remoteUrl")).toBe("http://localhost:18080");
  expect(parsed.searchParams.get("chatSessionId")).toBe("cs-1");
});

test("approvalWebOrigin sends approvals to the platform's own web app", () => {
  expect(approvalWebOrigin("https://app.agency")).toBe("https://app.agency");
});

test("approvalWebOrigin sends a local backend's approvals to the web dev server", () => {
  // Local development splits the two: backend on :3000, web app on :5173.
  expect(new URL(approvalWebOrigin("http://localhost:3000")).port).toBe("5173");
});

test("buildWebChatUrl carries the platform chat session for approval polling", () => {
  const webUrl = buildWebChatUrl("http://localhost:18080", "cs-1");
  expect(webUrl).toBe(
    "https://app.agency/?remoteUrl=http%3A%2F%2Flocalhost%3A18080&chatSessionId=cs-1",
  );
});

const noChatUrl = async () => null;

test("webChatOrigin opens the signed-in platform's web app", async () => {
  const seams = { chatResolver: noChatUrl };
  expect(
    await webChatOrigin(
      { kind: "platform", platformUrl: "https://platform.example" },
      undefined,
      seams,
    ),
  ).toBe("https://platform.example");
  expect(
    new URL(
      await webChatOrigin(
        { kind: "platform", platformUrl: "http://localhost:3000" },
        undefined,
        seams,
      ),
    ).port,
  ).toBe("5173");
});

test("webChatOrigin resolves the platform for a BYO run", async () => {
  const byo = { kind: "byo", apiUrl: "https://api.example/v1" } as const;
  const requested: (string | undefined)[] = [];
  expect(
    await webChatOrigin(byo, undefined, {
      chatResolver: noChatUrl,
      platformResolver: async (explicit) => {
        requested.push(explicit);
        return "https://app.agency";
      },
    }),
  ).toBe("https://app.agency");
  expect(
    new URL(
      await webChatOrigin(byo, "http://localhost:3000", {
        chatResolver: noChatUrl,
        platformResolver: async (explicit) => {
          requested.push(explicit);
          return explicit ?? "https://app.agency";
        },
      }),
    ).port,
  ).toBe("5173");
  expect(requested).toEqual([undefined, "http://localhost:3000"]);
});

test("webChatOrigin honors $AEX_PLATFORM_URL for a BYO run", async () => {
  const previous = process.env.AEX_PLATFORM_URL;
  process.env.AEX_PLATFORM_URL = "https://platform.example";
  try {
    expect(
      await webChatOrigin(
        { kind: "byo", apiUrl: "https://api.example/v1" },
        undefined,
        { chatResolver: noChatUrl },
      ),
    ).toBe("https://platform.example");
  } finally {
    if (previous === undefined) delete process.env.AEX_PLATFORM_URL;
    else process.env.AEX_PLATFORM_URL = previous;
  }
});

test("webChatOrigin prefers a configured chat URL over the platform", async () => {
  const chatResolver = async () => "http://localhost:5173/chat";
  let platformResolved = false;
  expect(
    await webChatOrigin(
      { kind: "byo", apiUrl: "https://api.example/v1" },
      undefined,
      {
        chatResolver,
        platformResolver: async () => {
          platformResolved = true;
          return "https://app.agency";
        },
      },
    ),
  ).toBe("http://localhost:5173/chat");
  expect(platformResolved).toBe(false);
  expect(
    await webChatOrigin(
      { kind: "platform", platformUrl: "https://app.agency" },
      undefined,
      { chatResolver },
    ),
  ).toBe("http://localhost:5173/chat");
});

test("parseLocalImageRef handles explicit and default tags", () => {
  expect(parseLocalImageRef("local://silver/agrt:dev")).toEqual({
    repository: "silver/agrt",
    tag: "dev",
  });
  expect(parseLocalImageRef("local://silver/agrt")).toEqual({
    repository: "silver/agrt",
    tag: "latest",
  });
});

test("remote images skip the local registry check", async () => {
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = stubFetch((input) => {
    calls.push(fetchUrl(input));
    return new Response();
  });

  try {
    await ensureImageReady("ghcr.io/5d-tech/silver/agrt:latest");
    expect(calls).toEqual([]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// 5D-603: the registry returns 404 for an existing index or list unless the
// client advertises its media type. Single-image manifests must still work.
test.each([
  ["OCI image manifest", "application/vnd.oci.image.manifest.v1+json"],
  [
    "Docker image manifest",
    "application/vnd.docker.distribution.manifest.v2+json",
  ],
  ["OCI image index", "application/vnd.oci.image.index.v1+json"],
  [
    "Docker manifest list",
    "application/vnd.docker.distribution.manifest.list.v2+json",
  ],
])("the local registry check accepts %s responses", async (_name, mediaType) => {
  const originalFetch = globalThis.fetch;
  const manifestPath = "/v2/silver/agrt/manifests/dev";
  const registry = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const acceptedTypes = request.headers
        .get("accept")
        ?.split(",")
        .map((type) => type.trim());
      if (
        new URL(request.url).pathname !== manifestPath ||
        !acceptedTypes?.includes(mediaType)
      ) {
        return new Response(null, { status: 404 });
      }
      return new Response(null, { headers: { "content-type": mediaType } });
    },
  });

  // Route the fixed registry address to the fixture without binding port 5050.
  globalThis.fetch = stubFetch((input, init) => {
    const url = new URL(fetchUrl(input));
    expect(url.origin).toBe("http://localhost:5050");
    return originalFetch(new URL(url.pathname, registry.url), init);
  });

  try {
    await ensureImageReady("local://silver/agrt:dev");
  } finally {
    globalThis.fetch = originalFetch;
    registry.stop(true);
  }
});

test("ensureImageReady surfaces registry connection, missing image, and non-OK errors", async () => {
  const originalFetch = globalThis.fetch;

  try {
    globalThis.fetch = stubFetch(async () => {
      throw new Error("connection refused");
    });
    await expect(ensureImageReady("local://silver/agrt:dev")).rejects.toThrow(
      /registry at localhost:5050/,
    );

    globalThis.fetch = stubFetch(
      async () => new Response("missing", { status: 404 }),
    );
    await expect(ensureImageReady("local://silver/agrt:dev")).rejects.toThrow(
      /was not found/,
    );

    globalThis.fetch = stubFetch(
      async () => new Response("bad", { status: 500 }),
    );
    await expect(ensureImageReady("local://silver/agrt:dev")).rejects.toThrow(
      /HTTP 500/,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("openWebChatPage returns the web URL and warns when the opener fails", async () => {
  const logs: string[] = [];
  const warnings: string[] = [];
  const originalLog = console.log;
  const originalWarn = console.warn;
  console.log = (message?: unknown) => {
    logs.push(String(message));
  };
  console.warn = (message?: unknown) => {
    warnings.push(String(message));
  };

  try {
    const opened: string[] = [];
    const success = await openWebChatPage("http://localhost:18000", {
      openWebUrl: async (url) => {
        opened.push(url);
      },
    });
    expect(success).toBe(buildWebChatUrl("http://localhost:18000"));
    expect(opened).toEqual([success]);
    expect(logs.at(-1)).toContain("Opened Agency web chat");

    const failure = await openWebChatPage("http://localhost:18001", {
      openWebUrl: async () => {
        throw new Error("no browser");
      },
    });
    expect(failure).toBe(buildWebChatUrl("http://localhost:18001"));
    expect(warnings.join("\n")).toContain("no browser");
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
  }
});

test("waitForHealthy dumps logs during grace failure and resolves after the second poll", async () => {
  const shellCalls: string[] = [];
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (message?: unknown) => {
    warnings.push(String(message));
  };

  try {
    let polls = 0;
    await waitForHealthy(
      {
        kill: async () => {},
        shell: async (command) => {
          shellCalls.push(command);
          return { stdout: () => "agent log", stderr: () => "" };
        },
        copyFromHost: async () => {},
        write: async () => {},
        mkdir: async () => {},
      },
      "http://localhost:18000",
      async () => {
        polls += 1;
        return polls === 2;
      },
    );
  } finally {
    console.warn = originalWarn;
  }

  expect(shellCalls).toEqual([
    "tail -c 65536 /tmp/agrt.log 2>/dev/null || true",
  ]);
  expect(warnings.join("\n")).toContain("agent log");
});

test("dumpAgentLog and printReadyBanner produce deterministic terminal output", async () => {
  const warnings: string[] = [];
  const logs: string[] = [];
  const originalWarn = console.warn;
  const originalLog = console.log;
  console.warn = (message?: unknown) => {
    warnings.push(String(message));
  };
  console.log = (message?: unknown) => {
    logs.push(String(message));
  };

  try {
    await dumpAgentLog(
      {
        shell: async () => ({ stdout: () => "  boot log  ", stderr: () => "" }),
      },
      "header",
    );
    await dumpAgentLog(
      {
        shell: async () => {
          throw new Error("missing log");
        },
      },
      "missing",
    );
    printReadyBanner("http://localhost:18000", "http://localhost:5173/");
  } finally {
    console.warn = originalWarn;
    console.log = originalLog;
  }

  expect(warnings[0]).toContain("header\nboot log");
  expect(warnings[1]).toContain("missing\n(no output)");
  expect(logs[0]).toContain("aex chat http://localhost:18000");
  expect(logs[0]).toContain("web:   http://localhost:5173/");
});

/** Guest log text that tries to set the host clipboard (OSC 52) and retitle the window. */
const HOSTILE_LOG =
  "ready\n\u001b]52;c;cHduZWQ=\u0007\u001b]0;title\u001b\\\t\u001b[32mok\u001b[0m\n";
/** HOSTILE_LOG as it must reach the terminal: controls escaped, color and layout kept. */
const SAFE_LOG =
  "ready\n\\u001b]52;c;cHduZWQ=\\u0007\\u001b]0;title\\u001b\\\t\u001b[32mok\u001b[0m\n";

test("dumpAgentLog escapes terminal control sequences from the guest", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  let warnings: string[] = [];
  try {
    await dumpAgentLog(
      { shell: async () => ({ stdout: () => HOSTILE_LOG, stderr: () => "" }) },
      "header",
    );
  } finally {
    // mockRestore clears the recorded calls, so read them first.
    warnings = warn.mock.calls.map(([message]) => String(message));
    warn.mockRestore();
  }
  expect(warnings).toEqual([`\nheader\n${SAFE_LOG.trim()}\n`]);
});

test("tailAgentLog escapes terminal control sequences from the guest", async () => {
  const write = spyOn(process.stdout, "write").mockImplementation(() => true);
  let written: string[] = [];
  let reads = 0;
  const commands: string[] = [];
  const sandbox: SandboxLike = {
    shell: async (cmd) => {
      commands.push(cmd);
      reads += 1;
      return {
        stdout: () =>
          reads === 1 ? Buffer.from(HOSTILE_LOG).toString("base64") : "",
        stderr: () => "",
      };
    },
    copyFromHost: async () => {},
    write: async () => {},
    mkdir: async () => {},
    kill: async () => {},
  };
  const stop = tailAgentLog(sandbox);
  try {
    for (let i = 0; i < 50 && write.mock.calls.length === 0; i += 1) {
      await Bun.sleep(5);
    }
  } finally {
    stop();
    // mockRestore clears the recorded calls, so read them first.
    written = write.mock.calls.map(([chunk]) => String(chunk));
    write.mockRestore();
  }
  expect(commands[0]).toContain("head -c 65536 | base64");
  expect(written).toEqual([SAFE_LOG]);
});

test("log polling advances by bytes across a split UTF-8 character", async () => {
  const raw = Buffer.from(`${"x".repeat(65535)}€!`);
  const commands: string[] = [];
  const write = spyOn(process.stdout, "write").mockImplementation(() => true);
  const stop = tailAgentLog({
    async shell(command) {
      const start = commands.length * 65536;
      commands.push(command);
      return {
        stdout: () => raw.subarray(start, start + 65536).toString("base64"),
        stderr: () => "",
      };
    },
    copyFromHost: async () => {},
    write: async () => {},
    mkdir: async () => {},
    kill: async () => {},
  });
  try {
    for (let i = 0; i < 50 && commands.length < 2; i++) await Bun.sleep(5);
    expect(commands[1]).toContain("tail -c +65537 ");
    expect(write.mock.calls.map(([chunk]) => String(chunk)).join("")).toBe(
      raw.toString(),
    );
  } finally {
    stop();
    write.mockRestore();
  }
});

test("browserOpenCommand and host-local warnings match the current platform", () => {
  const command = browserOpenCommand("http://localhost:5173/");
  if (process.platform === "darwin") {
    expect(command).toEqual(["open", "http://localhost:5173/"]);
  } else if (process.platform === "win32") {
    expect(command).toEqual([
      "cmd",
      "/c",
      "start",
      "",
      "http://localhost:5173/",
    ]);
  } else {
    expect(command).toEqual(["xdg-open", "http://localhost:5173/"]);
  }

  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (message?: unknown) => {
    warnings.push(String(message));
  };
  try {
    warnIfHostLocalApiUrl("https://api.example.test/v1");
    warnIfHostLocalApiUrl("http://localhost:11434/v1");
  } finally {
    console.warn = originalWarn;
  }
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain("host-local address");
});

test("pickFreePort returns a bindable port in the configured range", async () => {
  const port = await pickFreePort();
  expect(port).toBeGreaterThanOrEqual(18000);
  expect(port).toBeLessThan(19000);
  // It claimed the port was free, so we can bind it.
  const server = Bun.serve({ port, fetch: () => new Response() });
  server.stop(true);
});

// --- Lifecycle test -------------------------------------------------------

/** Opens no session: for a fake agent that serves only its card. */
async function noRunSession(_url: string, run: RunSession) {
  return { sessionId: run.sessionId, close: async () => {} };
}

let workDir: string;
let sourceDir: string;
let previousAexHome: string | undefined;

beforeEach(async () => {
  // fallow-ignore-next-line code-duplication
  workDir = await mkdtemp(join(tmpdir(), "aex-run-test-"));
  sourceDir = join(workDir, "src");
  await mkdir(sourceDir);
  await writeFile(
    join(sourceDir, "agent.json"),
    `{"name":"run-agent","version":"0.1.0","manifestVersion":1,"entrypoint":"bun agent.js"}\n`,
  );
  await writeFile(join(sourceDir, "SOUL.md"), "the soul\n");
  await writeFile(join(sourceDir, "agent.js"), "");
  // Session folders go under the test's folder, not ~/.aex.
  previousAexHome = process.env.AEX_HOME;
  process.env.AEX_HOME = join(workDir, "aex-home");
});

afterEach(async () => {
  if (previousAexHome === undefined) delete process.env.AEX_HOME;
  else process.env.AEX_HOME = previousAexHome;
  await rm(workDir, { recursive: true, force: true });
});

test("runLocalAgent boots, launches agrt with a file:// bundle, reports ready, and tears down", async () => {
  // This run asks for a larger guest, so the boot passes the minimums on.
  await writeFile(
    join(sourceDir, "agent.json"),
    `{"name":"run-agent","version":"0.1.0","manifestVersion":1,"entrypoint":"bun agent.js","env":{"resources":{"vcpus":2,"memoryMiB":2048,"diskMiB":16384}}}\n`,
  );
  const port = await pickFreePort();
  const shellCalls: string[] = [];
  const copyCalls: Array<{ hostPath: string; guestPath: string }> = [];
  let killed = 0;
  let guestBearer: string | undefined;
  let server: ReturnType<typeof Bun.serve> | undefined;

  // Fake sandbox: stands up a real Portal card on the requested host port so
  // the real pollHealth succeeds, and records the shell commands run inside it.
  const sandboxFactory = async (spec: SandboxSpec): Promise<SandboxLike> => {
    expect(spec.image).toBe("ghcr.io/5d-tech/silver/agrt:latest");
    expect(spec.target).toBeUndefined();
    expect(spec.insecure).toBe(false);
    expect(spec.hostPort).toBe(port);
    expect(spec.vcpus).toBe(2);
    expect(spec.memoryMiB).toBe(2048);
    expect(spec.diskMiB).toBe(16384);
    expect(spec.bundleGuestDir).toBe("/mnt/bundle");
    expect(spec.env.TOKENS_URL).toBe("https://api.example/v1");
    expect(spec.env.AGRT_AUTH_TOKEN).toBe("$MSB_AGRT_AUTH_TOKEN");
    // Hosted-sandbox env contract: agrt extracts at BUNDLE_ROOT.
    expect(spec.env.BUNDLE_ROOT).toBe("/var/tmp/aex/bundle");
    expect(JSON.stringify(spec.env)).not.toContain("sk-real-secret");
    expect(spec.authSecret).toEqual({
      value: "sk-real-secret",
      placeholder: "$MSB_AGRT_AUTH_TOKEN",
      allowedHosts: ["api.example"],
      tlsPorts: [443],
    });
    // The bundle URL is delivered via the guest env, not the shell command.
    expect(spec.env.BUNDLE_URL).toBe("file:///mnt/bundle/run-agent.axe");
    guestBearer = spec.env.PORTAL_BEARER_TOKEN;
    server = Bun.serve({
      port: spec.hostPort,
      fetch: (req) =>
        new URL(req.url).pathname === "/portal.v1/"
          ? Response.json({
              protocol: "portal.v1",
              name: "fixture",
              hydration: "events",
            })
          : new Response("no", { status: 404 }),
    });
    return {
      shell: async (command: string) => {
        shellCalls.push(command);
        return { stdout: () => "", stderr: () => "" };
      },
      copyFromHost: async (hostPath, guestPath) => {
        copyCalls.push({ hostPath, guestPath });
      },
      write: async () => {},
      mkdir: async () => {},
      kill: async () => {
        killed += 1;
        server?.stop(true);
      },
    };
  };

  let readyUrl: string | undefined;
  const openedWebUrls: string[] = [];
  let openedSession: RunSession | undefined;
  const opts: RunLocalAgentOptions = {
    runSessionOpener: async (_url, runSession) => {
      openedSession = runSession;
      return noRunSession(_url, runSession);
    },
    bundleOrDir: sourceDir,
    apiUrl: "https://api.example/v1",
    apiToken: "sk-real-secret",
    model: "m",
    port,
    chat: true,
    sandboxFactory,
    onReady: (url) => {
      readyUrl = url;
    },
    openWebUrl: async (url) => {
      openedWebUrls.push(url);
    },
    waitForShutdown: async () => {},
  };

  // $AEX_CHAT_URL pins the destination so the local `aex config` can't move it.
  const previousChatUrl = process.env.AEX_CHAT_URL;
  process.env.AEX_CHAT_URL = "https://chat.example/";
  try {
    await runLocalAgent(opts);
  } finally {
    if (previousChatUrl === undefined) delete process.env.AEX_CHAT_URL;
    else process.env.AEX_CHAT_URL = previousChatUrl;
  }

  expect(readyUrl).toBe(`http://127.0.0.1:${port}`);
  // A new session, opened on the agent before the web chat, which is told
  // to attach to it.
  expect(openedSession?.resumed).toBe(false);
  expect(openedSession?.events).toEqual([]);
  expect(openedWebUrls).toEqual([
    buildWebChatUrl(
      `http://127.0.0.1:${port}`,
      undefined,
      "https://chat.example/",
      guestBearer,
      openedSession?.sessionId,
    ),
  ]);
  // The guest got a random per-run token, and the web link carries it in the
  // fragment, which a browser never sends over the wire.
  expect(guestBearer).toMatch(/^[0-9a-f]{64}$/);
  expect(new URL(openedWebUrls[0] ?? "").hash).toBe(
    `#agentBearer=${guestBearer}`,
  );
  expect(killed).toBe(1);
  expect(copyCalls).toEqual([
    {
      hostPath: expect.stringMatching(/run-agent\.axe$/),
      guestPath: "/mnt/bundle/run-agent.axe",
    },
  ]);

  // The agent folders and disk-backed scratch space exist before agrt starts.
  const mkdirAt = shellCalls.findIndex((c) => c.startsWith("mkdir -p"));
  expect(mkdirAt).toBe(0);
  expect(shellCalls[mkdirAt]).toBe(
    "mkdir -p /mnt/bundle /mnt/state /mnt/files /var/tmp/aex",
  );
  const agrt = shellCalls.find((c) => c.includes("/app/agrt"));
  expect(agrt).toBeDefined();
  expect(mkdirAt).toBeLessThan(
    shellCalls.findIndex((c) => c.includes("/app/agrt")),
  );
  // The command references the env var rather than interpolating the file name.
  expect(agrt).toContain('"$BUNDLE_URL"');
  expect(agrt).toContain('PATH="$PATH:/app"');
  expect(agrt).toContain("TMPDIR=/var/tmp/aex");
  expect(agrt).not.toContain("file:///mnt/bundle/run-agent.axe");
  // No --downloadFolder: the flag would make agrt ignore BUNDLE_ROOT.
  expect(agrt).not.toContain("--downloadFolder");
});

for (const { name, report, error, packed } of [
  {
    name: "the minimum glibc",
    report: "Linux x86_64\nglibc 2.36\n",
    packed: true,
  },
  { name: "a newer glibc", report: "Linux x86_64\nglibc 2.41\n" },
  {
    name: "an ARM guest",
    report: "Linux aarch64\nglibc 2.41\n",
    packed: true,
    error: /env\.target.*linux\/amd64-glibc.*Linux aarch64/,
  },
  {
    name: "an old glibc",
    report: "Linux x86_64\nglibc 2.9\n",
    error: /glibc 2\.36.*glibc 2\.9/,
  },
  {
    name: "missing glibc",
    report: "Linux x86_64\n",
    error: /Could not verify glibc/,
  },
  { name: "a failed probe", error: /Could not check the guest/ },
]) {
  test(`aex run checks env.target before staging on ${name}`, async () => {
    await writeFile(
      join(sourceDir, "agent.json"),
      JSON.stringify({
        name: "run-agent",
        version: "0.1.0",
        manifestVersion: 1,
        entrypoint: "bun agent.js",
        env: { target: "linux/amd64-glibc" },
      }),
    );
    let bundleOrDir = sourceDir;
    if (packed) {
      bundleOrDir = join(workDir, "agent.axe");
      await writeFile(bundleOrDir, (await packDirToBytes(sourceDir)).bytes);
    }
    const calls: string[] = [];
    const run = runLocalAgent({
      bundleOrDir,
      apiUrl: "https://api.example/v1",
      model: "m",
      image: "example.org/custom:latest",
      port: 18111,
      healthPoller: async () => true,
      runSessionOpener: noRunSession,
      waitForShutdown: async () => {},
      sandboxFactory: async (spec) => {
        expect(spec.target).toBe("linux/amd64-glibc");
        return {
          shell: async (command) => {
            calls.push(command);
            if (report === undefined) throw new Error("guest unavailable");
            return { stdout: () => report, stderr: () => "" };
          },
          copyFromHost: async () => {
            calls.push("copy");
          },
          write: async () => {},
          mkdir: async () => {},
          kill: async () => {
            calls.push("kill");
          },
        };
      },
    });
    if (error) {
      await expect(run).rejects.toThrow(error);
      expect(calls).toEqual(["uname -sm; getconf GNU_LIBC_VERSION", "kill"]);
    } else {
      await run;
      expect(calls[0]).toBe("uname -sm; getconf GNU_LIBC_VERSION");
      expect(calls).toContain("copy");
      expect(calls.some((command) => command.includes("/app/agrt"))).toBe(true);
      expect(calls.at(-1)).toBe("kill");
    }
  });
}

test("a memory minimum larger than the machine refuses before the VM boots", async () => {
  await writeFile(
    join(sourceDir, "agent.json"),
    `{"name":"run-agent","version":"0.1.0","manifestVersion":1,"entrypoint":"bun agent.js","env":{"resources":{"memoryMiB":2048}}}\n`,
  );
  let boots = 0;
  await expect(
    runLocalAgent({
      bundleOrDir: sourceDir,
      apiUrl: "https://api.example/v1",
      apiToken: "sk-real-secret",
      model: "m",
      availableMemoryMiB: 1024,
      sandboxFactory: async () => {
        boots += 1;
        throw new Error("the VM must not boot");
      },
    }),
  ).rejects.toThrow(
    "agent.json asks for 2048 MiB of guest memory, but this machine has 1024 MiB.",
  );
  expect(boots).toBe(0);
});

test("runLocalAgent kills the sandbox and removes staged files when health never passes", async () => {
  const shellCalls: string[] = [];
  const healthCalls: Array<{ maxAttempts?: number; url: string }> = [];
  let killed = 0;
  let stagedHostDir = "";

  const sandboxFactory = async (spec: SandboxSpec): Promise<SandboxLike> => {
    stagedHostDir = spec.bundleHostDir;
    expect(spec.hostPort).toBe(18111);
    return {
      shell: async (command: string) => {
        shellCalls.push(command);
        return { stdout: () => "boot log", stderr: () => "" };
      },
      copyFromHost: async () => {},
      write: async () => {},
      mkdir: async () => {},
      kill: async () => {
        killed += 1;
      },
    };
  };

  await expect(
    runLocalAgent({
      bundleOrDir: sourceDir,
      apiUrl: "https://api.example/v1",
      healthPoller: async (url, options) => {
        healthCalls.push({ maxAttempts: options?.maxAttempts, url });
        return false;
      },
      model: "m",
      port: 18111,
      sandboxFactory,
      web: false,
      waitForShutdown: async () => {},
    }),
  ).rejects.toThrow(/agent Portal card did not respond/);

  expect(healthCalls).toEqual([
    { maxAttempts: 80, url: "http://127.0.0.1:18111" },
    { maxAttempts: 304, url: "http://127.0.0.1:18111" },
  ]);
  expect(killed).toBe(1);
  expect(shellCalls.some((command) => command.includes("/app/agrt"))).toBe(
    true,
  );
  expect(
    shellCalls.filter((command) =>
      command.includes("tail -c 65536 /tmp/agrt.log"),
    ),
  ).toHaveLength(2);
  await expect(stat(stagedHostDir)).rejects.toThrow();
});

test("runLocalAgent resolves a remote ref, downloads it, and stages verified bytes for the sandbox", async () => {
  const { bytes } = await packDirToBytes(sourceDir);
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(bytes);
  const sha256 = hasher.digest("hex");
  const downloadServer = Bun.serve({
    port: 0,
    fetch: () => new Response(bytes),
  });
  const response: ResolveBundleDownloadResponse = {
    agentId: crypto.randomUUID(),
    bundleId: crypto.randomUUID(),
    name: "run-agent",
    version: "0.1.0",
    sha256,
    sizeBytes: BigInt(bytes.byteLength),
    downloadUrl: `http://127.0.0.1:${downloadServer.port}/bundle.axe`,
    expiresAt: {
      seconds: BigInt(Math.floor(Date.now() / 1000) + 600),
      nanos: 0,
    },
  };
  const client = {
    resolveBundleDownload: async (request: {
      target?: { case?: string; value?: unknown };
    }) => {
      expect(request.target).toEqual({
        case: "handle",
        value: { owner: "erik", name: "run-agent" },
      });
      return response;
    },
  } as unknown as Pick<AppServiceClient, "resolveBundleDownload">;
  let stagedHostDir = "";
  let stagedBytes: Uint8Array | undefined;
  const opened: RunSession[] = [];

  const run = (more: Partial<RunLocalAgentOptions> = {}) =>
    runLocalAgent({
      runSessionOpener: async (_url, runSession) => {
        opened.push(runSession);
        return noRunSession(_url, runSession);
      },
      bundleOrDir: "@erik/run-agent",
      apiUrl: "https://api.example/v1",
      healthPoller: async () => true,
      model: "m",
      noCache: true,
      port: 18112,
      remoteBundleOptions: {
        client,
        log: () => {},
        tempDir: workDir,
      } satisfies Omit<RemoteBundleOptions, "platform" | "noCache">,
      sandboxFactory: async (spec) => {
        stagedHostDir = spec.bundleHostDir;
        // Staged under the manifest name, not the cache file's sha256 name.
        expect(spec.env.BUNDLE_URL).toBe("file:///mnt/bundle/run-agent.axe");
        stagedBytes = await Bun.file(
          join(spec.bundleHostDir, "run-agent.axe"),
        ).bytes();
        return {
          shell: async () => ({ stdout: () => "", stderr: () => "" }),
          copyFromHost: async () => {},
          write: async () => {},
          mkdir: async () => {},
          kill: async () => {},
        };
      },
      waitForShutdown: async () => {},
      ...more,
    });
  try {
    await run();
    // A later run of the same published agent resumes the session.
    await run({ resume: true });
  } finally {
    downloadServer.stop(true);
  }

  // The session records the published agent by its index id, so any ref to
  // it, at any version, finds the session.
  const [first, second] = opened;
  expect(first?.resumed).toBe(false);
  expect(second).toEqual({
    sessionId: first?.sessionId ?? "",
    events: [],
    resumed: true,
  });
  const meta = await readSessionMeta(
    sessionFolders(first?.sessionId ?? "", join(workDir, "aex-home")),
  );
  expect(meta?.source).toBe(`agency://agents/${response.agentId}`);
  expect(meta?.agent).toEqual({ name: "run-agent", version: "0.1.0", sha256 });

  expect(stagedBytes).toEqual(bytes);
  await expect(stat(stagedHostDir)).rejects.toThrow();
  expect(
    (await readdir(workDir)).some((name) => name.startsWith("aex-remote-")),
  ).toBe(false);
});

test("runLocalAgent removes the staged copy when remote cleanup fails", async () => {
  const before = new Set(
    (await readdir(tmpdir())).filter((name) => name.startsWith("aex-run-")),
  );
  let createdDuringCleanup: string[] = [];

  await expect(
    runLocalAgent({
      bundleOrDir: "@erik/run-agent",
      apiUrl: "https://api.example/v1",
      model: "m",
      remoteBundleResolver: async () => ({
        bundlePath: sourceDir,
        agentId: crypto.randomUUID(),
        bundleId: crypto.randomUUID(),
        cleanup: async () => {
          createdDuringCleanup = (await readdir(tmpdir())).filter(
            (name) => name.startsWith("aex-run-") && !before.has(name),
          );
          throw new Error("remote cleanup failed");
        },
      }),
    }),
  ).rejects.toThrow("remote cleanup failed");

  expect(createdDuringCleanup).toHaveLength(1);
  for (const directory of createdDuringCleanup) {
    await expect(stat(join(tmpdir(), directory))).rejects.toThrow();
  }
});

test("runLocalAgent fails fast when unauthenticated with no api url and no TTY", async () => {
  await expect(
    runLocalAgent({
      bundleOrDir: sourceDir,
      model: "m",
      promptIO: {
        isTTY: false,
        ask: async () => {
          throw new Error("no questions expected without a TTY");
        },
        say: () => {},
        warn: () => {},
        close: () => {},
      },
      runModeResolver: async () => ({
        kind: "unauthenticated",
        platformUrl: "https://app.example",
      }),
    }),
  ).rejects.toThrow(/not logged in to https:\/\/app\.example/);
});

test("runLocalAgent refuses --model-alias in BYO mode, which has no broker", async () => {
  await expect(
    runLocalAgent({
      bundleOrDir: sourceDir,
      modelAlias: ["fast=some/model"],
      runModeResolver: async () => ({
        kind: "byo",
        apiUrl: "https://llm.example/v1",
      }),
      // Reaching the sandbox means the flag was silently ignored.
      sandboxFactory: async () => {
        throw new Error("the run booted a sandbox");
      },
    }),
  ).rejects.toThrow(/--model-alias needs platform mode/);
});

test("parseModelAliasArgs builds the override map and rejects bad pairs", () => {
  expect(
    parseModelAliasArgs(["fast=openai/gpt-4o-mini", " triage = typesafe/jev "]),
  ).toEqual({ fast: "openai/gpt-4o-mini", triage: "typesafe/jev" });
  expect(parseModelAliasArgs([])).toEqual({});
  expect(() => parseModelAliasArgs(["fast"])).toThrow(/expected alias=model/);
  expect(() => parseModelAliasArgs(["=m"])).toThrow(/expected alias=model/);
  expect(() => parseModelAliasArgs(["fast="])).toThrow(/expected alias=model/);
  expect(() => parseModelAliasArgs(["default=m"])).toThrow(/use --model/);
  expect(() => parseModelAliasArgs(["fast=a", "fast=b"])).toThrow(
    /more than once/,
  );
});

test("runLocalAgent offers inline login on a TTY and fails on decline", async () => {
  const asked: string[] = [];
  await expect(
    runLocalAgent({
      bundleOrDir: sourceDir,
      model: "m",
      promptIO: {
        isTTY: true,
        ask: async (question) => {
          asked.push(question);
          return "n";
        },
        say: () => {},
        warn: () => {},
        close: () => {},
      },
      loginRunner: async () => {
        throw new Error("login must not run on decline");
      },
      runModeResolver: async () => ({
        kind: "unauthenticated",
        platformUrl: "https://app.example",
      }),
    }),
  ).rejects.toThrow(/not logged in/);
  expect(asked).toHaveLength(1);
  expect(asked[0]).toContain("Sign in to https://app.example");
});

test("runLocalAgent runs the inline login on accept and continues in platform mode", async () => {
  const port = await pickFreePort();
  const loginCalls: unknown[] = [];
  let server: ReturnType<typeof Bun.serve> | undefined;

  await runLocalAgent({
    runSessionOpener: noRunSession,
    bundleOrDir: sourceDir,
    grants: "none",
    port,
    promptIO: {
      isTTY: true,
      ask: async () => "",
      say: () => {},
      warn: () => {},
      close: () => {},
    },
    loginRunner: async (options) => {
      loginCalls.push(options);
      return {
        userId: "u",
        username: "erik",
        displayUsername: "erik",
        email: "erik@example.test",
        namespaces: [],
      };
    },
    lifecycleClientFactory: (() => ({
      touchChatSession: async () => ({}),
      releaseChatSession: async () => ({}),
    })) as never,
    runModeResolver: async () => ({
      kind: "unauthenticated",
      platformUrl: "https://app.example",
    }),
    runtimeSessionMinter: async () => ({
      chatSessionId: "cs-login",
      runtimeToken: "rt-token",
      tokensUrl: "https://app.example/api/tokens/v1",
      runtimeUrl: "https://app.example/api/v1/rt",
      grantedMemory: [],
      grantedWeb: [],
      grantedUserSummary: [],
      grantedPay: [],
      connectors: [],
      resolvedModels: [],
      localFilesOnly: false,
    }),
    sandboxFactory: async (spec) => {
      server = Bun.serve({
        port: spec.hostPort,
        fetch: (req) =>
          new URL(req.url).pathname === "/portal.v1/"
            ? Response.json({
                protocol: "portal.v1",
                name: "fixture",
                hydration: "events",
              })
            : new Response("no", { status: 404 }),
      });
      return {
        shell: async () => ({ stdout: () => "", stderr: () => "" }),
        copyFromHost: async () => {},
        write: async () => {},
        mkdir: async () => {},
        kill: async () => {
          server?.stop(true);
        },
      };
    },
    waitForShutdown: async () => {},
    web: false,
  });

  expect(loginCalls).toEqual([{ platformUrl: "https://app.example" }]);
});

test("runLocalAgent platform mode mints a runtime session and wires the guest env", async () => {
  const port = await pickFreePort();
  let server: ReturnType<typeof Bun.serve> | undefined;
  const minterCalls: unknown[] = [];
  const approvalClientCalls: string[] = [];
  // One alias carries a description; the other omits it.
  await writeFile(
    join(sourceDir, "agent.json"),
    `${JSON.stringify({
      name: "run-agent",
      version: "0.1.0",
      manifestVersion: 1,
      entrypoint: "bun agent.js",
      runtime: {
        model: {
          default: { capabilities: [], description: "Answers the user." },
          fast: { capabilities: [] },
        },
      },
    })}\n`,
  );

  const sandboxFactory = async (spec: SandboxSpec): Promise<SandboxLike> => {
    expect(spec.env.TOKENS_URL).toBe("https://app.example/api/tokens/v1");
    expect(spec.env.AGENCY_RUNTIME_URL).toBe("https://app.example/api/v1/rt");
    // The guest names the alias; the pinned model stays the broker's.
    expect(spec.env.TOKENS_MODEL).toBe("default");
    expect(spec.env.AGRT_AUTH_TOKEN).toBe("$MSB_AGRT_AUTH_TOKEN");
    expect(spec.env.BUNDLE_ROOT).toBe("/var/tmp/aex/bundle");
    // The real runtime token rides only in the host-scoped secret.
    expect(JSON.stringify(spec.env)).not.toContain("rt-secret-token");
    expect(spec.authSecret).toEqual({
      value: "rt-secret-token",
      placeholder: "$MSB_AGRT_AUTH_TOKEN",
      allowedHosts: ["app.example"],
      tlsPorts: [443],
    });
    server = Bun.serve({
      port: spec.hostPort,
      fetch: (req) =>
        new URL(req.url).pathname === "/portal.v1/"
          ? Response.json({
              protocol: "portal.v1",
              name: "fixture",
              hydration: "events",
            })
          : new Response("no", { status: 404 }),
    });
    return {
      shell: async () => ({ stdout: () => "", stderr: () => "" }),
      copyFromHost: async () => {},
      write: async () => {},
      mkdir: async () => {},
      kill: async () => {
        server?.stop(true);
      },
    };
  };

  const lifecycle: string[] = [];
  const logged: string[] = [];
  const realLog = console.log;
  console.log = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    await runLocalAgent({
      runSessionOpener: noRunSession,
      bundleOrDir: sourceDir,
      grants: "shared",
      modelAlias: ["fast=openai/gpt-4o-mini"],
      port,
      sandboxFactory,
      lifecycleClientFactory: (() => ({
        touchChatSession: async () => {
          lifecycle.push("touch");
          return {};
        },
        releaseChatSession: async (request: { chatSessionId?: string }) => {
          lifecycle.push(`release:${request.chatSessionId}`);
          return {};
        },
      })) as never,
      runModeResolver: async () => ({
        kind: "platform",
        platformUrl: "https://app.example",
      }),
      runtimeSessionMinter: async (platformUrl, request) => {
        minterCalls.push({ platformUrl, request });
        return {
          chatSessionId: "cs-1",
          runtimeToken: "rt-secret-token",
          tokensUrl: "https://app.example/api/tokens/v1",
          runtimeUrl: "https://app.example/api/v1/rt",
          grantedMemory: ["shared"],
          grantedWeb: [],
          grantedUserSummary: [],
          grantedPay: [],
          connectors: [{ id: "conn-1", name: "Docs" }],
          model: "resolved-model",
          resolvedModels: [
            { alias: "default", type: "llm", model: "resolved-model" },
            { alias: "fast", type: "llm", model: "openai/gpt-4o-mini" },
            {
              alias: "triage",
              type: "systemone",
              model: "typesafe/jev-latest",
            },
            {
              alias: "react",
              type: "systemone",
              unavailableReason:
                'Recommended model "typesafe/missing" is not a systemone model in the platform catalog.',
            },
            { alias: "vision", type: "llm" },
          ],
          localFilesOnly: false,
        };
      },
      approvalClientFactory: (platformUrl: string) => {
        approvalClientCalls.push(platformUrl);
        return {
          listPendingRuntimeApprovals: async () => ({ approvals: [] }) as never,
          resolveRuntimeApproval: async () => ({}) as never,
        } as never;
      },
      approvalSurface: { update: () => {} },
      waitForShutdown: async () => {},
      verbose: true,
      web: false,
    });
  } finally {
    console.log = realLog;
  }

  // The banner names every non-default alias, and an unresolved one as such.
  // An unresolved alias with a reason gets a line that says why; one without
  // (an older platform) gets none.
  expect(logged.join("\n")).toContain(
    "  aliases:    fast=openai/gpt-4o-mini, triage=typesafe/jev-latest (systemone), react=unavailable (systemone), vision=unavailable\n" +
      '              react: Recommended model "typesafe/missing" is not a systemone model in the platform catalog.\n' +
      "  memory:",
  );

  // A confirmation-gated connector wires the approval poller to the platform.
  expect(approvalClientCalls).toEqual(["https://app.example"]);

  // The local dir has no published counterpart: the mint targets an agent-less
  // descriptor built from the staged manifest.
  expect(minterCalls).toEqual([
    {
      platformUrl: "https://app.example",
      request: {
        target: {
          kind: "local",
          name: "run-agent",
          recommendedModel: undefined,
          modelCapabilities: [],
          modelSlots: [
            {
              alias: "default",
              type: "llm",
              recommendedModels: [],
              capabilities: [],
              optional: false,
              description: "Answers the user.",
            },
            {
              alias: "fast",
              type: "llm",
              recommendedModels: [],
              capabilities: [],
              optional: false,
            },
          ],
          mcp: {},
        },
        memory: ["shared"],
        web: [],
        userSummary: [],
        pay: [],
        mcpKeys: [],
        connectorIds: [],
        model: undefined,
        modelOverrides: { fast: "openai/gpt-4o-mini" },
      },
    },
  ]);
  // An alias without a description sends no `description` key.
  expect(minterCalls).not.toHaveProperty(
    "0.request.target.modelSlots.1.description",
  );
  // Teardown released the runtime session (revoke + end) exactly once.
  expect(lifecycle).toEqual(["release:cs-1"]);
});

// The permission-selection inputs are the one place the manifest's requests
// and the flags meet before the prompt; a field
// dropped here silently changes what a launch asks for.
const permissionFlags = {
  grants: "owned",
  mcp: undefined,
  connector: ["GitHub"],
  yes: true,
  allowManifestMcps: true,
};

const ownedConnectors: ConnectorRef[] = [
  {
    id: "conn-1",
    name: "GitHub",
    mcpUrl: "https://mcp.example/github",
    active: true,
  },
  {
    id: "conn-2",
    name: "Dormant",
    mcpUrl: "https://mcp.example/dormant",
    active: false,
  },
];

/**
 * Runs a local bundle in platform mode with `network` in its manifest and
 * returns the mint request and every terminal question. The TTY answers yes
 * only to the internet question.
 */
async function mintForInternet(
  network: string,
  flags: {
    internet?: boolean;
    grants?: string;
    configure?: boolean;
    appleVz?: boolean;
  },
  platformUrl = "https://app.example",
  localFilesOnly = false,
): Promise<{
  request: MintRuntimeSessionRequest;
  asked: string[];
  spec: SandboxSpec;
}> {
  await writeFile(
    join(sourceDir, "agent.json"),
    `${JSON.stringify({ name: "run-agent", version: "0.1.0", manifestVersion: 1, entrypoint: "bun agent.js", network })}\n`,
  );
  const requests: MintRuntimeSessionRequest[] = [];
  const asked: string[] = [];
  const specs: SandboxSpec[] = [];
  let server: ReturnType<typeof Bun.serve> | undefined;
  await runLocalAgent({
    runSessionOpener: noRunSession,
    // Each call is a new launch: never the resume question.
    newSession: true,
    bundleOrDir: sourceDir,
    ...flags,
    port: await pickFreePort(),
    promptIO: {
      isTTY: true,
      ask: async (question) => {
        asked.push(question);
        return question.includes("internet") ? "y" : "";
      },
      say: () => {},
      warn: () => {},
      close: () => {},
    },
    // SAFETY: the run calls only these lifecycle methods.
    lifecycleClientFactory: (() => ({
      listConnectors: async () => ({ connectors: [] }),
      touchChatSession: async () => ({}),
      releaseChatSession: async () => ({}),
    })) as never,
    runModeResolver: async () => ({
      kind: "platform",
      platformUrl,
    }),
    runtimeSessionMinter: async (_platformUrl, request) => {
      requests.push(request);
      return {
        chatSessionId: "cs-internet",
        runtimeToken: "rt-token",
        tokensUrl: `${platformUrl}/api/tokens/v1`,
        runtimeUrl: `${platformUrl}/api/v1/rt`,
        grantedMemory: [],
        grantedWeb: [],
        grantedUserSummary: [],
        grantedPay: [],
        connectors: [],
        resolvedModels: [],
        localFilesOnly,
      };
    },
    sandboxFactory: async (spec) => {
      specs.push(spec);
      server = Bun.serve({
        port: spec.hostPort,
        fetch: (req) =>
          new URL(req.url).pathname === "/portal.v1/"
            ? Response.json({
                protocol: "portal.v1",
                name: "fixture",
                hydration: "events",
              })
            : new Response("no", { status: 404 }),
      });
      return {
        shell: async () => ({ stdout: () => "", stderr: () => "" }),
        copyFromHost: async () => {},
        write: async () => {},
        mkdir: async () => {},
        kill: async () => {
          server?.stop(true);
        },
      };
    },
    waitForShutdown: async () => {},
    web: false,
  });
  const request = requests[0];
  const spec = specs[0];
  if (!request) throw new Error("the run minted no session");
  if (!spec) throw new Error("the run booted no sandbox");
  return { request, asked, spec };
}

test("Apple VM requires local files and preserves the internet decision", async () => {
  const platform = "https://app.agency";
  for (const network of ["none", "*"]) {
    const run = await mintForInternet(
      network,
      { appleVz: true },
      platform,
      true,
    );
    expect(run.request.localFilesOnly).toBe(true);
    expect(run.spec.internetOff?.allowedUrls).toEqual(
      network === "none"
        ? [platform + "/api/tokens/v1", platform + "/api/v1/rt"]
        : undefined,
    );
    await expect(
      mintForInternet(network, { appleVz: true }, platform, false),
    ).rejects.toThrow("local files only");
  }
});

test("Agency permits signed file transfers without opening the internet or forwarding its bearer to storage", async () => {
  const platform = "https://app.agency";
  const apis = [`${platform}/api/tokens/v1`, `${platform}/api/v1/rt`];
  const { spec, request } = await mintForInternet("none", {}, platform);
  expect(request.internet).toBeUndefined();
  expect(spec.internetOff?.allowedUrls).toEqual([
    ...apis,
    "https://ca341dc4ce9540c52e0f7ae5b2e29dab.r2.cloudflarestorage.com",
  ]);
  expect(spec.authSecret?.allowedHosts).toEqual(["app.agency"]);
  const local = await mintForInternet("none", {}, platform, true);
  expect(local.spec.internetOff?.allowedUrls).toEqual(apis);
});

test("aex run --internet sends the owner's choice with the launch for a none agent", async () => {
  const flagged = await mintForInternet("none", {
    internet: true,
    grants: "none",
  });
  expect(flagged.request.internet).toBe(true);
  expect(flagged.asked).toEqual([]);
  // The owner's yes reaches the sandbox: no egress limit.
  expect(flagged.spec.internetOff).toBeUndefined();

  // In a TTY with --configure, the run asks, and a yes turns it on.
  const asked = await mintForInternet("none", { configure: true });
  expect(asked.request.internet).toBe(true);
  expect(asked.asked.filter((q) => q.includes("internet"))).toHaveLength(1);

  // Without --configure, a TTY run skips the internet prompt and keeps it off.
  const silent = await mintForInternet("none", {});
  expect(silent.request.internet).toBeUndefined();
  expect(silent.asked).toEqual([]);
  // Internet off is enforced in the sandbox, not only told to the platform:
  // the guest reaches the token broker and RT, nothing else.
  expect(silent.spec.internetOff).toEqual({
    allowedUrls: [
      "https://app.example/api/tokens/v1",
      "https://app.example/api/v1/rt",
    ],
  });

  // Explicit --grants is the exact path: no question, internet stays off.
  const exact = await mintForInternet("none", { grants: "none" });
  expect(exact.request.internet).toBeUndefined();
  expect(exact.asked).toEqual([]);

  // A "*" agent has internet from its manifest: nothing is asked or sent.
  for (const flags of [{ internet: true }, {}]) {
    const open = await mintForInternet("*", flags);
    expect(open.request.internet).toBeUndefined();
    expect(open.spec.internetOff).toBeUndefined();
    expect(open.asked.filter((q) => q.includes("internet"))).toEqual([]);
  }
});

test("launchPermissionInputs mirrors the manifest's requests for a published run", () => {
  const manifest = AgentManifestSchema.parse({
    manifestVersion: 1,
    name: "perm",
    version: "0.0.1",
    runtime: {
      harness: "custom",
      capabilities: {
        memory: ["owned"],
        web: ["search"],
        userSummary: ["read"],
        pay: [],
        mcp: {},
      },
      customConfig: { entrypoint: "./run" },
    },
  });
  const remote: ResolvedRemoteBundle = {
    bundlePath: "/tmp/perm.axe",
    agentId: "agent-1",
    bundleId: "bundle-1",
    cleanup: async () => {},
  };

  const inputs = launchPermissionInputs(
    permissionFlags,
    remote,
    manifest,
    ownedConnectors,
  );

  expect(inputs).toMatchObject({
    requestedMemory: ["owned"],
    requestedWeb: ["search"],
    requestedUserSummary: ["read"],
    requestedPay: [],
    mcpRequirements: {},
    agentless: false,
    network: "none",
    flags: { grants: "owned", connector: ["conn-1"], yes: true },
  });
  // Only ACTIVE connectors the manifest did not name are offered as "other".
  expect(inputs.otherConnectors?.map((connector) => connector.id)).toEqual([
    "conn-1",
  ]);
  // Nothing is remembered for a later run, so nothing remembered is an input.
  expect(inputs).not.toHaveProperty("rememberedConnectorIds");
});

test("launchPermissionInputs for an agent-less run requests nothing beyond the manifest", () => {
  const manifest = AgentManifestSchema.parse({
    manifestVersion: 1,
    name: "bare",
    version: "0.0.1",
    runtime: {
      harness: "custom",
      capabilities: {},
      customConfig: { entrypoint: "./run" },
    },
  });

  const inputs = launchPermissionInputs(
    { ...permissionFlags, connector: undefined, grants: undefined },
    undefined,
    manifest,
    [],
  );

  expect(inputs).toMatchObject({
    requestedMemory: [],
    requestedWeb: [],
    requestedUserSummary: [],
    requestedPay: [],
    mcpRequirements: {},
    otherConnectors: [],
    agentless: true,
    flags: { connector: [] },
  });
});

// --- Resume from a chat export (5D-551) -------------------------------------

/**
 * A turn that remembers: it reasons (so the log gets a `thinkingEnd`), then
 * answers with every earlier user prompt it finds in its own history. A
 * resumed session that lost the conversation answers with fewer prompts.
 */
async function rememberingTurn(ctx: TurnContext): Promise<undefined> {
  const prompts = transcriptFromEvents(ctx.history, ctx.fileBase)
    .filter((message) => message.role === "user")
    .flatMap((message) =>
      message.blocks.flatMap((block) =>
        block.type === "text" ? [block.text] : [],
      ),
    );
  const message = ctx.message();
  message.thinking("recalling");
  message.text(`I remember: ${prompts.join(" | ")}`);
  message.end();
  return undefined;
}

/** Holds a real conversation with a remembering agent and returns its log. */
async function realConversation(prompts: string[]): Promise<AgentEvent[]> {
  const agent = createFixtureAgent({ runTurn: rememberingTurn });
  const origin = Bun.serve({ port: 0, fetch: agent.fetch });
  try {
    const client = new AgentClient({
      baseUrl: `http://localhost:${origin.port}`,
    });
    const session = await client.createSession({ platform: "test" });
    for (const prompt of prompts) await session.promptAndWait(prompt);
    const log = [...session.log];
    session.dispose();
    return log;
  } finally {
    origin.stop(true);
  }
}

/** Packs an export the way the host does, around a real log. */
async function writeExport(log: AgentEvent[]): Promise<string> {
  const exec = "#!/bin/sh\necho hi\n";
  const bytes = await new Bun.Archive(
    {
      "events.jsonl": log.map((e) => `${JSON.stringify(e)}\n`).join(""),
      "state-manifest.json": JSON.stringify([
        {
          path: "tools/run.sh",
          size: exec.length,
          sha256: new Bun.CryptoHasher("sha256").update(exec).digest("hex"),
          mode: "exec",
        },
      ]),
      "state/tools/run.sh": exec,
      "files/report.md": "# report\n",
    },
    { compress: "gzip" },
  ).bytes();
  const file = join(workDir, "chat-export.tar.gz");
  await writeFile(file, bytes);
  return file;
}

/** A fake sandbox serving `agent` on the run's host port, recording calls. */
function exportSandbox(
  agent: { fetch: (request: Request) => Response | Promise<Response> },
  record: ExportRunRecord,
) {
  let server: ReturnType<typeof Bun.serve> | undefined;
  return async (spec: SandboxSpec): Promise<SandboxLike> => {
    record.mounts.push(...spec.mounts);
    server = Bun.serve({
      port: spec.hostPort,
      fetch: async (request) => {
        if (request.method === "PUT") {
          const copy = request.clone();
          record.puts.push({
            path: new URL(request.url).pathname,
            body: JSON.parse(await copy.text()),
          });
        }
        return agent.fetch(request);
      },
    });
    return {
      shell: async (command) => {
        record.shell.push(command);
        return { stdout: () => "", stderr: () => "" };
      },
      copyFromHost: async () => {},
      write: async (guestPath) => {
        record.writes.push(guestPath);
      },
      mkdir: async () => {},
      kill: async () => {
        record.killed += 1;
        server?.stop(true);
      },
    };
  };
}

/** What {@link exportSandbox} saw: shell commands, guest writes, PUTs. */
interface ExportRunRecord {
  mounts: SandboxSpec["mounts"];
  shell: string[];
  writes: string[];
  puts: HydrationPut[];
  killed: number;
}

/** One PUT the agent received, with its JSON body. */
interface HydrationPut {
  path: string;
  body: { events?: AgentEvent[] };
}

/** A fresh call record for {@link exportSandbox}. */
function newRecord(): ExportRunRecord {
  return { mounts: [], shell: [], writes: [], puts: [], killed: 0 };
}

test("runLocalAgent --from-export resumes a real exported chat, and the next turn continues it", async () => {
  const log = await realConversation(["my name is Ada", "I like tea"]);
  expect(log.some((e) => e.payload.type === "thinkingEnd")).toBe(true);
  const sessionId = log[0]?.sessionId ?? "";
  const file = await writeExport(log);
  const record = newRecord();
  const transcript: string[] = [];
  const afterTurn: string[] = [];
  let reply = "";

  await runLocalAgent({
    bundleOrDir: sourceDir,
    apiUrl: "https://api.example/v1",
    model: "m",
    port: await pickFreePort(),
    fromExport: file,
    sandboxFactory: exportSandbox(
      createFixtureAgent({ runTurn: rememberingTurn }),
      record,
    ),
    chatRunner: async (options) => {
      // The real controller and client the TUI drives, without the screen.
      expect(options.resume?.sessionId).toBe(sessionId);
      const controller = createChatController(options);
      const lines = () =>
        controller
          .getState()
          .messages.map((message) => `${message.role}: ${message.text}`);
      try {
        await controller.initialize();
        transcript.push(...lines());
        await controller.submitPrompt("what do you remember?");
        afterTurn.push(...lines());
        reply = controller.getState().messages.at(-1)?.text ?? "";
      } finally {
        controller.dispose();
      }
    },
  });

  // The state and session files went in before agrt, with no files scope to
  // undo them, and the exec bit is restored.
  expect(record.writes).toContain("/mnt/state/tools/run.sh");
  expect(record.writes).toContain("/mnt/files/report.md");
  // The two folders are the session's host folders, under its own id.
  const sessionRoot = join(workDir, "aex-home", "sessions", sessionId);
  expect(record.mounts).toEqual([
    {
      hostPath: await realpath(join(sessionRoot, "state-root")),
      guestPath: "/mnt/state",
    },
    {
      hostPath: await realpath(join(sessionRoot, "files-root")),
      guestPath: "/mnt/files",
    },
  ]);
  expect((await stat(join(sessionRoot, "files-root"))).isDirectory()).toBe(
    true,
  );
  const agrtAt = record.shell.findIndex((c) => c.includes("/app/agrt"));
  expect(record.shell.findIndex((c) => c.includes("chmod"))).toBeLessThan(
    agrtAt,
  );
  // The hydration PUT under the export's own session id, with the whole
  // log (reasoning traces included); after it, only plain reattaches (the
  // terminal chat's, and the last read of the log), which send no log.
  expect(new Set(record.puts.map((put) => put.path))).toEqual(
    new Set([`/portal.v1/sessions/${sessionId}`]),
  );
  for (const put of record.puts.slice(1)) expect(put.body).toEqual({});
  const seedEvents = record.puts[0]?.body.events ?? [];
  expect(seedEvents).toEqual(log);
  // The TUI shows the old conversation, and the next turn sees it.
  expect(transcript).toEqual([
    "user: my name is Ada",
    "assistant: I remember: my name is Ada",
    "user: I like tea",
    "assistant: I remember: my name is Ada | I like tea",
  ]);
  expect(reply).toBe(
    "I remember: my name is Ada | I like tea | what do you remember?",
  );
  // The first prompt's subscription replays the old turns; they are not
  // shown a second time.
  expect(afterTurn).toEqual([
    ...transcript,
    "user: what do you remember?",
    `assistant: ${reply}`,
  ]);
  expect(record.killed).toBe(1);

  const artifact = process.env.AEX_E2E_ARTIFACT;
  if (artifact) {
    await writeFile(
      artifact,
      `${JSON.stringify(
        {
          test: "aex run --from-export (5D-551)",
          exportedEvents: log.length,
          seedEvents: seedEvents.length,
          guestWrites: record.writes.filter((p) => !p.endsWith(".nul")),
          shell: record.shell,
          transcript,
          afterNextTurn: afterTurn,
        },
        null,
        2,
      )}\n`,
    );
  }
});

test("runLocalAgent --from-export refuses --chat and --web before it boots", async () => {
  for (const flag of [{ chat: true }, { web: true }]) {
    await expect(
      runLocalAgent({
        bundleOrDir: sourceDir,
        apiUrl: "https://api.example/v1",
        fromExport: join(workDir, "unused.tar.gz"),
        sandboxFactory: async () => {
          throw new Error("must not boot");
        },
        ...flag,
      }),
    ).rejects.toThrow(/--from-export opens the terminal chat/);
  }
});

test("runLocalAgent --from-export refuses an export whose session is saved here already", async () => {
  const log = await realConversation(["hello"]);
  const sessionId = log[0]?.sessionId ?? "";
  const file = await writeExport(log);
  const folders = sessionFolders(sessionId);
  await makeSessionFolders(folders);
  await writeSessionMeta(folders, {
    sessionId,
    agent: { name: "run-agent", version: "1.0.0", sha256: "a".repeat(64) },
    source: sourceDir,
  });
  await writeFile(join(folders.filesRoot, "newer.md"), "kept");
  await expect(
    runLocalAgent({
      bundleOrDir: sourceDir,
      apiUrl: "https://api.example/v1",
      fromExport: file,
      sandboxFactory: async () => {
        throw new Error("must not boot");
      },
    }),
  ).rejects.toThrow(`--resume ${sessionId}`);
  expect(await readFile(join(folders.filesRoot, "newer.md"), "utf8")).toBe(
    "kept",
  );
});

test("runLocalAgent refuses a session another run is serving", async () => {
  const folders = sessionFolders("s-busy");
  await makeSessionFolders(folders);
  await writeSessionMeta(folders, {
    sessionId: "s-busy",
    agent: { name: "run-agent", version: "1.0.0", sha256: "a".repeat(64) },
    source: await realpath(sourceDir),
  });
  const release = await lockSession(folders);
  try {
    await expect(
      runLocalAgent({
        bundleOrDir: sourceDir,
        apiUrl: "https://api.example/v1",
        model: "m",
        resume: "s-busy",
        sandboxFactory: async () => {
          throw new Error("must not boot");
        },
      }),
    ).rejects.toThrow("in use by another aex run");
  } finally {
    await release();
  }
});

test("runLocalAgent --from-export tears down and fails when the agent refuses the history", async () => {
  const file = await writeExport(await realConversation(["hello"]));
  const record = newRecord();
  const refusing = {
    fetch: (request: Request) =>
      request.method === "PUT"
        ? Response.json(
            {
              error: {
                code: "hydration-insufficient",
                message: "unknown checkpoint",
              },
            },
            { status: 409 },
          )
        : createFixtureAgent().fetch(request),
  };
  let chatOpened = false;
  await expect(
    runLocalAgent({
      bundleOrDir: sourceDir,
      apiUrl: "https://api.example/v1",
      port: await pickFreePort(),
      fromExport: file,
      sandboxFactory: exportSandbox(refusing, record),
      chatRunner: async () => {
        chatOpened = true;
      },
    }),
  ).rejects.toThrow(/current release cannot resume this session/);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(chatOpened).toBe(false);
  expect(record.killed).toBe(1);
});

test("runLocalAgent --from-export refuses an agent that keeps no event log", async () => {
  const file = await writeExport(await realConversation(["hello"]));
  const record = newRecord();
  await expect(
    runLocalAgent({
      bundleOrDir: sourceDir,
      apiUrl: "https://api.example/v1",
      port: await pickFreePort(),
      fromExport: file,
      sandboxFactory: exportSandbox(
        createFixtureAgent({ hydration: "none" }),
        record,
      ),
      chatRunner: async () => {},
    }),
  ).rejects.toThrow(/cannot take a chat history/);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(record.puts).toHaveLength(0);
  expect(record.killed).toBe(1);
});

test("runLocalAgent --from-export in platform mode asks for no files scope and refuses a backend that ignores it", async () => {
  const file = await writeExport(await realConversation(["hello"]));
  for (const echoed of [false, true]) {
    const record = newRecord();
    const requests: MintRuntimeSessionRequest[] = [];
    const lifecycle: string[] = [];
    const run = runLocalAgent({
      bundleOrDir: sourceDir,
      port: await pickFreePort(),
      fromExport: file,
      grants: "none",
      sandboxFactory: exportSandbox(
        createFixtureAgent({ runTurn: rememberingTurn }),
        record,
      ),
      chatRunner: async () => {},
      runModeResolver: async () => ({
        kind: "platform",
        platformUrl: "https://app.example",
      }),
      // SAFETY: the run calls only these three lifecycle methods.
      lifecycleClientFactory: (() => ({
        listConnectors: async () => ({ connectors: [] }),
        touchChatSession: async () => ({}),
        releaseChatSession: async (request: { chatSessionId?: string }) => {
          lifecycle.push(`release:${request.chatSessionId}`);
          return {};
        },
      })) as never,
      // SAFETY: the poller calls only these two approval methods.
      approvalClientFactory: () =>
        ({
          listPendingRuntimeApprovals: async () => ({ approvals: [] }),
          resolveRuntimeApproval: async () => ({}),
        }) as never,
      approvalSurface: { update: () => {} },
      runtimeSessionMinter: async (_platformUrl, request) => {
        requests.push(request);
        return {
          chatSessionId: "cs-export",
          runtimeToken: "rt-token",
          tokensUrl: "https://app.example/api/tokens/v1",
          runtimeUrl: "https://app.example/api/v1/rt",
          grantedMemory: [],
          grantedWeb: [],
          grantedUserSummary: [],
          grantedPay: [],
          connectors: [],
          resolvedModels: [],
          localFilesOnly: echoed,
        };
      },
    });
    if (echoed) {
      await run;
      expect(record.puts[0]?.body.events?.length).toBeGreaterThan(0);
      expect(record.writes).toContain("/mnt/state/tools/run.sh");
    } else {
      await expect(run).rejects.toThrow(/cannot run an exported chat without/);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(record.killed).toBe(0);
    }
    expect(requests[0]?.localFilesOnly).toBe(true);
    // The minted session is released either way.
    expect(lifecycle).toEqual(["release:cs-export"]);
  }
});

test("buildWebChatUrl puts the agent bearer in the fragment, not the query", () => {
  const webUrl = new URL(
    buildWebChatUrl("http://localhost:18080", "cs-1", undefined, "tok"),
  );
  expect(webUrl.hash).toBe("#agentBearer=tok");
  expect(webUrl.search).not.toContain("tok");
  expect(new URL(buildWebChatUrl("http://localhost:18080")).hash).toBe("");
});

test("runLocalAgent gives the guest a per-run bearer, and the chat client sends it", async () => {
  const tokens: string[] = [];
  const unauthenticated: number[] = [];
  const authenticated: number[] = [];

  // The fake guest behaves like a real agent: it gates its listener on
  // the token it finds in its own env.
  const sandboxFactory = async (spec: SandboxSpec): Promise<SandboxLike> => {
    const token = spec.env.PORTAL_BEARER_TOKEN ?? "";
    tokens.push(token);
    const agent = createFixtureAgent({ bearerToken: token });
    const server = Bun.serve({
      port: spec.hostPort,
      fetch: (r) => agent.fetch(r),
    });
    return {
      shell: async () => ({ stdout: () => "", stderr: () => "" }),
      copyFromHost: async () => {},
      write: async () => {},
      mkdir: async () => {},
      kill: async () => {
        server.stop(true);
      },
    };
  };

  const run = async () =>
    runLocalAgent({
      bundleOrDir: sourceDir,
      apiUrl: "https://api.example/v1",
      model: "m",
      port: await pickFreePort(),
      tui: true,
      sandboxFactory,
      chatRunner: async (options) => {
        // A request with no credentials is refused, as another local
        // account's would be.
        const bare = await fetch(`${options.url}/portal.v1/sessions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ platform: "aex", uuid: "other-account" }),
        });
        unauthenticated.push(bare.status);
        // The real chat client, as `aex run --tui` builds it, gets through.
        const controller = createChatController(options);
        try {
          await controller.initialize();
          await controller.submitPrompt("hello");
          authenticated.push(
            controller.getState().messages.some((m) => m.text.includes("hello"))
              ? 200
              : 0,
          );
        } finally {
          controller.dispose();
        }
      },
    });
  await run();
  await run();

  expect(unauthenticated).toEqual([401, 401]);
  expect(authenticated).toEqual([200, 200]);
  // A fresh token every run.
  expect(tokens[0]).toMatch(/^[0-9a-f]{64}$/);
  expect(tokens[1]).toMatch(/^[0-9a-f]{64}$/);
  expect(tokens[0]).not.toBe(tokens[1]);
});

test("the chat client keeps the run bearer for its own agent and never sends it to another URL", async () => {
  const seen: Array<{ url: string; authorization: string | null }> = [];
  const recordingFetch = stubFetch((input, init) => {
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    seen.push({
      url: input instanceof Request ? input.url : String(input),
      authorization: headers.get("authorization"),
    });
    return new Response("{}", { status: 500 });
  });
  const controller = createChatController({
    url: "http://localhost:18000",
    bearerToken: "run-token",
    fetch: recordingFetch,
  });
  await controller.initialize().catch(() => undefined);
  await controller.resetAgentUrl("http://elsewhere.example:9");
  await controller.initialize().catch(() => undefined);
  controller.dispose();
  const own = seen.filter((r) => r.url.startsWith("http://localhost:18000"));
  const other = seen.filter((r) =>
    r.url.startsWith("http://elsewhere.example"),
  );
  expect(own.length).toBeGreaterThan(0);
  expect(other.length).toBeGreaterThan(0);
  expect(own.every((r) => r.authorization === "Bearer run-token")).toBe(true);
  expect(other.every((r) => r.authorization === null)).toBe(true);
});

test("runLocalAgent --from-export hydrates an agent that gates its listener on the run bearer", async () => {
  const log = await realConversation(["my name is Ada"]);
  const file = await writeExport(log);
  const record = newRecord();
  let guestBearer: string | undefined;

  // The fake guest gates its listener on the token from its own env, as the
  // a real agent does, so a hydration call with no token gets 401.
  await runLocalAgent({
    bundleOrDir: sourceDir,
    apiUrl: "https://api.example/v1",
    model: "m",
    port: await pickFreePort(),
    fromExport: file,
    sandboxFactory: (spec) => {
      guestBearer = spec.env.PORTAL_BEARER_TOKEN;
      return exportSandbox(
        createFixtureAgent({
          runTurn: rememberingTurn,
          bearerToken: guestBearer,
        }),
        record,
      )(spec);
    },
    chatRunner: async () => {},
  });

  expect(guestBearer).toMatch(/^[0-9a-f]{64}$/);
  // The hydration PUT carried the whole log, so it passed the gate.
  expect(record.puts[0]?.body.events).toEqual(log);
  expect(record.killed).toBe(1);
});

test("the ready banner and the opened-chat log print the whole web chat URL", async () => {
  const webUrl = buildWebChatUrl(
    "http://localhost:18080",
    "cs-1",
    "https://chat.example/",
    "secret-tok",
  );
  const logs: string[] = [];
  const log = spyOn(console, "log").mockImplementation((m?: string) => {
    logs.push(String(m));
  });
  const warn: string[] = [];
  const warnSpy = spyOn(console, "warn").mockImplementation((m?: string) => {
    warn.push(String(m));
  });
  try {
    printReadyBanner("http://localhost:18080", webUrl, true);
    await openWebChatPage(
      "http://localhost:18080",
      { openWebUrl: async () => {} },
      "cs-1",
      "https://chat.example/",
      "secret-tok",
    );
    await openWebChatPage(
      "http://localhost:18080",
      {
        openWebUrl: async () => {
          throw new Error("no browser");
        },
      },
      "cs-1",
      "https://chat.example/",
      "secret-tok",
    );
  } finally {
    log.mockRestore();
    warnSpy.mockRestore();
  }
  const out = logs.join("\n");
  // The link only works with the run bearer, so the user can copy it.
  expect(out).toContain(webUrl);
  expect(out).not.toContain("<redacted>");
  expect(out).not.toContain("aex chat http");
  expect(out).toContain("aex run --tui");
  expect(warn.join("\n")).toContain("secret-tok");
});
