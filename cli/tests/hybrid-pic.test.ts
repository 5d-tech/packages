// An isolated CLI launch uses a fake Agency endpoint and an in-process Portal server.
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createRuntime,
  ephemeralRuntimeStore,
  launchPic,
  serveRuntime,
} from "@pic-protocol/core";
import {
  createFixtureAgent,
  parseJsonObjectText,
} from "@portal-protocol/core/v1";
import { Command } from "commander";
import { saveCredentials } from "../src/cli/credentials";
import { createAppServiceClient } from "../src/cli/platformApi";
import { type RunLocalAgentOptions, runLocalAgent } from "../src/cli/run";
import {
  addRuntimeProvider,
  registerRuntimeConfiguration,
  runtimeConfigStore,
} from "../src/cli/runtimeConfig";
import { startPicServer } from "../src/cli/servePic";

let root = "";
const previous = process.env.XDG_CONFIG_HOME;
const endpoint = process.env.TOKENS_URL;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "aex-hybrid-"));
  process.env.XDG_CONFIG_HOME = root;
  delete process.env.TOKENS_URL;
  await mkdir(join(root, "agent"));
  await writeFile(join(root, "agent", "agent.js"), "");
  await writeFile(
    join(root, "agent", "agent.json"),
    JSON.stringify({
      manifestVersion: 1,
      name: "planner",
      version: "1.0.0",
      entrypoint: "node agent.js",
      runtime: {
        model: { default: { type: "llm", recommended: ["local"] } },
        memory: ["owned"],
      },
    }),
  );
});
afterEach(async () => {
  if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = previous;
  if (endpoint === undefined) delete process.env.TOKENS_URL;
  else process.env.TOKENS_URL = endpoint;
  await rm(root, { recursive: true, force: true });
});

/** Save the selection through the command and read it back using the normal config path. */
async function edit(part: "models" | "context", source = "agency") {
  const program = new Command();
  registerRuntimeConfiguration(program, program.command("config"));
  await program.parseAsync(["pic", "edit", "work", `--${part}`, source], {
    from: "user",
  });
  return (await (await runtimeConfigStore()).read()).profiles[0]?.agency;
}

/** Host boundaries are real HTTP. The agent lives in a disposable fixture instead of a VM. */
async function setup() {
  const calls: string[] = [];
  const releases: unknown[] = [];
  const host = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      calls.push(path);
      if (path === "/v1/models")
        return Response.json({ data: [{ id: "local" }] });
      if (path === "/tokens/models") {
        expect(request.headers.get("authorization")).toBe(
          "Bearer upstream-secret",
        );
        return Response.json({
          data: [
            {
              id: "default",
              type: "llm",
              owned_by: "session",
              pinned: "agency",
            },
          ],
        });
      }
      if (path === "/rt/mcp") {
        const uri = request.headers.get("mcp-name");
        const text = JSON.stringify({
          version: 2,
          run: { runtimeSessionId: "agency-run" },
          config: { models: { default: { type: "llm", id: "agency" } } },
        });
        return Response.json({
          jsonrpc: "2.0",
          id: parseJsonObjectText(await request.text())?.id,
          result: { contents: [{ uri, text }] },
        });
      }
      if (path.endsWith("/ReleaseChatSession"))
        releases.push(await request.json());
      if (path.endsWith("/ListConnectors"))
        return Response.json({ connectors: [] });
      if (path.endsWith("/ListPendingRuntimeApprovals"))
        return Response.json({ approvals: [] });
      return Response.json({});
    },
  });
  const origin = `http://127.0.0.1:${host.port}`;
  await addRuntimeProvider("openai-compatible", "local-models", {
    baseUrl: `${origin}/v1`,
  });
  await addRuntimeProvider("file-memory", "memory", {
    directory: join(root, "memory"),
  });
  const store = await runtimeConfigStore();
  const config = await store.read();
  config.profiles.push({
    name: "work",
    models: "local-models",
    model: "local",
    memory: "memory",
    aliases: {},
  });
  config.defaultProfile = "work";
  await store.write(config);
  const client = createAppServiceClient(origin, async () => "test-login");
  const mints: unknown[] = [];
  const options: RunLocalAgentOptions = {
    bundleOrDir: join(root, "agent"),
    aexHome: join(root, "home"),
    platform: origin,
    newSession: true,
    lifecycleClientFactory: () => client,
    approvalClientFactory: () => {
      calls.push("Agency approvals");
      return client;
    },
    approvalSurface: { update() {} },
    runtimeSessionMinter: async (_, request) => {
      mints.push(request);
      return {
        chatSessionId: "agency-run",
        runtimeToken: "upstream-secret",
        tokensUrl: `${origin}/tokens`,
        runtimeUrl: `${origin}/rt`,
        grantedMemory: [],
        grantedWeb: [],
        grantedUserSummary: [],
        grantedPay: [],
        connectors: [],
        model: "agency",
        resolvedModels: [{ alias: "default", type: "llm", model: "agency" }],
        localFilesOnly: true,
      };
    },
    waitForShutdown: async () => {},
  };
  return { options, mints, releases, calls, host };
}

/** Simulate the broker request with the credential supplied to the sandbox host. */
function sandbox(
  expected: string,
): NonNullable<RunLocalAgentOptions["sandboxFactory"]> {
  return async (spec) => {
    expect(JSON.stringify(spec)).not.toContain("upstream-secret");
    expect(spec.env.PIC_URL).toBe(
      `http://host.microsandbox.internal:${spec.localRuntimePort}/rt`,
    );
    expect(spec.env.PIC_TOKENS_URL).toBe(
      `http://host.microsandbox.internal:${spec.localRuntimePort}/tokens`,
    );
    if (!spec.authSecret) throw new Error("Missing local token");
    const models = await fetch(
      `http://127.0.0.1:${spec.localRuntimePort}/tokens/models`,
      { headers: { authorization: `Bearer ${spec.authSecret.value}` } },
    );
    expect(await models.json()).toMatchObject({
      data: [{ id: "default", pinned: expected }],
    });
    const agent = createFixtureAgent({
      bearerToken: spec.env.PORTAL_BEARER_TOKEN,
    });
    const server = Bun.serve({
      port: spec.hostPort,
      fetch: (request) => agent.fetch(request),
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
}

test("a saved hybrid profile mints one model session without local permissions, releases it and can switch back to local providers", async () => {
  const { options, mints, releases, calls, host } = await setup();
  try {
    expect(await edit("models")).toBe("models");
    await runLocalAgent({
      ...options,
      model: "agency",
      grants: "shared",
      sandboxFactory: sandbox("agency"),
    });
    expect(mints).toHaveLength(1);
    expect(mints[0]).toMatchObject({
      localFilesOnly: true,
      model: "agency",
      memory: [],
      web: [],
      mcpKeys: [],
      connectorIds: [],
    });
    expect(calls).toEqual([
      "/tokens/models",
      expect.stringContaining("/ReleaseChatSession"),
    ]);
    expect(releases).toEqual([{ chatSessionId: "agency-run" }]);
    expect(await edit("models", "local")).toBeUndefined();
    await runLocalAgent({
      ...options,
      sandboxFactory: sandbox("local"),
    });
    expect(mints).toHaveLength(1);
  } finally {
    host.stop(true);
  }
});

test("Agency context owns grants and approval polling, while local model pins stay private", async () => {
  const { options, mints, releases, calls, host } = await setup();
  try {
    expect(await edit("context")).toBe("context");
    await runLocalAgent({
      ...options,
      model: "local",
      grants: "shared",
      sandboxFactory: sandbox("local"),
    });
    expect(mints).toHaveLength(1);
    expect(mints[0]).toMatchObject({
      localFilesOnly: true,
      memory: ["shared"],
      target: { kind: "local", modelSlots: [] },
      modelOverrides: {},
    });
    expect(mints[0]).not.toHaveProperty("target.recommendedModel");
    expect(mints[0]).not.toHaveProperty("model", "local");
    expect(calls).toContain("/v1/models");
    expect(calls).not.toContain("/tokens/models");
    expect(calls).toContain("Agency approvals");
    expect(releases).toEqual([{ chatSessionId: "agency-run" }]);
  } finally {
    host.stop(true);
  }
});

test("a failed local launch releases Agency and conflicting flags fail before mint", async () => {
  const { options, mints, releases, host } = await setup();
  try {
    await edit("models");
    await expect(
      runLocalAgent({ ...options, connector: ["mail"] }),
    ).rejects.toThrow("Agency context");
    expect(mints).toHaveLength(0);
    await edit("models", "local");
    await edit("context");
    await expect(
      runLocalAgent({ ...options, model: "missing" }),
    ).rejects.toThrow("No model satisfies");
    expect(releases).toEqual([{ chatSessionId: "agency-run" }]);
  } finally {
    host.stop(true);
  }
});

test("start with Agency models and local memory without configuring a second model account", async () => {
  const { options, mints, host } = await setup();
  const previousHome = process.env.AEX_HOME;
  process.env.AEX_HOME = join(root, "starter-home");
  try {
    const program = new Command();
    registerRuntimeConfiguration(program, program.command("config"));
    await program.parseAsync(["pic", "add", "starter", "--models", "agency"], {
      from: "user",
    });
    const profile = (await (await runtimeConfigStore()).read()).profiles.find(
      (p) => p.name === "starter",
    );
    expect(profile).toEqual({
      name: "starter",
      memory: "local-files",
      agency: "models",
      aliases: {},
    });
    await runLocalAgent({
      ...options,
      runtimeProfile: "starter",
      sandboxFactory: sandbox("agency"),
    });
    expect(mints).toHaveLength(1);
  } finally {
    if (previousHome === undefined) delete process.env.AEX_HOME;
    else process.env.AEX_HOME = previousHome;
    host.stop(true);
  }
});

/** Register the implementation through the same commands that manage built-in profiles. */
async function registerCustom(...args: string[]) {
  const program = new Command();
  registerRuntimeConfiguration(program, program.command("config"));
  await program.parseAsync(["pic", "add", "custom", ...args], { from: "user" });
  await program.parseAsync(["pic", "use", "custom"], { from: "user" });
}

test("a standalone HTTP PIC uses a separate guest secret and no Agency account", async () => {
  const { options, mints, host } = await setup();
  const old = process.env.TEST_PIC_BEARER;
  const model = { id: "standalone", type: "llm" as const, capabilities: [] };
  const runtime = createRuntime({
    runtimeVersion: "2026-12-11",
    store: ephemeralRuntimeStore(),
    models: new Map([
      [
        "gateway",
        {
          async catalog() {
            return [model];
          },
          async request() {
            return Response.json({});
          },
        },
      ],
    ]),
  });
  const session = await launchPic(runtime, {
    ownerId: "owner",
    agentId: "planner",
    conversationId: "external",
    grants: [],
    aliases: { default: { provider: "gateway", type: "llm", model } },
  });
  const server = await serveRuntime(runtime, { host: "127.0.0.1", port: 0 });
  try {
    await registerCustom(
      "--url",
      `http://127.0.0.1:${server.port}`,
      "--token-env",
      "TEST_PIC_BEARER",
    );
    delete process.env.TEST_PIC_BEARER;
    await expect(runLocalAgent(options)).rejects.toThrow("TEST_PIC_BEARER");
    process.env.TEST_PIC_BEARER = session.token;
    await runLocalAgent({
      ...options,
      sandboxFactory: async (spec) => {
        expect(JSON.stringify(spec)).not.toContain(session.token);
        return sandbox("standalone")(spec);
      },
    });
    expect(mints).toHaveLength(0);
    expect(
      JSON.stringify(await (await runtimeConfigStore()).read()),
    ).not.toContain(session.token);
  } finally {
    if (old === undefined) delete process.env.TEST_PIC_BEARER;
    else process.env.TEST_PIC_BEARER = old;
    await server.close();
    await session.dispose();
    host.stop(true);
  }
});

test("only the chosen module executes and a failed sandbox closes the custom session", async () => {
  const { options, mints, host } = await setup();
  try {
    const file = join(root, "custom.mjs");
    const marker = join(root, "marker");
    await writeFile(
      file,
      `import {appendFileSync} from 'node:fs';
      const mark=x=>appendFileSync(${JSON.stringify(marker)},x);
      mark("import ");
      export async function launch({conversationId}) {
        if(!conversationId)throw new Error("Missing identity");
        mark("launch ");
        return {token:"custom-run",endpoint:{async fetch(){return Response.json({});}},grants:[],models:[{alias:"default",type:"llm",model:"my-model"}],async dispose(){mark("dispose");}};
      }`,
    );
    await registerCustom("--module", file);
    expect(await Bun.file(marker).exists()).toBeFalse();
    await expect(
      runLocalAgent({
        ...options,
        sandboxFactory: async () => {
          throw new Error("boot failed");
        },
      }),
    ).rejects.toThrow("boot failed");
    expect(await readFile(marker, "utf8")).toBe("import launch dispose");
    expect(mints).toHaveLength(0);
  } finally {
    host.stop(true);
  }
});

test("the public module example supplies art from OpenRouter while Agency owns text and context", async () => {
  const { options, mints, host, releases } = await setup();
  const old = {
    AEX_HOME: process.env.AEX_HOME,
    OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
  };
  const png =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jkX8AAAAASUVORK5CYII=";
  let images = 0;
  const gateway = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      expect(request.headers.get("authorization")).toBe("Bearer art-key");
      const path = new URL(request.url).pathname;
      if (path === "/models/user") return Response.json({ data: [] });
      if (path === "/images/models")
        return Response.json({ data: [{ id: "vendor/image" }] });
      if (path === "/images") {
        expect(await request.json()).toMatchObject({
          model: "vendor/image",
          prompt: "frog",
        });
        images++;
        return Response.json({ data: [{ b64_json: png }] });
      }
      return new Response(null, { status: 404 });
    },
  });
  try {
    process.env.AEX_HOME = join(root, "custom-home");
    process.env.OPENROUTER_API_KEY = "art-key";
    const path = join(root, "custom.mjs");
    const example = await readFile(
      join(import.meta.dir, "../examples/agency-images.mjs"),
      "utf8",
    );
    await symlink(
      join(import.meta.dir, "../node_modules"),
      join(root, "node_modules"),
      "dir",
    );
    await writeFile(
      path,
      example.replace(
        "https://openrouter.ai/api/v1",
        `http://127.0.0.1:${gateway.port}`,
      ),
    );
    const manifest = join(root, "agent", "agent.json");
    const source = JSON.parse(await readFile(manifest, "utf8"));
    source.runtime.model.art = { type: "image", recommended: ["vendor/image"] };
    await writeFile(manifest, JSON.stringify(source));
    await registerCustom("--module", path);
    await expect(
      runLocalAgent({
        ...options,
        modelAlias: ["art=vendor/image"],
        sandboxFactory: async (spec) => {
          expect(JSON.stringify(spec)).not.toContain("art-key");
          expect(JSON.stringify(spec)).not.toContain("upstream-secret");
          const base = `http://127.0.0.1:${spec.localRuntimePort}`;
          const headers = {
            authorization: `Bearer ${spec.authSecret?.value}`,
            "content-type": "application/json",
          };
          expect(
            await (await fetch(`${base}/tokens/models`, { headers })).json(),
          ).toMatchObject({
            data: [
              { id: "default", pinned: "agency" },
              { id: "art", pinned: "vendor/image" },
            ],
          });
          const info = await fetch(`${base}/rt/mcp`, {
            method: "POST",
            headers: {
              ...headers,
              "mcp-method": "resources/read",
              "mcp-name": "rt://info",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: "guest",
              method: "resources/read",
              params: { uri: "rt://info" },
            }),
          });
          const facts = JSON.parse(
            JSON.parse(await info.text()).result.contents[0].text,
          );
          expect(facts.config.models).toMatchObject({
            default: { id: "agency" },
            art: { id: "vendor/image" },
          });
          const image = await fetch(`${base}/tokens/images/generations`, {
            method: "POST",
            headers,
            body: JSON.stringify({ model: "art", prompt: "frog" }),
          });
          expect(await image.json()).toMatchObject({
            data: [{ b64_json: png }],
          });
          throw new Error("end of fixture");
        },
      }),
    ).rejects.toThrow("end of fixture");
    expect(images).toBe(1);
    expect(mints).toHaveLength(1);
    expect(JSON.stringify(mints)).not.toContain("vendor/image");
    expect(mints[0]).toMatchObject({
      target: { modelSlots: [{ alias: "default" }] },
    });
    expect(releases).toEqual([{ chatSessionId: "agency-run" }]);
  } finally {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    gateway.stop(true);
    host.stop(true);
  }
});

// Exercise both interfaces through the same host socket and the real profile loader.
test("a standalone profile shares only its HTTP data plane", async () => {
  const { host } = await setup();
  const previousHome = process.env.AEX_HOME;
  process.env.AEX_HOME = join(root, "home");
  try {
    const server = await startPicServer({ port: "0" });
    const base = server.session.runtimeUrl;
    try {
      const model = base + "/tokens/models";
      const listing = await fetch(model);
      expect(listing.status).toBe(200);
      expect(await listing.text()).toContain("local");
      for (const path of ["/pair", "/sessions", "/rt/mcp", "/tokens/other"]) {
        expect((await fetch(base + path, { method: "POST" })).status).toBe(404);
      }
      for (const path of ["/mcp", "/info", "/tokens/models"]) {
        expect(
          (
            await fetch(base + path, {
              headers: { origin: "https://untrusted.example" },
            })
          ).status,
        ).toBe(403);
      }
      const post = (method: string, params: Record<string, string> = {}) =>
        fetch(base + "/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        });
      expect(
        await (
          await post("initialize", { protocolVersion: "2025-06-18" })
        ).text(),
      ).toContain("2025-06-18");
      const tools = await post("tools/list");
      expect(tools.status).toBe(200);
      const listingText = await tools.text();
      expect(listingText).toContain('"tools"');
      expect(listingText).not.toMatch(/schedule|resume|memory_write|pay_spend/);
      expect((await post("resources/read", { uri: "pic://info" })).status).toBe(
        200,
      );
      expect(
        (await fetch(base + "/mcp", { method: "POST", body: "{}" })).status,
      ).toBe(415);
    } finally {
      await server.close();
    }
    await expect(fetch(base + "/info")).rejects.toThrow();
  } finally {
    host.stop(true);
    if (previousHome === undefined) delete process.env.AEX_HOME;
    else process.env.AEX_HOME = previousHome;
  }
});

test("one delegated run keeps login and upstream credentials out of the local HTTP API", async () => {
  const previousPlatform = process.env.AEX_PLATFORM_URL;
  const received: string[] = [];
  const operations: string[] = [];
  const host = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { pathname, origin } = new URL(req.url);
      if (pathname === "/pic/sessions") {
        if (req.headers.get("authorization") !== "Bearer host-login")
          return new Response(null, { status: 401 });
        const body = parseJsonObjectText(await req.text());
        const op = String(body?.op);
        operations.push(op);
        if (op === "close") return new Response(null, { status: 204 });
        if (body?.scope !== "models:inference runtime:tools")
          return new Response(null, { status: 403 });
        return Response.json({
          session_id: "run",
          run_token: "private-bearer",
          expires_in: 3600,
          tokens_url: origin + "/pic/tokens",
          runtime_url: origin + "/pic",
        });
      }
      if (!pathname.startsWith("/pic/")) return Response.json({});
      if (
        req.headers.get("authorization") !== "Bearer private-bearer" ||
        req.headers.has("cookie")
      )
        return new Response(null, { status: 401 });
      received.push(pathname);
      return Response.json(
        { ok: true },
        {
          headers: {
            "set-cookie": "private=secret",
            "x-private": "private-bearer",
          },
        },
      );
    },
  });
  try {
    const platform = "http://127.0.0.1:" + host.port;
    process.env.AEX_PLATFORM_URL = platform;
    await saveCredentials(platform, {
      kind: "oauth2",
      refreshToken: "refresh",
      accessToken: "host-login",
      accessTokenExpiresAt: new Date(Date.now() + 900000).toISOString(),
    });
    await expect(startPicServer({ port: "0" })).rejects.toThrow("explicitly");
    const server = await startPicServer({ profile: "agency", port: "0" });
    try {
      for (const route of [
        "/tokens/models",
        "/tokens/chat/completions",
        "/tokens/systemone",
        "/tokens/images/generations",
        "/tokens/images/edits",
        "/tokens/audio/speech",
        "/mcp",
      ]) {
        const get = route.endsWith("/models");
        const r = await fetch(server.session.runtimeUrl + route, {
          method: get ? "GET" : "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer caller",
            cookie: "local=value",
          },
          body: get
            ? undefined
            : JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        });
        expect(r.status).toBe(200);
        expect(r.headers.has("set-cookie")).toBe(false);
        expect(r.headers.has("x-private")).toBe(false);
        expect(received.at(-1)).toBe("/pic" + route);
      }
    } finally {
      await Promise.all([server.close(), server.close()]);
    }
    expect(operations).toEqual(["open", "close"]);
  } finally {
    host.stop(true);
    if (previousPlatform === undefined) delete process.env.AEX_PLATFORM_URL;
    else process.env.AEX_PLATFORM_URL = previousPlatform;
  }
});
