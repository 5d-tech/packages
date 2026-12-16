// Unit tests for the Pi entry: how the runtime becomes a Pi model, how the
// transport answers Pi's MCP client from the runtime tools client, which
// failed model streams become retryable, and, through a real Pi session, how
// the model is told which model serves it.

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AssistantMessage,
  isRetryableAssistantError,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { JsonRpcMessage, JsonRpcRequest } from "@earendil-works/pi-mcp";
import { type JsonObject, parseJsonText } from "@portal-protocol/core/v1";
import { isRecord } from "../src/json.ts";
import {
  approvalOf,
  connectPiRuntime,
  type PiRuntime,
  RuntimeToolsTransport,
  refreshPiModel,
  relabelCutOffStream,
  runtimeMcpExtensions,
} from "../src/pi/index.ts";
import type {
  RuntimeTool,
  RuntimeToolOutcome,
  RuntimeTools,
} from "../src/runtime-tools.ts";

const servers: Bun.Server<undefined>[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

/** A runtime that serves `info()` as `rt://info`, read anew for each request;
 * `undefined` answers 503. */
function runtimeServing(read: () => JsonObject | undefined): string {
  const server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const { id } = await request.json();
      if (request.headers.get("mcp-name") === "pic://info/v3")
        return Response.json({
          jsonrpc: "2.0",
          id,
          error: { code: -32002, message: "Resource not found" },
        });
      const document = read();
      if (document === undefined) return new Response("down", { status: 503 });
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          contents: [{ uri: "rt://info", text: JSON.stringify(document) }],
        },
      });
    },
  });
  servers.push(server);
  return `http://localhost:${server.port}`;
}

test("in a sandbox the model is the default alias with the runtime's limits", async () => {
  const rtUrl = runtimeServing(() => ({
    config: {
      models: {
        default: {
          type: "llm",
          id: "acme/model-1",
          capabilities: ["tool_use", "vision"],
          contextWindow: 200_000,
          maxTokens: 8_000,
        },
      },
    },
  }));
  const runtime = await connectPiRuntime({
    TOKENS_URL: "http://broker.test/v1/",
    AGRT_AUTH_TOKEN: "tok",
    RT_URL: rtUrl,
  });

  expect(runtime.model.id).toBe("default");
  expect(runtime.model.name).toBe("acme/model-1");
  expect(runtime.model.baseUrl).toBe("http://broker.test/v1");
  expect(runtime.model.contextWindow).toBe(200_000);
  expect(runtime.model.maxTokens).toBe(8_000);
  expect(runtime.model.input).toEqual(["text", "image"]);
  expect(runtime.runtimeAccess?.mcpUrl).toBe(`${rtUrl}/mcp`);
});

test("a refresh puts a switched model's facts on the same Pi model, and a failed read keeps them", async () => {
  let current: JsonObject | undefined = {
    config: {
      models: {
        default: {
          type: "llm",
          id: "acme/model-1",
          capabilities: ["tool_use"],
          contextWindow: 200_000,
          maxTokens: 8_000,
        },
      },
    },
  };
  const runtime = await connectPiRuntime({
    TOKENS_URL: "http://broker.test/v1/",
    AGRT_AUTH_TOKEN: "tok",
    RT_URL: runtimeServing(() => current),
  });
  const model = runtime.model;

  current = {
    config: {
      models: {
        default: {
          type: "llm",
          id: "acme/model-2",
          capabilities: ["tool_use", "vision"],
          contextWindow: 64_000,
          maxTokens: 4_000,
        },
      },
    },
  };
  await refreshPiModel(runtime, AbortSignal.timeout(5_000));

  expect(runtime.model).toBe(model);
  expect(model).toMatchObject({
    id: "default",
    name: "acme/model-2",
    input: ["text", "image"],
    contextWindow: 64_000,
    maxTokens: 4_000,
  });

  current = undefined;
  await expect(
    refreshPiModel(runtime, AbortSignal.timeout(5_000)),
  ).rejects.toThrow();
  expect(model.name).toBe("acme/model-2");
});

test("without a runtime the model is TOKENS_MODEL with fallback limits", async () => {
  const runtime = await connectPiRuntime({
    TOKENS_URL: "http://localhost:9999/v1",
    AGRT_AUTH_TOKEN: "local-dev",
    TOKENS_MODEL: "byo-model",
  });

  expect(runtime.model.id).toBe("byo-model");
  expect(runtime.model.contextWindow).toBe(128_000);
  expect(runtime.model.input).toEqual(["text"]);
  expect(runtime.runtimeAccess).toBeUndefined();
});

test("on a developer's machine the alias resolves to the manifest's model", async () => {
  const runtime = await connectPiRuntime(
    { OPENROUTER_API_KEY: "or-key" },
    { runtime: { model: { recommended: ["acme/model-2"] } } },
  );

  expect(runtime.model.id).toBe("acme/model-2");
  expect(runtime.model.baseUrl).toBe("https://openrouter.ai/api/v1");
});

test("no model access throws and says what to set", async () => {
  await expect(connectPiRuntime({})).rejects.toThrow("OPENROUTER_API_KEY");
});

/** The `default` alias of an `rt://info` document, served by `id`. */
function infoServing(id: string): JsonObject {
  return {
    config: {
      models: {
        default: { type: "llm", id, capabilities: ["tool_use"] },
      },
    },
  };
}

/** A broker that answers every request with the text "ok" and keeps the
 * system messages of each request, one string per message. */
function brokerKeepingSystem() {
  const requests: string[][] = [];
  const chunk = (delta: JsonObject, finish: string | null) =>
    `data: ${JSON.stringify({
      id: "chatcmpl-test",
      object: "chat.completion.chunk",
      created: 0,
      model: "test-model",
      choices: [{ index: 0, delta, finish_reason: finish }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    })}\n\n`;
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const body = parseJsonText(await request.text());
      const messages =
        isRecord(body) && Array.isArray(body.messages) ? body.messages : [];
      requests.push(
        messages
          .filter(isRecord)
          .filter((m) => m.role === "system" || m.role === "developer")
          .map((m) => JSON.stringify(m.content)),
      );
      const stream = [
        chunk({ role: "assistant", content: "ok" }, null),
        chunk({}, "stop"),
        "data: [DONE]\n\n",
      ].join("");
      return new Response(stream, {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  servers.push(server);
  return { url: `http://localhost:${server.port}/v1`, requests };
}

/** A Pi session on `runtime` with @5d-tech/agent-core's extensions, set up as
 * custom-harnesses.mdx tells an agent to. */
async function piSession(runtime: PiRuntime) {
  const cwd = mkdtempSync(join(tmpdir(), "axe-kit-cwd-"));
  const agentDir = mkdtempSync(join(tmpdir(), "axe-kit-pi-"));
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    appendSystemPrompt: ["You are a test agent."],
    noSkills: true,
    noExtensions: true,
    noContextFiles: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: runtimeMcpExtensions(runtime),
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    model: runtime.model,
    thinkingLevel: "off",
    modelRuntime: runtime.modelRuntime,
    resourceLoader,
    sessionManager: SessionManager.inMemory(cwd),
    settingsManager: SettingsManager.inMemory(),
  });
  await session.bindExtensions({});
  return {
    /** One turn, started as `@portal-protocol/core/pi` starts it with
     * `refreshPiModel` as its `beforeTurn` hook: a failed refresh is
     * dropped and the turn runs anyway. */
    async turn(text: string) {
      await refreshPiModel(runtime, AbortSignal.timeout(5_000)).catch(() => {});
      await session.prompt(text);
    },
  };
}

/** The model section that @5d-tech/agent-core adds for the model `id`. */
const told = (id: string) =>
  `<model>\nYou run on the model \`${id}\`. It can change between turns; this always names the current one.\n</model>`;

test("the model is told which model serves it from the first turn, in the same words until a switch", async () => {
  let info: JsonObject | undefined = infoServing("acme/model-1");
  const broker = brokerKeepingSystem();
  const runtime = await connectPiRuntime({
    TOKENS_URL: broker.url,
    AGRT_AUTH_TOKEN: "tok",
    RT_URL: runtimeServing(() => info),
  });
  const session = await piSession(runtime);

  // First turn: the system prompt names the model.
  await session.turn("Which model are you?");
  const [first] = broker.requests;
  expect(first).toHaveLength(1);
  expect(first?.[0]).toContain(
    JSON.stringify(told("acme/model-1")).slice(1, -1),
  );

  // Same model: the system messages are byte-identical, so the prompt cache
  // holds.
  await session.turn("And now?");
  expect(broker.requests[1]).toEqual(first);

  // A switch: Pi patches the section, and the system prompt the broker gets
  // names the new model only.
  info = infoServing("acme/model-2");
  await session.turn("And now?");
  const switched = broker.requests[2] ?? [];
  expect(switched).toHaveLength(1);
  expect(switched[0]).toContain(
    JSON.stringify(told("acme/model-2")).slice(1, -1),
  );
  expect(switched[0]).not.toContain("acme/model-1");

  // rt://info cannot be read: the model is still told the last model read,
  // in the same words, so nothing is patched.
  info = undefined;
  await session.turn("And now?");
  expect(broker.requests[3]).toEqual(switched);
});

test("the model is told the default alias's model only", async () => {
  let summary = "acme/summary-1";
  const info = (): JsonObject => ({
    config: {
      models: {
        default: { type: "llm", id: "acme/model-1", capabilities: [] },
        summary: { type: "llm", id: summary, capabilities: [] },
      },
    },
  });
  const broker = brokerKeepingSystem();
  const runtime = await connectPiRuntime({
    TOKENS_URL: broker.url,
    AGRT_AUTH_TOKEN: "tok",
    RT_URL: runtimeServing(info),
  });
  const session = await piSession(runtime);

  await session.turn("Which model are you?");
  const [first] = broker.requests;
  expect(first?.[0]).toContain(
    JSON.stringify(told("acme/model-1")).slice(1, -1),
  );

  // A switch of another alias changes nothing the model is told.
  summary = "acme/summary-2";
  await session.turn("And now?");
  expect(broker.requests[1]).toEqual(first);
  expect(broker.requests.flat().join("")).not.toContain("acme/summary");
});

test("the model is not told a model while rt://info names none", async () => {
  const broker = brokerKeepingSystem();
  const runtime = await connectPiRuntime({
    TOKENS_URL: broker.url,
    AGRT_AUTH_TOKEN: "tok",
    RT_URL: runtimeServing(() => ({ config: { models: {} } })),
  });
  const session = await piSession(runtime);

  await session.turn("Which model are you?");
  await session.turn("And now?");

  expect(runtime.modelId).toBeUndefined();
  expect(broker.requests).toHaveLength(2);
  expect(broker.requests.flat().join("")).not.toContain("<model>");
});

test("without a runtime there are no extensions and no model section", async () => {
  const broker = brokerKeepingSystem();
  const runtime = await connectPiRuntime({
    TOKENS_URL: broker.url,
    AGRT_AUTH_TOKEN: "local-dev",
    TOKENS_MODEL: "byo-model",
  });
  expect(runtimeMcpExtensions(runtime)).toEqual([]);

  await (await piSession(runtime)).turn("Which model are you?");

  expect(broker.requests).toHaveLength(1);
  expect(broker.requests.flat().join("")).not.toContain("<model>");
});

/** Runtime tools that answer from fixed values. */
function fakeTools(outcome: RuntimeToolOutcome | Error): RuntimeTools {
  const tool: RuntimeTool = {
    name: "web_search",
    description: "Search the web.",
    inputSchema: { type: "object" },
    origin: "host",
    connector: undefined,
    gated: false,
  };
  return {
    listTools: async () => [tool],
    async callTool() {
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
    async redeem() {
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
    park() {},
    isParked: () => false,
  };
}

/** Sends one request through a transport and returns its answer. */
async function ask(
  tools: RuntimeTools,
  request: Omit<JsonRpcRequest, "jsonrpc" | "id">,
): Promise<JsonRpcMessage> {
  const transport = new RuntimeToolsTransport(tools);
  const answer = new Promise<JsonRpcMessage>((resolve) => {
    transport.onMessage(resolve);
  });
  await transport.send({ jsonrpc: "2.0", id: 7, ...request });
  return answer;
}

const DONE: RuntimeToolOutcome = {
  text: "results",
  isError: false,
  awaitingApproval: false,
};

test("a tool list refresh tells Pi the list changed and waits for Pi to read it", async () => {
  const transport = new RuntimeToolsTransport(fakeTools(DONE));
  const seen: JsonRpcMessage[] = [];
  transport.onMessage((message) => {
    seen.push(message);
    if ("method" in message && !("id" in message)) {
      void transport.send({ jsonrpc: "2.0", id: 9, method: "tools/list" });
    }
  });
  await transport.refreshTools(60_000);
  expect(seen[0]).toEqual({
    jsonrpc: "2.0",
    method: "notifications/tools/list_changed",
  });
  expect(seen[1]).toMatchObject({
    id: 9,
    result: { tools: [{ name: "web_search" }] },
  });
});

test("a tool list refresh no one answers ends after its timeout, and a closed transport sends none", async () => {
  const transport = new RuntimeToolsTransport(fakeTools(DONE));
  const seen: JsonRpcMessage[] = [];
  transport.onMessage((message) => seen.push(message));
  await transport.refreshTools(10);
  expect(seen).toHaveLength(1);
  await transport.close();
  await transport.refreshTools(60_000);
  expect(seen).toHaveLength(1);
});

test("the transport answers Pi's handshake itself", async () => {
  const answer = await ask(fakeTools(DONE), {
    method: "initialize",
    params: {},
  });
  expect(answer).toMatchObject({
    id: 7,
    result: { protocolVersion: "2025-11-25", capabilities: { tools: {} } },
  });
});

test("the transport lists and calls tools through the runtime tools client", async () => {
  const tools = fakeTools(DONE);
  expect(await ask(tools, { method: "tools/list" })).toMatchObject({
    result: {
      tools: [{ name: "web_search", inputSchema: { type: "object" } }],
    },
  });
  expect(
    await ask(tools, {
      method: "tools/call",
      params: { name: "web_search", arguments: { query: "tea" } },
    }),
  ).toMatchObject({
    result: { isError: false, content: [{ type: "text", text: "results" }] },
  });
});

test("a call waiting for approval records the call and its state, and nothing ran", async () => {
  const answer = await ask(
    fakeTools({
      text: "",
      isError: false,
      awaitingApproval: true,
      requestState: "approval-1",
    }),
    {
      method: "tools/call",
      params: { name: "web_search", arguments: { q: "x" } },
    },
  );
  const result = parseJsonText(
    JSON.stringify("result" in answer ? answer.result : null),
  );
  expect(result).not.toHaveProperty("isError");
  expect(JSON.stringify(result)).toContain("nothing has run yet");
  expect(approvalOf(result)).toEqual({
    status: "pending",
    tool: "web_search",
    arguments: { q: "x" },
    requestState: "approval-1",
  });
});

test("a call waiting for approval with no request state is an error", async () => {
  const answer = await ask(
    fakeTools({ text: "", isError: false, awaitingApproval: true }),
    { method: "tools/call", params: { name: "web_search", arguments: {} } },
  );
  expect(answer).toMatchObject({ result: { isError: true } });
  expect(JSON.stringify(answer)).toContain("cannot be resumed");
});

test("a fault and an unsupported method are JSON-RPC errors", async () => {
  expect(
    await ask(fakeTools(new Error("the runtime refused my credentials")), {
      method: "tools/call",
      params: { name: "web_search" },
    }),
  ).toMatchObject({
    error: { code: -32603, message: "the runtime refused my credentials" },
  });
  expect(
    await ask(fakeTools(DONE), { method: "resources/list" }),
  ).toMatchObject({ error: { code: -32601 } });
});

test("a cut-off model stream becomes an error Pi retries; a cancel does not", () => {
  const failed: AssistantMessage = {
    role: "assistant",
    content: [],
    api: "openai-completions",
    provider: "agency",
    model: "default",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "error",
    errorMessage: "The operation was aborted",
    timestamp: 0,
  };
  expect(isRetryableAssistantError(failed)).toBe(false);

  const relabeled = relabelCutOffStream(failed);
  expect(relabeled?.stopReason).toBe("error");
  expect(relabeled && isRetryableAssistantError(relabeled)).toBe(true);

  expect(
    relabelCutOffStream({ ...failed, stopReason: "aborted" }),
  ).toBeUndefined();
  expect(
    relabelCutOffStream({ ...failed, errorMessage: "400 bad request" }),
  ).toBeUndefined();
});
