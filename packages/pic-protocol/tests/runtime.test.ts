// Real RT requests exercise authorization, durable redemption and model alias isolation.
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import vectors from "../../../vendor/protocols/axe/specs/pic-info-vectors.json";
import type { JsonRecord, ModelProvider, RuntimeTool } from "../src/contracts";
import { fileMemory } from "../src/files";
import { createRuntime } from "../src/runtime";
import { serveRuntime } from "../src/server";
import { ephemeralRuntimeStore, fileRuntimeStore } from "../src/state";

const ObjectValue = z.record(z.string(), z.json());
/** Makes stateless MCP requests with exactly the envelope a production SDK sends. */
function rpc(token: string, method: string, params: JsonRecord = {}) {
  const name =
    method === "tools/call"
      ? params.name
      : method === "resources/read"
        ? params.uri
        : undefined;
  const headers = new Headers({
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    "MCP-Protocol-Version": "2026-07-28",
    "Mcp-Method": method,
  });
  if (String(name) === name) headers.set("Mcp-Name", name);
  return new Request("http://localhost/rt/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
}
/** Parses response JSON through a runtime validator. */
async function result(response: Response) {
  return ObjectValue.parse((await response.json()).result);
}
const identity = { ownerId: "owner", agentId: "agent", conversationId: "chat" };

test("launch rejects model routes the runtime cannot serve", async () => {
  const runtime = createRuntime({
    runtimeVersion: "2026-12-11",
    store: ephemeralRuntimeStore(),
  });
  await expect(
    runtime.control.launch({
      ...identity,
      grants: [],
      aliases: {
        picture: {
          provider: "images",
          type: "image",
          model: { id: "image", type: "image", capabilities: [] },
        },
      },
    }),
  ).rejects.toThrow("durable generation storage");
});

test("authentication covers discovery and model routes; legacy MCP is rejected", async () => {
  const runtime = createRuntime({
    runtimeVersion: "2026-12-11",
    store: ephemeralRuntimeStore(),
  });
  expect((await runtime.fetch(rpc("invalid", "server/discover"))).status).toBe(
    401,
  );
  const run = await runtime.control.launch({ ...identity, grants: [] });
  expect(
    (await result(await runtime.fetch(rpc(run.token, "tools/list")))).tools,
  ).toEqual([]);
  const response = await runtime.fetch(
    new Request("http://localhost/rt/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${run.token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
  );
  expect((await response.json()).error.code).toBe(-32602);
  await runtime.control.revoke("owner", run.runId);
  expect(
    (
      await runtime.fetch(
        new Request("http://localhost/tokens/models", {
          headers: { authorization: `Bearer ${run.token}` },
        }),
      )
    ).status,
  ).toBe(401);
});
test("approval survives restart, binds owner and redeems stored arguments only once", async () => {
  const path = await mkdtemp(join(tmpdir(), "runtime-state-"));
  const calls: JsonRecord[] = [];
  const tool: RuntimeTool = {
    name: "send",
    grant: "send",
    description: "Send",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
      additionalProperties: false,
    },
    async execute(_context, _identity, input) {
      calls.push(input);
      return { content: [{ type: "text", text: "sent" }] };
    },
  };
  try {
    const options = {
      runtimeVersion: "2026-12-11",
      store: fileRuntimeStore(path),
      tools: [tool],
    };
    const runtime = createRuntime(options);
    const run = await runtime.control.launch({
      ...identity,
      grants: [],
      requestable: ["send"],
    });
    const pending = await result(
      await runtime.fetch(
        rpc(run.token, "tools/call", {
          name: "send",
          arguments: { text: "approved" },
        }),
      ),
    );
    const state = z.string().parse(pending.requestState);
    expect(calls).toHaveLength(0);
    const restarted = createRuntime(options);
    await expect(
      restarted.control.resolve("other-owner", state, true),
    ).rejects.toThrow("unavailable");
    await restarted.control.resolve("owner", state, true);
    await Promise.all(
      [1, 2].map(() =>
        restarted.fetch(
          rpc(run.token, "tools/call", {
            name: "send",
            arguments: { text: "swapped" },
            requestState: state,
          }),
        ),
      ),
    );
    expect(calls).toEqual([{ text: "approved" }]);
    await restarted.control.revokeGrant("owner", run.runId, "send");
    expect(
      (await result(await restarted.fetch(rpc(run.token, "tools/list")))).tools,
    ).toEqual([]);
  } finally {
    await rm(path, { recursive: true, force: true });
  }
});
test("broker rewrites to pinned ids, blocks foreign aliases, and streams through Node HTTP", async () => {
  const inputs: JsonRecord[] = [];
  const provider: ModelProvider = {
    async catalog() {
      return [];
    },
    async request(_context, _route, body) {
      inputs.push(body);
      return new Response("data: hello\n\ndata: [DONE]\n\n", {
        headers: { "content-type": "text/event-stream" },
      });
    },
  };
  const runtime = createRuntime({
    runtimeVersion: "2026-12-11",
    store: ephemeralRuntimeStore(),
    models: new Map([["fake", provider]]),
  });
  const model = { id: "private-model", type: "llm" as const, capabilities: [] };
  const run = await runtime.control.launch({
    ...identity,
    grants: [],
    aliases: {
      fast: { provider: "fake", model, type: "llm" },
      slow: { provider: "fake", model, type: "llm" },
    },
  });
  const server = await serveRuntime(runtime, { host: "127.0.0.1", port: 0 });
  try {
    const response = await fetch(
      `http://127.0.0.1:${server.port}/tokens/chat/completions`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${run.token}` },
        body: JSON.stringify({
          model: "fast",
          messages: [{ role: "user", content: "hello" }],
        }),
      },
    );
    expect(await response.text()).toContain("[DONE]");
    expect(inputs[0]?.model).toBe("private-model");
    const rejected = await runtime.fetch(
      new Request("http://localhost/tokens/chat/completions", {
        method: "POST",
        headers: { authorization: `Bearer ${run.token}` },
        body: JSON.stringify({
          model: "foreign",
          messages: [{ role: "user", content: "hello" }],
        }),
      }),
    );
    expect(rejected.status).toBe(400);
    expect(inputs).toHaveLength(1);
  } finally {
    await server.close();
  }
});
test("memory tools persist captures and report granted tier", async () => {
  const directory = await mkdtemp(join(tmpdir(), "runtime-memory-"));
  try {
    const runtime = createRuntime({
      runtimeVersion: "2026-12-11",
      store: ephemeralRuntimeStore(),
      memory: fileMemory({ directory }),
    });
    const run = await runtime.control.launch({
      ...identity,
      grants: ["memory:owned"],
    });
    const capture = await result(
      await runtime.fetch(
        rpc(run.token, "tools/call", {
          name: "memory_capture",
          arguments: { memory: "violet house" },
        }),
      ),
    );
    expect(capture.isError).toBeUndefined();
    const found = await result(
      await runtime.fetch(
        rpc(run.token, "tools/call", {
          name: "memory_search",
          arguments: { query: "violet" },
        }),
      ),
    );
    expect(JSON.stringify(found)).toContain("violet house");
    const other = await runtime.control.launch({
      ...identity,
      agentId: "other",
      grants: ["memory:owned"],
    });
    const hidden = await result(
      await runtime.fetch(
        rpc(other.token, "tools/call", {
          name: "memory_search",
          arguments: { query: "violet" },
        }),
      ),
    );
    expect(JSON.stringify(hidden)).not.toContain("violet house");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("every-call approvals stay gated after a grant and headless runs fail fast", async () => {
  let count = 0;
  const tool: RuntimeTool = {
    name: "effect",
    grant: "effect",
    approval: "always",
    description: "An effect requiring a decision each time",
    inputSchema: { type: "object", additionalProperties: false },
    async execute() {
      count++;
      return { content: [{ type: "text", text: "done" }] };
    },
  };
  const runtime = createRuntime({
    runtimeVersion: "2026-12-11",
    store: ephemeralRuntimeStore(),
    tools: [tool],
  });
  const run = await runtime.control.launch({
    ...identity,
    grants: ["effect"],
    interactive: true,
  });
  const first = await result(
    await runtime.fetch(
      rpc(run.token, "tools/call", { name: "effect", arguments: {} }),
    ),
  );
  const id = z.string().parse(first.requestState);
  await runtime.control.resolve("owner", id, true);
  await runtime.fetch(
    rpc(run.token, "tools/call", {
      name: "effect",
      arguments: {},
      requestState: id,
    }),
  );
  expect(count).toBe(1);
  expect(
    (
      await result(
        await runtime.fetch(
          rpc(run.token, "tools/call", { name: "effect", arguments: {} }),
        ),
      )
    ).resultType,
  ).toBe("input_required");
  const headless = await runtime.control.launch({
    ...identity,
    grants: ["effect"],
    interactive: false,
    requestable: ["effect"],
  });
  expect(
    (
      await result(
        await runtime.fetch(
          rpc(headless.token, "tools/call", { name: "effect", arguments: {} }),
        ),
      )
    ).isError,
  ).toBe(true);
  expect(count).toBe(1);
});

test("model schema is enforced before upstream calls", async () => {
  let count = 0;
  const provider: ModelProvider = {
    async catalog() {
      return [];
    },
    async request() {
      count++;
      return Response.json({ choices: [] });
    },
  };
  const runtime = createRuntime({
    runtimeVersion: "2026-12-11",
    store: ephemeralRuntimeStore(),
    models: new Map([["fake", provider]]),
  });
  const run = await runtime.control.launch({
    ...identity,
    grants: [],
    aliases: {
      default: {
        provider: "fake",
        type: "llm",
        model: { id: "pinned", type: "llm", capabilities: [] },
      },
    },
  });
  const response = await runtime.fetch(
    new Request("http://localhost/tokens/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${run.token}` },
      body: JSON.stringify({
        model: "default",
        messages: [{ role: "user", content: "hello" }],
        temperature: "invalid",
      }),
    }),
  );
  expect(response.status).toBe(400);
  expect(count).toBe(0);
});

test("model switches enforce required capabilities and invalidate model-id addressing", async () => {
  const inputs: JsonRecord[] = [];
  const provider: ModelProvider = {
    async catalog() {
      return [];
    },
    async request(_context, _route, input) {
      inputs.push(input);
      return Response.json({ choices: [] });
    },
  };
  const runtime = createRuntime({
    runtimeVersion: "2026-12-11",
    store: ephemeralRuntimeStore(),
    models: new Map([["provider", provider]]),
  });
  /** Fetch the current bindings after each attempted switch. */
  async function listModels(token: string) {
    const response = await runtime.fetch(
      new Request("http://localhost/tokens/models", {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(response.status).toBe(200);
    return response.json();
  }
  const { id, capabilities } = vectors.v3.models.default;
  const example = await runtime.control.launch({
    ...identity,
    grants: [],
    aliases: {
      default: {
        provider: "provider",
        type: "llm",
        model: { id, type: "llm", capabilities },
      },
    },
  });
  expect(await listModels(example.token)).toEqual(vectors.modelList);
  const model = { id: "old", type: "llm" as const, capabilities: ["vision"] };
  const run = await runtime.control.launch({
    ...identity,
    grants: [],
    aliases: {
      fast: {
        provider: "provider",
        model,
        type: "llm",
        requiredCapabilities: ["vision"],
      },
      slow: { provider: "provider", model, type: "llm" },
      missing: { provider: "provider", type: "llm" },
    },
  });
  /** Sends a real broker request and keeps vendor-specific fields intact. */
  async function chat(alias: string, content: JsonRecord["content"] = "hello") {
    return runtime.fetch(
      new Request("http://localhost/tokens/chat/completions", {
        method: "POST",
        headers: { authorization: `Bearer ${run.token}` },
        body: JSON.stringify({
          model: alias,
          messages: [{ role: "user", content }],
          vendor_extension: true,
        }),
      }),
    );
  }
  expect((await chat("old")).status).toBe(200);
  expect(inputs[0]?.vendor_extension).toBe(true);
  const remote = await chat("fast", [
    { type: "image_url", image_url: { url: "https://example.com/image.png" } },
  ]);
  expect(remote.status).toBe(400);
  expect((await remote.json()).error.param).toBe("messages");
  expect(
    (
      await chat("fast", [
        { type: "image_url", image_url: { url: "data:image/png;base64,YQ==" } },
      ])
    ).status,
  ).toBe(200);
  await expect(
    runtime.control.switchModel("owner", run.runId, "fast", "provider", {
      ...model,
      id: "new",
      capabilities: [],
    }),
  ).rejects.toThrow("requirements");
  await expect(
    runtime.control.switchModel("other", run.runId, "fast", "provider", {
      ...model,
      id: "new",
    }),
  ).rejects.toThrow();
  expect(await listModels(run.token)).toMatchObject({
    data: [
      { id: "fast", pinned: "old", capabilities: ["vision"] },
      { id: "slow", pinned: "old", capabilities: ["vision"] },
      { id: "missing", available: false, pinned: null, capabilities: [] },
    ],
  });
  await runtime.control.switchModel("owner", run.runId, "fast", "provider", {
    ...model,
    id: "new",
    capabilities: ["vision", "tool_use"],
    requestSchemas: {
      "chat/completions": {
        type: "object",
        properties: { model: { type: "string", enum: ["new"] } },
      },
    },
  });
  expect(await listModels(run.token)).toMatchObject({
    data: [
      { id: "fast", pinned: "new", capabilities: ["vision", "tool_use"] },
      { id: "slow", pinned: "old", capabilities: ["vision"] },
      { id: "missing", capabilities: [] },
    ],
  });
  expect((await chat("old")).status).toBe(400);
  expect((await chat("fast")).status).toBe(200);
  expect(inputs.at(-1)?.model).toBe("new");
});

test("asynchronous transactions cannot publish partial state", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pic-state-"));
  try {
    for (const store of [
      ephemeralRuntimeStore(),
      fileRuntimeStore(directory),
    ]) {
      await expect(
        store.transaction(async (state) => {
          state.conversations.push({
            ...identity,
            grants: ["memory:owned"],
            fetchHosts: [],
            fetchAll: false,
          });
          await Promise.resolve();
          throw new Error("aborted");
        }),
      ).rejects.toThrow("synchronous callback");
      expect(await store.transaction((state) => state.conversations)).toEqual(
        [],
      );
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
