// Direct MCP transport isolation, tool projection and approval-backed attachment.
import { expect, test } from "bun:test";
import { z } from "zod";
import {
  type ConnectorClient,
  connectorSource,
  remoteMcpClient,
} from "../src/connectors";
import type { JsonRecord } from "../src/contracts";
import { createRuntime } from "../src/runtime";
import { ephemeralRuntimeStore } from "../src/state";
import { identity, rtRequest } from "./adapter-support";

const context = { signal: AbortSignal.timeout(30_000), requestId: "test" };

test("remote MCP keys stay at the configured endpoint and each operation has its own session", async () => {
  let sessions = 0;
  let called = 0;
  let token = "first-secret";
  const auth: string[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      auth.push(request.headers.get("authorization") ?? "");
      if (request.headers.get("authorization") === "Bearer expired-secret")
        return new Response(null, { status: 401 });
      const body = await request.json();
      if (body.id === undefined) return new Response(null, { status: 202 });
      let result: JsonRecord;
      if (body.method === "initialize") {
        sessions++;
        result = {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "fixture", version: "1" },
        };
      } else if (body.method === "tools/list")
        result = {
          tools: [
            {
              name: "echo",
              description: "remote prose",
              inputSchema: { type: "object" },
            },
          ],
        };
      else {
        called++;
        result = {
          content: [
            { type: "text", text: JSON.stringify(body.params.arguments) },
          ],
        };
      }
      return Response.json({ jsonrpc: "2.0", id: body.id, result });
    },
  });
  try {
    const client = remoteMcpClient({
      url: `http://127.0.0.1:${server.port}/mcp`,
      credential: {
        async resolve() {
          return token;
        },
        async refresh(rejected) {
          expect(rejected).toBe("expired-secret");
          token = "refreshed-secret";
          return token;
        },
      },
    });
    expect((await client.list(context))[0]?.name).toBe("echo");
    token = "rotated-secret";
    expect(
      (await client.call(context, "echo", { value: "hello" })).content,
    ).toEqual([{ type: "text", text: '{"value":"hello"}' }]);
    expect(sessions).toBe(2);
    expect(called).toBe(1);
    expect(auth).toContain("Bearer first-secret");
    expect(auth).toContain("Bearer rotated-secret");
    token = "expired-secret";
    expect((await client.list(context))[0]?.name).toBe("echo");
    expect(auth).toContain("Bearer refreshed-secret");
    expect(called).toBe(1);
  } finally {
    await server.stop(true);
  }
});

test("connector attachment waits for redemption and tool calls require separate immutable approval", async () => {
  const calls: object[] = [];
  let listings = 0;
  const client: ConnectorClient = {
    async list() {
      listings++;
      return [
        {
          name: "send",
          inputSchema: {
            type: "object",
            properties: {
              text: { type: "string", "x-mcp-header": "Text" },
              nested: {
                type: "object",
                properties: { id: { type: "integer", "x-mcp-header": "Id" } },
              },
            },
            required: ["text"],
            additionalProperties: false,
          },
        },
      ];
    },
    async call(_context, _name, args) {
      calls.push(args);
      return { content: [{ type: "text", text: "sent" }] };
    },
  };
  const source = connectorSource((scope) =>
    scope.ownerId === identity.ownerId
      ? [
          {
            key: "mail",
            id: "account",
            label: "Mail",
            endpoint: "https://mail.example/mcp",
            client,
          },
        ]
      : [],
  );
  const runtime = createRuntime({
    runtimeVersion: "2026-12-12",
    store: ephemeralRuntimeStore(),
    connectors: source,
  });
  const run = await runtime.control.launch({
    ...identity,
    grants: [],
    requestable: ["connectorRequirement:mail"],
  });
  const pending = await (
    await runtime.fetch(
      rtRequest(run.token, "tools/call", {
        name: "request_connector",
        arguments: { key: "mail" },
      }),
    )
  ).json();
  const approval = z.string().parse(pending.result.requestState);
  expect(listings).toBe(0);
  await runtime.control.resolve(identity.ownerId, approval, true);
  const before = await (
    await runtime.fetch(rtRequest(run.token, "tools/list", {}))
  ).json();
  expect(
    before.result.tools.map((tool: { name: string }) => tool.name),
  ).toEqual(["request_connector"]);
  await runtime.fetch(
    rtRequest(run.token, "tools/call", {
      name: "request_connector",
      arguments: { key: "wrong" },
      requestState: approval,
    }),
  );
  const attached = await (
    await runtime.fetch(rtRequest(run.token, "tools/list", {}))
  ).json();
  expect(attached.result.tools[0].name).toBe("mcp_3p_mail_send");
  expect(attached.result.tools[0].inputSchema.properties).toEqual({
    text: { type: "string" },
    nested: { type: "object", properties: { id: { type: "integer" } } },
  });
  for (const prefix of ["pic", "agrt", "agency.rt"]) {
    expect(attached.result.tools[0]._meta).toMatchObject({
      [`${prefix}/origin`]: "external",
      [`${prefix}/connector`]: "account",
      [`${prefix}/endpoint`]: "https://mail.example/mcp",
      [`${prefix}/approval`]: "gated",
    });
  }
  const call = await (
    await runtime.fetch(
      rtRequest(run.token, "tools/call", {
        name: "mcp_3p_mail_send",
        arguments: { text: "approved" },
      }),
    )
  ).json();
  expect(calls).toEqual([]);
  await runtime.control.resolve(
    identity.ownerId,
    call.result.requestState,
    true,
  );
  await runtime.fetch(
    rtRequest(run.token, "tools/call", {
      name: "mcp_3p_mail_send",
      arguments: { text: "changed" },
      requestState: call.result.requestState,
    }),
  );
  expect(calls).toEqual([{ text: "approved" }]);
  await runtime.control.revokeGrant(
    identity.ownerId,
    run.runId,
    "connectorRequirement:mail",
  );
  const revoked = await (
    await runtime.fetch(rtRequest(run.token, "tools/list", {}))
  ).json();
  expect(revoked.result.tools).toEqual([]);
});

test("colliding projections both gain stable digests and one failing connector does not hide others", async () => {
  const client: ConnectorClient = {
    async list() {
      return [{ name: "READ", inputSchema: { type: "object" } }];
    },
    async call() {
      return { content: [] };
    },
  };
  const source = connectorSource(() => [
    {
      key: "a",
      id: "one",
      label: "same",
      endpoint: "https://same.example/mcp",
      client,
    },
    {
      key: "b",
      id: "two",
      label: "same",
      endpoint: "https://same.example/mcp",
      client,
    },
    {
      key: "c",
      id: "broken",
      label: "broken",
      endpoint: "https://broken.example/mcp",
      client: {
        ...client,
        async list() {
          throw new Error("offline");
        },
      },
    },
  ]);
  const tools = await source.tools(context, { ...identity, runId: "run" }, [
    "connectorRequirement:a",
    "connectorRequirement:b",
    "connectorRequirement:c",
  ]);
  expect(tools).toHaveLength(2);
  expect(tools[0]?.name).toMatch(/^mcp_3p_same_read_[a-f0-9]{16}$/u);
  expect(tools[0]?.name).not.toBe(tools[1]?.name);
});

test("optional connector discovery does not reveal whether the person has an account", async () => {
  const runtime = createRuntime({
    runtimeVersion: "2026-12-11",
    store: ephemeralRuntimeStore(),
    connectors: connectorSource(() => [
      {
        key: "mail",
        id: "mail",
        label: "Mail",
        endpoint: "https://mail.example/mcp",
      },
    ]),
  });
  const run = await runtime.control.launch({
    ...identity,
    grants: [],
    requestable: ["connectorRequirement:mail"],
  });
  const tools = await (
    await runtime.fetch(rtRequest(run.token, "tools/list"))
  ).json();
  expect(tools.result.tools).toMatchObject([
    {
      name: "request_connector",
      inputSchema: { properties: { key: { enum: ["mail"] } } },
    },
  ]);
  const unavailable = await (
    await runtime.fetch(
      rtRequest(run.token, "tools/call", {
        name: "request_connector",
        arguments: { key: "mail" },
      }),
    )
  ).json();
  expect(unavailable.result.isError).toBe(true);
  expect(await runtime.control.approvals(identity.ownerId)).toEqual([]);
});
