// Tests for platform runtime-session minting (src/cli/runtimeSession.ts):
// wire request assembly for both target arms (with a speech alias's
// languages), response mapping into the CLI's plain-grant shape, and the
// actionable error mapping for old backends and stale-scope logins. The RPC client is always injected — no network.

import { expect, test } from "bun:test";
import { parseManifest } from "@axe-protocol/core";
import {
  Code,
  type CreateLocalChatSessionResponse,
  createAppServiceClient,
  PermissionChoiceMode,
  PlatformError,
  RuntimeMemoryPermission,
} from "../src/cli/platformApi";
import { NotLoggedInError } from "../src/cli/rpcClient";
import { localModelSlots } from "../src/cli/run";
import {
  memoryGrantsFromWire,
  mintLocalRuntimeSession,
  releaseRuntimeSession,
  startRuntimeKeepalive,
} from "../src/cli/runtimeSession";
import { stubFetch } from "./support/fetch";

/** A wire response with sensible defaults, overridable per test. */
function wireResponse(
  overrides: Partial<CreateLocalChatSessionResponse> = {},
): CreateLocalChatSessionResponse {
  return {
    chatSessionId: "cs-1",
    runtimeToken: "rt-token",
    tokensUrl: "https://app.example/api/tokens/v1",
    runtimeUrl: "https://app.example/api/v1/rt",
    grantedPermissions: undefined,
    connectors: [],
    model: undefined,
    resolvedModels: [],
    localFilesOnly: false,
    expiresAt: {
      seconds: 1_700_000_000n,
      nanos: 0,
    },
    ...overrides,
  } as CreateLocalChatSessionResponse;
}

test("assembles an agent-target request and maps the response", async () => {
  const requests: unknown[] = [];
  const session = await mintLocalRuntimeSession(
    "https://app.example",
    {
      target: { kind: "agent", agentId: "agent-uuid", bundleId: "bundle-uuid" },
      memory: ["owned"],
      web: [],
      userSummary: [],
      pay: [],
      mcpKeys: ["docs"],
      model: "explicit-model",
      modelOverrides: { fast: "explicit-fast" },
    },
    {
      createLocalChatSession: async (request) => {
        requests.push(request);
        return wireResponse({
          grantedPermissions: {
            memory: [RuntimeMemoryPermission.OWNED],
            web: [],
            userSummary: [],
            pay: [],
          },
          connectors: [
            {
              id: "conn-1",
              name: "Docs",
            },
          ],
          model: "resolved-model",
          resolvedModels: [
            {
              alias: "default",
              type: "llm",
              model: "resolved-model",
            },
            {
              alias: "triage",
              type: "systemone",
              model: "typesafe/jev-latest",
              // A reason next to a resolved model is dropped.
              unavailableReason: "stray",
            },
            {
              alias: "react",
              type: "systemone",
              unavailableReason: "not in the catalog",
            },
            // An empty model id is read as no model, so its reason is kept.
            {
              alias: "empty",
              type: "systemone",
              model: "",
              unavailableReason: "empty id",
            },
          ],
        });
      },
    },
  );

  expect(requests).toEqual([
    {
      target: { case: "agentId", value: "agent-uuid" },
      bundleId: "bundle-uuid",
      selectedPermissions: {
        memory: [RuntimeMemoryPermission.OWNED],
        web: [],
        userSummary: [],
        pay: [],
      },
      // aex never asks the host to remember a selection.
      permissionChoiceMode: PermissionChoiceMode.ALLOW_ONCE,
      selectedMcpKeys: ["docs"],
      selectedConnectorIds: [],
      model: "explicit-model",
      modelOverrides: { fast: "explicit-fast" },
    },
  ]);
  expect(session).toEqual({
    chatSessionId: "cs-1",
    runtimeToken: "rt-token",
    expiresAt: new Date(1_700_000_000_000),
    tokensUrl: "https://app.example/api/tokens/v1",
    runtimeUrl: "https://app.example/api/v1/rt",
    grantedMemory: ["owned"],
    grantedWeb: [],
    grantedUserSummary: [],
    grantedPay: [],
    connectors: [{ id: "conn-1", name: "Docs" }],
    model: "resolved-model",
    resolvedModels: [
      { alias: "default", type: "llm", model: "resolved-model" },
      { alias: "triage", type: "systemone", model: "typesafe/jev-latest" },
      {
        alias: "react",
        type: "systemone",
        unavailableReason: "not in the catalog",
      },
      { alias: "empty", type: "systemone", unavailableReason: "empty id" },
    ],
    localFilesOnly: false,
  });
});

test("assembles an agent-less descriptor request with allow-once default", async () => {
  const requests: { permissionChoiceMode?: PermissionChoiceMode }[] = [];
  await mintLocalRuntimeSession(
    "https://app.example",
    {
      target: {
        kind: "local",
        name: "scratch",
        recommendedModel: "hint-model",
        modelCapabilities: ["tool_use"],
        modelSlots: [
          {
            alias: "default",
            type: "llm",
            recommendedModels: ["hint-model"],
            capabilities: ["tool_use"],
            optional: false,
          },
          {
            alias: "triage",
            type: "systemone",
            recommendedModels: ["typesafe/jev-latest"],
            capabilities: [],
            optional: true,
            description: "Sorts incoming requests.",
          },
        ],
        mcp: { docs: { url: "https://mcp.docs.example/mcp" } },
      },
      memory: ["shared"],
      web: [],
      userSummary: [],
      pay: [],
      mcpKeys: [],
    },
    {
      createLocalChatSession: async (request) => {
        requests.push(request as (typeof requests)[number]);
        return wireResponse();
      },
    },
  );
  expect(requests[0]).toMatchObject({
    target: {
      case: "local",
      value: {
        name: "scratch",
        recommendedModel: "hint-model",
        modelCapabilities: ["tool_use"],
        // Every alias crosses the wire, not only the `default` one.
        modelSlots: [
          { alias: "default", type: "llm" },
          {
            alias: "triage",
            type: "systemone",
            optional: true,
            description: "Sorts incoming requests.",
          },
        ],
      },
    },
    permissionChoiceMode: PermissionChoiceMode.ALLOW_ONCE,
  });
});

test("maps Unimplemented and PermissionDenied to actionable errors", async () => {
  const failingClient = (code: Code) => ({
    createLocalChatSession: async () => {
      throw new PlatformError("nope", code);
    },
  });

  await expect(
    mintLocalRuntimeSession(
      "https://app.example",
      {
        target: { kind: "agent", agentId: "a", bundleId: "b" },
        memory: [],
        web: [],
        userSummary: [],
        pay: [],
        mcpKeys: [],
      },
      failingClient(Code.Unimplemented),
    ),
  ).rejects.toThrow(/does not support local runtime sessions/);

  await expect(
    mintLocalRuntimeSession(
      "https://app.example",
      {
        target: { kind: "agent", agentId: "a", bundleId: "b" },
        memory: [],
        web: [],
        userSummary: [],
        pay: [],
        mcpKeys: [],
      },
      failingClient(Code.PermissionDenied),
    ),
  ).rejects.toThrow(/run `aex login` again/);

  // Other codes surface the backend's raw message without bracket noise.
  await expect(
    mintLocalRuntimeSession(
      "https://app.example",
      {
        target: { kind: "agent", agentId: "a", bundleId: "b" },
        memory: [],
        web: [],
        userSummary: [],
        pay: [],
        mcpKeys: [],
      },
      failingClient(Code.InvalidArgument),
    ),
  ).rejects.toThrow(/^nope$/);
});

test("a connector-rejected launch adds the reconnect URL", async () => {
  const metadata = new Headers();
  metadata.set("silver-connector-reconnect", "1");
  const client = {
    createLocalChatSession: async () => {
      throw new PlatformError(
        'an MCP connector this agent needs is not usable: "linear" ' +
          "(https://mcp.linear.app/mcp) — the saved authorization stopped " +
          "working — reconnect it",
        Code.FailedPrecondition,
        metadata,
      );
    },
  };

  const failure = await mintLocalRuntimeSession(
    "https://app.agency",
    {
      target: { kind: "agent", agentId: "a", bundleId: "b" },
      memory: [],
      web: [],
      userSummary: [],
      pay: [],
      mcpKeys: [],
    },
    client,
  ).then(
    () => null,
    (error: unknown) => error as Error,
  );

  // The backend's own naming survives, and the CLI adds where to fix it.
  expect(failure?.message).toContain('"linear"');
  expect(failure?.message).toContain("optional connector, answer no");
  expect(failure?.message).toContain(
    "Reconnect at https://app.agency/connectors, then run again.",
  );
});

test("the reconnect URL keeps a platform path prefix", async () => {
  const metadata = new Headers();
  metadata.set("silver-connector-reconnect", "1");

  const failure = await mintLocalRuntimeSession(
    "https://host.example/proxy/app",
    {
      target: { kind: "agent", agentId: "a", bundleId: "b" },
      memory: [],
      web: [],
      userSummary: [],
      pay: [],
      mcpKeys: [],
    },
    {
      createLocalChatSession: async () => {
        throw new PlatformError("nope", Code.FailedPrecondition, metadata);
      },
    },
  ).then(
    () => null,
    (error: unknown) => error as Error,
  );

  // Relative join: an absolute "/connectors" would drop /proxy/app and send
  // the user to a page that does not exist on a proxied platform.
  expect(failure?.message).toContain(
    "Reconnect at https://host.example/proxy/app/connectors,",
  );
});

test("a model-rejected launch keeps its message without a reconnect URL", async () => {
  const failure = await mintLocalRuntimeSession(
    "https://app.agency",
    {
      target: { kind: "agent", agentId: "a", bundleId: "b" },
      memory: [],
      web: [],
      userSummary: [],
      pay: [],
      mcpKeys: [],
    },
    {
      createLocalChatSession: async () => {
        throw new PlatformError("no model matches", Code.FailedPrecondition);
      },
    },
  ).then(
    () => null,
    (error: unknown) => error as Error,
  );

  expect(failure?.message).toBe("no model matches");
});

test("rejects an incomplete platform response", async () => {
  await expect(
    mintLocalRuntimeSession(
      "https://app.example",
      {
        target: { kind: "agent", agentId: "a", bundleId: "b" },
        memory: [],
        web: [],
        userSummary: [],
        pay: [],
        mcpKeys: [],
      },
      {
        createLocalChatSession: async () => wireResponse({ runtimeToken: "" }),
      },
    ),
  ).rejects.toThrow(/incomplete runtime session/);
});

test("memoryGrantsFromWire drops unknown wire values", () => {
  expect(
    memoryGrantsFromWire({
      memory: [
        RuntimeMemoryPermission.SHARED,
        RuntimeMemoryPermission.UNSPECIFIED,
        RuntimeMemoryPermission.OWNED,
      ],
      web: [],
      userSummary: [],
      pay: [],
    }),
  ).toEqual(["shared", "owned"]);
  expect(memoryGrantsFromWire(undefined)).toEqual([]);
});

test("startRuntimeKeepalive touches on each tick and stops permanently on NotFound", async () => {
  const warnings: string[] = [];
  const touched: string[] = [];
  let fail: Code | null = null;
  let tick: (() => void) | undefined;
  let cancelled = 0;

  const stop = startRuntimeKeepalive(
    {
      touchChatSession: async (request) => {
        if (fail !== null) {
          throw new PlatformError("gone", fail);
        }
        touched.push(request.chatSessionId ?? "");
        return {} as never;
      },
    },
    "cs-keepalive",
    {
      onWarning: (message) => warnings.push(message),
      scheduler: (callback) => {
        tick = callback;
        return () => {
          cancelled += 1;
        };
      },
    },
  );

  // Two healthy ticks touch the session.
  tick?.();
  await Bun.sleep(0);
  tick?.();
  await Bun.sleep(0);
  expect(touched).toEqual(["cs-keepalive", "cs-keepalive"]);

  // A transient failure warns and keeps the loop running.
  fail = Code.Unavailable;
  tick?.();
  await Bun.sleep(0);
  expect(warnings.join("\n")).toContain("will retry");
  expect(cancelled).toBe(0);

  // NotFound means the session is gone for good: warn once and stop.
  fail = Code.NotFound;
  tick?.();
  await Bun.sleep(0);
  expect(warnings.join("\n")).toContain("no longer live");
  expect(cancelled).toBe(1);

  // Stopping again is a no-op.
  stop();
  expect(cancelled).toBe(1);
});

// Regression: a refused refresh throws a plain NotLoggedInError (not a
// PlatformError), which the keepalive used to treat as transient forever.
test("a dead login stops the keepalive", async () => {
  const warnings: string[] = [];
  let tick: (() => void) | undefined;
  let cancelled = 0;
  startRuntimeKeepalive(
    {
      touchChatSession: async () => {
        throw new NotLoggedInError();
      },
    },
    "cs-dead",
    {
      onWarning: (message) => warnings.push(message),
      scheduler: (callback) => {
        tick = callback;
        return () => {
          cancelled += 1;
        };
      },
    },
  );
  tick?.();
  await Bun.sleep(0);
  expect(warnings.join("\n")).toContain("no longer live");
  expect(cancelled).toBe(1);
});

test("releaseRuntimeSession reduces failures to a warning", async () => {
  const warnings: string[] = [];
  const released: string[] = [];

  await releaseRuntimeSession(
    {
      releaseChatSession: async (request) => {
        released.push(request.chatSessionId ?? "");
        return {} as never;
      },
    },
    "cs-release",
    (message) => warnings.push(message),
  );
  expect(released).toEqual(["cs-release"]);
  expect(warnings).toEqual([]);

  await releaseRuntimeSession(
    {
      releaseChatSession: async () => {
        throw new Error("backend down");
      },
    },
    "cs-release",
    (message) => warnings.push(message),
  );
  expect(warnings.join("\n")).toContain("expires on its own");
});

test("a hung keepalive touch times out and the next tick retries", async () => {
  const warnings: string[] = [];
  const outcomes: string[] = [];
  let hang = true;
  let tick: (() => void) | undefined;

  startRuntimeKeepalive(
    {
      touchChatSession: (async (
        _request: unknown,
        options?: { signal?: AbortSignal },
      ) => {
        if (!hang) {
          outcomes.push("touched");
          return {} as never;
        }
        // Simulate a stalled platform request: resolve only when the caller's
        // deadline signal aborts, the way a real transport rejects.
        return new Promise((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () =>
            reject(options.signal?.reason ?? new Error("aborted")),
          );
        });
      }) as never,
    },
    "cs-hung",
    {
      touchTimeoutMs: 5,
      onWarning: (message) => warnings.push(message),
      scheduler: (callback) => {
        tick = callback;
        return () => {};
      },
    },
  );

  // The hung touch must resolve into a retryable warning, not a stuck latch.
  tick?.();
  await Bun.sleep(20);
  expect(warnings.join("\n")).toContain("will retry");

  // …and the very next tick is not suppressed.
  hang = false;
  tick?.();
  await Bun.sleep(0);
  expect(outcomes).toEqual(["touched"]);
});

test("a local-files-only mint sends the field on the wire and reads its echo; an old backend reads as false", async () => {
  // `aex run --from-export` fails closed on this echo, so the decode of a
  // response WITHOUT the field (an older backend) must read false.
  for (const echo of [true, undefined]) {
    const bodies: unknown[] = [];
    const client = createAppServiceClient(
      "https://app.example",
      async () => "token",
      stubFetch(async (_input, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        const base = {
          chatSessionId: "cs-1",
          runtimeToken: "rt-token",
          tokensUrl: "https://app.example/api/tokens/v1",
          runtimeUrl: "https://app.example/api/v1/rt",
        };
        return Response.json(
          echo === undefined ? base : { ...base, localFilesOnly: echo },
        );
      }),
    );
    const session = await mintLocalRuntimeSession(
      "https://app.example",
      {
        target: {
          kind: "local",
          name: "a",
          modelCapabilities: [],
          modelSlots: [],
          mcp: {},
        },
        memory: [],
        web: [],
        userSummary: [],
        pay: [],
        mcpKeys: [],
        localFilesOnly: true,
      },
      client,
    );
    expect(bodies[0]).toMatchObject({ localFilesOnly: true });
    expect(session.localFilesOnly).toBe(echo === true);
  }
});

test("an unavailable alias's reason is decoded from the wire; an old backend sends none", async () => {
  const reason =
    'Recommended model "typesafe/missing" is not a systemone model in the platform catalog.';
  for (const sent of [reason, undefined]) {
    const client = createAppServiceClient(
      "https://app.example",
      async () => "token",
      stubFetch(async () =>
        Response.json({
          chatSessionId: "cs-1",
          runtimeToken: "rt-token",
          tokensUrl: "https://app.example/api/tokens/v1",
          runtimeUrl: "https://app.example/api/v1/rt",
          resolvedModels: [
            sent === undefined
              ? { alias: "react", type: "systemone" }
              : { alias: "react", type: "systemone", unavailableReason: sent },
          ],
        }),
      ),
    );
    const session = await mintLocalRuntimeSession(
      "https://app.example",
      {
        target: {
          kind: "local",
          name: "a",
          modelCapabilities: [],
          modelSlots: [],
          mcp: {},
        },
        memory: [],
        web: [],
        userSummary: [],
        pay: [],
        mcpKeys: [],
      },
      client,
    );
    expect(session.resolvedModels).toEqual([
      { alias: "react", type: "systemone", unavailableReason: sent },
    ]);
    expect(session.resolvedModels[0]?.unavailableReason).toBe(sent);
  }
});

test("a speech alias's languages go from the manifest to the local descriptor on the wire", async () => {
  const manifest = parseManifest(
    JSON.stringify({
      name: "speaker",
      version: "0.1.0",
      manifestVersion: 1,
      entrypoint: "bun agent.js",
      runtime: {
        model: {
          default: { type: "llm" },
          voice: {
            type: "speech",
            capabilities: ["timestamps"],
            languages: ["pt-BR", "en"],
          },
          plain: { type: "speech", optional: true },
        },
      },
    }),
  );
  const slots = localModelSlots(manifest);
  expect(slots.find((slot) => slot.alias === "voice")?.languages).toEqual([
    "pt-BR",
    "en",
  ]);
  // No languages: the key is absent, as for an alias of another type.
  for (const alias of ["default", "plain"]) {
    expect(slots.find((slot) => slot.alias === alias)).not.toHaveProperty(
      "languages",
    );
  }

  const bodies: unknown[] = [];
  const client = createAppServiceClient(
    "https://app.example",
    async () => "token",
    stubFetch(async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({
        chatSessionId: "cs-1",
        runtimeToken: "rt-token",
        tokensUrl: "https://app.example/api/tokens/v1",
        runtimeUrl: "https://app.example/api/v1/rt",
      });
    }),
  );
  await mintLocalRuntimeSession(
    "https://app.example",
    {
      target: {
        kind: "local",
        name: "speaker",
        modelCapabilities: [],
        modelSlots: slots,
        mcp: {},
      },
      memory: [],
      web: [],
      userSummary: [],
      pay: [],
      mcpKeys: [],
    },
    client,
  );
  expect(bodies[0]).toMatchObject({
    local: {
      modelSlots: expect.arrayContaining([
        expect.objectContaining({
          alias: "voice",
          type: "speech",
          capabilities: ["timestamps"],
          languages: ["pt-BR", "en"],
        }),
      ]),
    },
  });
  expect(bodies[0]).not.toHaveProperty("local.modelSlots.0.languages");
});
