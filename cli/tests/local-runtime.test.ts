// Independent launch tests exercise profiles, aliases and host policy without a microVM.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentManifestSchema, PIC_VERSION } from "@axe-protocol/core";
import { AgentClient, createFixtureAgent } from "@portal-protocol/core/v1";
import { z } from "zod";
import { startLocalRuntime } from "../src/cli/localRuntime";
import {
  configureSandboxNetwork,
  localRuntimeNetworkPolicy,
  runLocalAgent,
} from "../src/cli/run";
import {
  addRuntimeProvider,
  runtimeConfigStore,
} from "../src/cli/runtimeConfig";

let directory = "";
let previous: string | undefined;
beforeEach(async () => {
  previous = process.env.XDG_CONFIG_HOME;
  directory = await mkdtemp(join(tmpdir(), "aex-local-runtime-"));
  process.env.XDG_CONFIG_HOME = directory;
});
afterEach(async () => {
  if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = previous;
  await rm(directory, { recursive: true, force: true });
});

test("local runtime host access is confined to DNS and its listener port", () => {
  const policy = localRuntimeNetworkPolicy(18765, false);
  expect(policy.defaultEgress).toBe("deny");
  expect(policy.rules).toHaveLength(2);
  expect(policy.rules[1]?.ports).toEqual([{ start: 18765, end: 18765 }]);
  expect(policy.rules[1]?.destination).toEqual({
    kind: "group",
    group: "host",
  });
  expect(localRuntimeNetworkPolicy(18765, true).rules[2]?.destination).toEqual({
    kind: "group",
    group: "public",
  });
  expect(() => localRuntimeNetworkPolicy(0, false)).toThrow();
});

test("local runtime secrets use hostname identity and authorization-only HTTP substitution", async () => {
  const { NetworkBuilder } = await import("microsandbox");
  const authSecret = {
    value: "fixture-runtime-token",
    placeholder: "fixture-placeholder",
    allowedHosts: ["host.microsandbox.internal:18765"],
    tlsPorts: [],
  };
  const local = configureSandboxNetwork(new NetworkBuilder(), {
    hostPort: 18766,
    guestPort: 8082,
    localRuntimePort: 18765,
    internetOff: { allowedUrls: [] },
    authSecret,
  }).build();
  expect(local).toMatchObject({
    secrets: {
      secrets: [
        {
          allowedHosts: [{ exact: "host.microsandbox.internal" }],
          requireTlsIdentity: false,
          substitution: {
            headers: true,
            headerFields: ["authorization"],
            query: false,
            body: false,
          },
        },
      ],
    },
  });
  const remote = configureSandboxNetwork(new NetworkBuilder(), {
    hostPort: 18766,
    guestPort: 8082,
    authSecret: {
      ...authSecret,
      allowedHosts: ["runtime.example"],
      tlsPorts: [443],
    },
  }).build();
  expect(remote).toMatchObject({
    secrets: {
      secrets: [
        {
          allowedHosts: [{ exact: "runtime.example" }],
          requireTlsIdentity: true,
        },
      ],
    },
  });
});
test("profile starts an authenticated runtime without Agency and disposes its listener", async () => {
  const gateway = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch() {
      return Response.json({
        data: [{ id: "test/model", supported_parameters: ["tools"] }],
      });
    },
  });
  try {
    await addRuntimeProvider("openai-compatible", "fixture", {
      baseUrl: `http://127.0.0.1:${gateway.port}/v1`,
    });
    await addRuntimeProvider("file-memory", "memory", {
      directory: join(directory, "memory"),
    });
    await addRuntimeProvider("exa", "search", {});
    const store = await runtimeConfigStore();
    const config = await store.read();
    const search = config.providers.find((entry) => entry.name === "search");
    if (!search) throw new Error("Missing search provider");
    search.credential = { kind: "environment", name: "EXA_FIXTURE_KEY" };
    config.profiles.push({
      name: "test",
      models: "fixture",
      memory: "memory",
      model: "test/model",
      aliases: {},
      components: ["search"],
    });
    await store.write(config);
    const manifest = AgentManifestSchema.parse({
      manifestVersion: 1,
      name: "test",
      version: "0.1.0",
      entrypoint: "node agent.js",
      runtime: {
        model: { default: { type: "llm", capabilities: ["tool_use"] } },
      },
    });
    const local = await startLocalRuntime({
      profile: "test",
      manifest,
      agentId: "agent",
      conversationId: "chat",
      internet: false,
      grants: "owned,web:search",
      home: directory,
    });
    try {
      expect(local.session.runtimeUrl).toBe(
        `http://host.microsandbox.internal:${local.port}/rt`,
      );
      expect(local.session.resolvedModels).toEqual([
        { alias: "default", type: "llm", model: "test/model" },
      ]);
      expect(local.session.grantedWeb).toEqual(["search"]);
      const info = await fetch(`http://127.0.0.1:${local.port}/rt/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${local.session.runtimeToken}`,
          "content-type": "application/json",
          "MCP-Protocol-Version": "2026-07-28",
          "Mcp-Method": "resources/read",
          "Mcp-Name": "pic://info",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "resources/read",
          params: {
            uri: "pic://info",
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        }),
      });
      const document = z
        .object({
          result: z.object({
            contents: z.tuple([
              z.object({ uri: z.literal("pic://info"), text: z.string() }),
            ]),
          }),
        })
        .parse(await info.json());
      expect(JSON.parse(document.result.contents[0].text)).toMatchObject({
        runtimeVersion: PIC_VERSION,
      });
      const listing = await fetch(`http://127.0.0.1:${local.port}/rt/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${local.session.runtimeToken}`,
          "content-type": "application/json",
          "MCP-Protocol-Version": "2026-07-28",
          "Mcp-Method": "tools/list",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          params: {
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        }),
      });
      const listed = z
        .object({
          result: z.object({ tools: z.array(z.object({ name: z.string() })) }),
        })
        .parse(await listing.json());
      expect(
        listed.result.tools.some((tool) => tool.name === "web_search"),
      ).toBe(true);
      const url = `http://127.0.0.1:${local.port}/tokens/models`;
      expect((await fetch(url)).status).toBe(401);
      const response = await fetch(url, {
        headers: { authorization: `Bearer ${local.session.runtimeToken}` },
      });
      const body = z
        .object({ data: z.array(z.object({ pinned: z.string() })) })
        .parse(await response.json());
      expect(body.data[0]?.pinned).toBe("test/model");
    } finally {
      await local.dispose();
    }
    const resumed = await startLocalRuntime({
      profile: "test",
      manifest,
      agentId: "agent",
      conversationId: "chat",
      internet: false,
      home: directory,
    });
    try {
      expect(resumed.session.grantedWeb).toEqual(["search"]);
    } finally {
      await resumed.dispose();
    }
  } finally {
    gateway.stop(true);
  }
});

test("a separate Portal client can resume the run without a PIC token or platform session", async () => {
  const previousChat = process.env.AEX_CHAT_URL;
  const previousEndpoint = process.env.TOKENS_URL;
  const gateway = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => Response.json({ data: [{ id: "chat" }] }),
  });
  try {
    process.env.AEX_CHAT_URL = "http://localhost:3000";
    delete process.env.TOKENS_URL;
    const source = join(directory, "agent");
    await mkdir(source);
    await writeFile(join(source, "agent.js"), "");
    await writeFile(
      join(source, "agent.json"),
      JSON.stringify({
        manifestVersion: 1,
        name: "test",
        version: "0.1.0",
        entrypoint: "node agent.js",
      }),
    );
    await addRuntimeProvider("openai-compatible", "fixture", {
      baseUrl: `http://127.0.0.1:${gateway.port}/v1`,
    });
    await addRuntimeProvider("file-memory", "memory", {
      directory: join(directory, "memory"),
    });
    const store = await runtimeConfigStore();
    const config = await store.read();
    config.profiles.push({
      name: "personal",
      models: "fixture",
      memory: "memory",
      model: "chat",
      aliases: {},
    });
    await store.write(config);
    let picToken = "";
    let link = "";
    await runLocalAgent({
      bundleOrDir: source,
      runtimeProfile: "personal",
      aexHome: join(directory, "home"),
      chat: true,
      sandboxFactory: async (spec) => {
        if (!spec.authSecret) throw new Error("Missing local PIC credential");
        picToken = spec.authSecret.value;
        expect(spec.env.PIC_VERSION).toBe(PIC_VERSION);
        expect(spec.env.PIC_URL).toBe(
          `http://host.microsandbox.internal:${spec.localRuntimePort}/rt`,
        );
        expect(spec.env.PIC_AUTH_TOKEN).toBe(spec.authSecret.placeholder);
        expect(JSON.stringify(spec.env)).not.toContain(picToken);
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
      },
      openWebUrl: async (url) => {
        link = url;
      },
      waitForShutdown: async () => {
        const url = new URL(link);
        expect(url.origin).toBe("http://localhost:3000");
        expect(link).not.toContain(picToken);
        expect(url.searchParams.has("chatSessionId")).toBe(false);
        const client = new AgentClient({
          baseUrl: z.string().parse(url.searchParams.get("remoteUrl")),
          bearerToken: z
            .string()
            .parse(new URLSearchParams(url.hash.slice(1)).get("agentBearer")),
        });
        const session = await client.resumeSession(
          z.string().parse(url.searchParams.get("sessionId")),
        );
        try {
          await session.promptAndWait("hello");
        } finally {
          session.dispose();
        }
      },
    });
  } finally {
    gateway.stop(true);
    if (previousChat === undefined) delete process.env.AEX_CHAT_URL;
    else process.env.AEX_CHAT_URL = previousChat;
    if (previousEndpoint === undefined) delete process.env.TOKENS_URL;
    else process.env.TOKENS_URL = previousEndpoint;
  }
});

test("a signed-out first run can set up local PIC and continue without login", async () => {
  const previousHome = process.env.AEX_HOME;
  const previousEndpoint = process.env.TOKENS_URL;
  const gateway = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => Response.json({ data: [{ id: "chat" }] }),
  });
  try {
    process.env.AEX_HOME = join(directory, "home");
    delete process.env.TOKENS_URL;
    const source = join(directory, "agent");
    await mkdir(source);
    await writeFile(join(source, "agent.js"), "");
    await writeFile(
      join(source, "agent.json"),
      JSON.stringify({
        manifestVersion: 1,
        name: "test",
        version: "0.1.0",
        entrypoint: "node agent.js",
      }),
    );
    const answers = [
      "personal",
      "router",
      `http://127.0.0.1:${gateway.port}/v1`,
      "no",
    ];
    const choices = [
      "setup",
      "local",
      "openai-compatible",
      "none",
      "chat",
      "none",
      "local-files",
    ];
    const prompts: string[] = [];
    await expect(
      runLocalAgent({
        bundleOrDir: source,
        newSession: true,
        promptIO: {
          isTTY: true,
          async ask() {
            return z.string().parse(answers.shift());
          },
          async pick(title) {
            prompts.push(title);
            return choices.shift();
          },
          say() {},
          warn() {},
          close() {},
        },
        loginRunner: async () => {
          throw new Error("Unexpected login");
        },
        sandboxFactory: async (spec) => {
          expect(spec.env.PIC_URL).toBe(
            `http://host.microsandbox.internal:${spec.localRuntimePort}/rt`,
          );
          throw new Error("Reached local sandbox");
        },
      }),
    ).rejects.toThrow("Reached local sandbox");
    expect(prompts[0]).toBe("Sign in to Agency, or bring your own providers");
    expect(prompts[1]).toBe("PIC providers");
    const config = await (await runtimeConfigStore()).read();
    expect(config.profiles[0]?.name).toBe("personal");
    expect(config.defaultProfile).toBeUndefined();

    // Names may coincide with menu actions. Picking one is a one-run override.
    const personal = config.profiles[0];
    if (!personal) throw new Error("No profile saved");
    config.profiles.push({ ...personal, name: "login" });
    await (await runtimeConfigStore()).write(config);
    await expect(
      runLocalAgent({
        bundleOrDir: source,
        newSession: true,
        promptIO: {
          isTTY: true,
          async ask() {
            throw new Error("Unexpected setup");
          },
          async pick(title, items) {
            expect(title).toBe("Choose a PIC for this run");
            expect(items.map((item) => item.value)).toEqual([
              "login",
              "setup",
              "profile:personal",
              "profile:login",
            ]);
            expect(items[2]?.label).toBe("personal");
            expect(items[2]?.detail).toBe("chat");
            return items[3]?.value;
          },
          say() {},
          warn() {},
          close() {},
        },
        loginRunner: async () => {
          throw new Error("Unexpected login");
        },
        sandboxFactory: async (spec) => {
          expect(spec.localRuntimePort).toBeDefined();
          throw new Error("Used saved PIC");
        },
      }),
    ).rejects.toThrow("Used saved PIC");
    expect(
      (await (await runtimeConfigStore()).read()).defaultProfile,
    ).toBeUndefined();
  } finally {
    gateway.stop(true);
    if (previousHome === undefined) delete process.env.AEX_HOME;
    else process.env.AEX_HOME = previousHome;
    if (previousEndpoint === undefined) delete process.env.TOKENS_URL;
    else process.env.TOKENS_URL = previousEndpoint;
  }
});

test("resuming a conversation isolates grants by PIC and account and tolerates stale maintenance", async () => {
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      return new URL(request.url).pathname.startsWith("/down")
        ? new Response(null, { status: 503 })
        : Response.json({ data: [{ id: "chat" }] });
    },
  });
  await addRuntimeProvider("openai-compatible", "router", {
    baseUrl: server.url.href,
  });
  await addRuntimeProvider("openai-compatible", "down", {
    baseUrl: `${server.url.href}down`,
  });
  for (const name of ["personal", "work"])
    await addRuntimeProvider("file-memory", name, {
      directory: join(directory, name),
    });
  const store = await runtimeConfigStore();
  const config = await store.read();
  for (const name of ["personal", "work"])
    config.profiles.push({
      name,
      models: "router",
      model: "chat",
      memory: name,
      aliases: {},
      maintenance: {
        provider: name === "work" ? "down" : "router",
        model: "gone",
      },
    });
  await store.write(config);
  /** Restart the same conversation and report the effective memory grant. */
  async function grants(profile: string, explicit?: string) {
    const local = await startLocalRuntime({
      profile,
      grants: explicit,
      manifest: AgentManifestSchema.parse({
        manifestVersion: 1,
        name: "demo",
        version: "0.1.0",
        entrypoint: "node agent.js",
      }),
      agentId: "demo",
      conversationId: "same",
      internet: false,
      home: directory,
    });
    try {
      return local.session.grantedMemory;
    } finally {
      await local.dispose();
    }
  }
  expect(await grants("personal", "shared")).toEqual(["shared"]);
  expect(await grants("work")).toEqual(["owned"]);
  expect(await grants("personal")).toEqual(["shared"]);
  const updated = await store.read();
  const profile = updated.profiles.find((entry) => entry.name === "personal");
  if (!profile) throw new Error("Missing profile");
  profile.memory = "work";
  await store.write(updated);
  expect(await grants("personal")).toEqual(["owned"]);
  expect((await store.read()).profiles[0]?.maintenance?.model).toBe("gone");
});
