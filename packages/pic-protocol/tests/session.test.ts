// Exercise the public session contract across independently authenticated runs.
import { expect, test } from "bun:test";
import {
  connectPic,
  createRuntime,
  ephemeralRuntimeStore,
  launchPic,
  serveRuntime,
  withModelAliases,
} from "../src/index";
import { identity, rtRequest } from "./adapter-support";

test("approval controls are scoped to their run and disposing a relay leaves the source alive", async () => {
  const runtime = createRuntime({
    runtimeVersion: "2026-12-11",
    store: ephemeralRuntimeStore(),
    tools: [
      {
        name: "effect",
        grant: "web:search",
        approval: "always",
        description: "Request one decision",
        inputSchema: { type: "object", additionalProperties: false },
        async execute() {
          return { content: [{ type: "text", text: "done" }] };
        },
      },
    ],
  });
  const input = {
    ...identity,
    interactive: true,
    grants: ["web:search"],
  };
  const a = await launchPic(runtime, input);
  const b = await launchPic(runtime, { ...input, conversationId: "other" });
  const server = await serveRuntime(runtime, { host: "127.0.0.1", port: 0 });
  const origin = `http://127.0.0.1:${server.port}`;
  try {
    await runtime.fetch(
      rtRequest(a.token, "tools/call", { name: "effect", arguments: {} }),
    );
    const pending = (await a.approvals?.pending())?.[0];
    if (!pending || !b.approvals) throw new Error("Approval missing");
    expect(await b.approvals.pending()).toEqual([]);
    await expect(
      b.approvals.resolve(pending.id, true, { fetchScope: "host" }),
    ).rejects.toThrow("Approval unavailable");
    await a.approvals?.resolve(pending.id, false, { fetchScope: "host" });
    const relay = await connectPic({
      token: a.token,
      modelsUrl: `${origin}/tokens`,
      runtimeUrl: `${origin}/rt`,
    });
    expect(relay.token).not.toBe(a.token);
    expect(relay.grants).toContain("web:search");
    await relay.dispose();
    expect(
      (await relay.endpoint.fetch(rtRequest(relay.token, "tools/list"))).status,
    ).toBe(401);
    expect((await runtime.fetch(rtRequest(a.token, "tools/list"))).status).toBe(
      200,
    );
    await a.dispose();
    expect((await runtime.fetch(rtRequest(a.token, "tools/list"))).status).toBe(
      401,
    );
  } finally {
    await server.close();
    await a.dispose();
    await b.dispose();
  }
});

test("extra models cannot take over existing aliases, select unknown routes or outlive the primary", async () => {
  const model = { type: "llm" as const, id: "demo", capabilities: [] };
  const runtime = createRuntime({
    runtimeVersion: "2026-12-11",
    store: ephemeralRuntimeStore(),
    models: new Map([
      [
        "test",
        {
          async catalog() {
            return [model];
          },
          async request() {
            return new Response("ok");
          },
        },
      ],
    ]),
  });
  const pin = { provider: "test", type: "llm" as const, model };
  const primary = await launchPic(runtime, {
    ...identity,
    grants: [],
    aliases: { default: pin },
  });
  const secondary = await launchPic(runtime, {
    ...identity,
    grants: [],
    aliases: { secondary: pin },
  });
  expect(() => withModelAliases(primary, primary)).toThrow("distinct");
  const joined = withModelAliases(primary, secondary);
  const request = (name: string, token = joined.token) =>
    joined.endpoint.fetch(
      new Request("http://localhost/tokens/chat/completions", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: name,
          messages: [{ role: "user", content: "hello" }],
        }),
      }),
    );
  try {
    expect((await request("secondary", secondary.token)).status).toBe(401);
    expect((await request("missing")).status).toBe(400);
    expect((await request("secondary")).status).toBe(200);
    await primary.dispose();
    expect((await request("secondary")).status).toBe(401);
  } finally {
    await joined.dispose();
  }
  expect(
    (await secondary.endpoint.fetch(rtRequest(secondary.token, "tools/list")))
      .status,
  ).toBe(401);
});
