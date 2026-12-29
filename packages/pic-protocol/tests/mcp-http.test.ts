// Exercise the public socket with the original numeric-id, JSON-only PIC client.
import { expect, test } from "bun:test";
import { z } from "zod";
import signIn from "../../../vendor/protocols/axe/specs/pic-sign-in-vectors.json";
import vectors from "../../../vendor/protocols/axe/specs/runtime-header-vectors.json";
import { createRuntime } from "../src/runtime";
import { serveRuntime } from "../src/server";
import { ephemeralRuntimeStore } from "../src/state";
import { identity, rtRequest } from "./adapter-support";

/** Count dispatches independently of the response, including in-band errors. */
async function fixture(gated = false) {
  const calls: string[] = [];
  const store = ephemeralRuntimeStore();
  const runtime = createRuntime({
    runtimeVersion: "2026-12-11",
    store,
    tools: ["send", "送信", "=?base64?QQ==?=", vectors.tool.name].map(
      (name) => ({
        name,
        grant: "send",
        description: "Send",
        inputSchema:
          name === vectors.tool.name
            ? vectors.tool.inputSchema
            : { type: "object" },
        approval: gated ? ("always" as const) : undefined,
        async execute() {
          calls.push(name);
          return { content: [], isError: true };
        },
      }),
    ),
  });
  const { token, runId } = await runtime.control.launch({
    ...identity,
    grants: ["send"],
    interactive: gated,
  });
  const server = await serveRuntime(runtime, {
    host: "127.0.0.1",
    port: 0,
    trustedOrigins: ["https://approved.example"],
  });
  const url = `http://127.0.0.1:${server.port}/rt/mcp`;
  return { calls, server, token, url, runtime, store, runId };
}

// Use the old, explicit service roots. The host has already granted this
// run access. No registration, pairing or session endpoint is present.
for (const vector of signIn.bearer) {
  test(`provisioned bearer: ${vector.name}`, async () => {
    const { calls, server, token, url, runtime, store, runId } =
      await fixture();
    try {
      if (vector.run === "revoked") {
        await runtime.control.revoke(identity.ownerId, runId);
      } else if (vector.run === "expired") {
        // Move this test run's expiry into the past without a timer.
        await store.transaction((state) => {
          const run = state.runs.find((row) => row.runId === runId);
          if (!run) throw new Error("Missing test run");
          run.expiresAt = Date.now() - 1;
        });
      } else {
        expect(vector.run).toBe("active");
      }
      const requests = [
        new Request(new URL("/tokens/models", url)),
        new Request(url, rtRequest(token, "server/discover")),
        new Request(url, rtRequest(token, "tools/call", { name: "send" })),
      ];
      for (const request of requests) {
        if (vector.authorization === null)
          request.headers.delete("authorization");
        else
          request.headers.set(
            "authorization",
            vector.authorization.replace("$run", token),
          );
        const response = await fetch(request, { redirect: "error" });
        expect(response.status).toBe(vector.status);
        await response.body?.cancel();
      }
      expect(calls).toHaveLength(vector.calls);
    } finally {
      await server.close();
    }
  });
}

test("invalid origins cannot dispatch, including with a valid token", async () => {
  const { calls, server, token, url } = await fixture();
  try {
    for (const origin of [
      "https://evil.example",
      "https://approved.example.evil",
      "null",
      "",
      "https://approved.example, https://evil.example",
      "https://approved.example",
      undefined,
    ]) {
      const request = rtRequest(token, "tools/call", { name: "send" });
      if (origin !== undefined) request.headers.set("origin", origin);
      const before = calls.length;
      const response = await fetch(url, request);
      const allowed =
        origin === undefined || origin === "https://approved.example";
      expect(response.status).toBe(allowed ? 200 : 403);
      expect(calls.length - before).toBe(allowed ? 1 : 0);
    }
  } finally {
    await server.close();
  }
});

test("status and JSON-RPC error agree before dispatch", async () => {
  const { calls, server, token, url } = await fixture();
  try {
    for (const [header, value] of [
      ["mcp-method", null],
      ["mcp-method", "Tools/call"],
      ["mcp-method", "tools/call, tools/list"],
      ["mcp-name", null],
      ["mcp-name", "other"],
      ["mcp-name", "=?base64?!!!?="],
      ["mcp-name", "=?base64?c2VuZA?="],
      ["mcp-name", "send, send"],
      ["mcp-protocol-version", null],
      ["mcp-protocol-version", "bad"],
      ["mcp-protocol-version", "2025-11-25"],
    ] as const) {
      const request = rtRequest(token, "tools/call", { name: "send" });
      if (value === null) request.headers.delete(header);
      else request.headers.set(header, value);
      const response = await fetch(url, request);
      expect([header, value, response.status]).toEqual([header, value, 400]);
      expect(await response.json()).toMatchObject({
        id: 1,
        error: { code: -32020 },
      });
    }
    const resource = rtRequest(token, "resources/read", { uri: "rt://info" });
    resource.headers.delete("mcp-name");
    const missingName = await fetch(url, resource);
    expect(missingName.status).toBe(400);
    expect(await missingName.json()).toMatchObject({
      id: 1,
      error: { code: -32020 },
    });
    const malformed = rtRequest(token, "tools/call", { name: "send" });
    malformed.headers.set("mcp-protocol-version", "bad");
    const invalidVersion = await fetch(url, {
      method: "POST",
      headers: malformed.headers,
      body: (await malformed.text()).replace("2026-07-28", "bad"),
    });
    expect(invalidVersion.status).toBe(400);
    expect(await invalidVersion.json()).toMatchObject({
      id: 1,
      error: { code: -32020 },
    });
    const revision = rtRequest(token, "tools/call", { name: "send" });
    revision.headers.set("mcp-protocol-version", "2025-11-25");
    const unsupported = await fetch(url, {
      method: "POST",
      headers: revision.headers,
      body: (await revision.text()).replace("2026-07-28", "2025-11-25"),
    });
    expect(unsupported.status).toBe(400);
    expect(await unsupported.json()).toMatchObject({
      id: 1,
      error: {
        code: -32022,
        data: { requested: "2025-11-25", supported: ["2026-07-28"] },
      },
    });
    const missing = await fetch(url, rtRequest(token, "other/method"));
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({
      id: 1,
      error: { code: -32601 },
    });
    const invalid = await fetch(
      url,
      rtRequest("invalid", "tools/call", { name: "send" }),
    );
    expect(invalid.status).toBe(401);
    expect(await invalid.json()).toMatchObject({ error: "invalid_token" });
    expect(calls).toEqual([]);
  } finally {
    await server.close();
  }
});

test("Mcp-Name is decoded exactly once and tool errors stay in-band", async () => {
  const { calls, server, token, url } = await fixture();
  try {
    for (const name of ["send", "送信", "=?base64?QQ==?="]) {
      const request = rtRequest(token, "tools/call", { name: "send" });
      request.headers.set(
        "mcp-name",
        `=?base64?${Buffer.from(name).toString("base64")}?=`,
      );
      const response = await fetch(url, {
        method: "POST",
        headers: request.headers,
        body: (await request.text()).replace("send", name),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        id: 1,
        result: { isError: true },
      });
    }
    expect(calls).toEqual(["send", "送信", "=?base64?QQ==?="]);
  } finally {
    await server.close();
  }
});

test("parameter headers match the body on the public socket", async () => {
  const { calls, server, token, url } = await fixture();
  const { name } = vectors.tool;
  try {
    for (const vector of vectors.requests) {
      const request = rtRequest(token, "tools/call", {
        name,
        arguments: z.json().parse(vector.arguments),
      });
      for (const [key, value] of Object.entries(vector.headers))
        request.headers.set(key, value);
      const response = await fetch(url, request);
      expect([vector.case, response.status]).toEqual([vector.case, 200]);
    }
    const encoded = rtRequest(token, "tools/call", {
      name,
      arguments: { region: "west", options: { "route.id": 42 } },
    });
    encoded.headers.set("McP-PaRaM-Region", "=?base64?d2VzdA==?=");
    encoded.headers.set("Mcp-Param-Route-Id", "42.0");
    expect((await fetch(url, encoded)).status).toBe(200);
    expect(calls).toHaveLength(vectors.requests.length + 1);
  } finally {
    await server.close();
  }
});

test("missing, malformed, mismatched and extra parameter headers never dispatch", async () => {
  const { calls, server, token, url } = await fixture();
  const { name } = vectors.tool;
  try {
    const bad = [
      null,
      "West",
      "west, west",
      "=?base64?!!!?=",
      "=?base64?d2VzdA?=",
      "=?base64?/w==?=",
      "=?base64?ZWFzdA==?=",
    ].map((value) => {
      const request = rtRequest(token, "tools/call", {
        name,
        arguments: { region: "west" },
      });
      if (value !== null) request.headers.set("Mcp-Param-region", value);
      return request;
    });
    for (const request of [
      rtRequest(token, "tools/call", {
        name,
        arguments: { options: { label: null } },
      }),
      rtRequest(token, "tools/call", { name }),
      rtRequest(token, "tools/call", { name: "send" }),
      rtRequest(token, "tools/list"),
    ]) {
      request.headers.set("Mcp-Param-Tag", "extra");
      bad.push(request);
    }
    const malformed = rtRequest(token, "tools/call", {
      name,
      arguments: { region: "" },
    });
    malformed.headers.set("Mcp-Param-Region", "=?base64?!!!?=");
    bad.push(malformed);
    const nested = rtRequest(token, "tools/call", {
      name,
      arguments: { region: "west", options: { "route.id": 42 } },
    });
    nested.headers.set("Mcp-Param-Region", "west");
    nested.headers.set("Mcp-Param-Route-Id", "42.1");
    bad.push(nested);
    for (const args of vectors.invalidArguments)
      bad.push(
        rtRequest(token, "tools/call", {
          name,
          arguments: z.json().parse(args),
        }),
      );
    for (const request of bad) {
      const response = await fetch(url, request);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32020 },
      });
      expect(calls).toEqual([]);
    }
  } finally {
    await server.close();
  }
});

test("a rejected retry cannot consume the approval", async () => {
  const { calls, server, runtime, token, url } = await fixture(true);
  const { name } = vectors.tool;
  const call = (requestState?: string, region = "west") => {
    const params = { name, arguments: { region: "west" } };
    const request = rtRequest(
      token,
      "tools/call",
      requestState ? { ...params, requestState } : params,
    );
    request.headers.set("Mcp-Param-Region", region);
    return fetch(url, request);
  };
  try {
    const first = await (await call()).json();
    const state = z.string().parse(first.result.requestState);
    await runtime.control.resolve(identity.ownerId, state, true);
    const rejected = await call(state, "east");
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toMatchObject({
      id: 1,
      error: { code: -32020 },
    });
    expect(calls).toEqual([]);
    expect((await call(state)).status).toBe(200);
    expect(calls).toEqual([name]);
  } finally {
    await server.close();
  }
});

test("invalid local header annotations fail at registration", () => {
  for (const tool of vectors.invalidTools) {
    expect(() =>
      createRuntime({
        runtimeVersion: "2026-12-11",
        store: ephemeralRuntimeStore(),
        tools: [
          {
            name: tool.name,
            inputSchema: z.record(z.string(), z.json()).parse(tool.inputSchema),
            description: "Invalid annotation",
            grant: "send",
            async execute() {
              throw new Error("unreachable");
            },
          },
        ],
      }),
    ).toThrow("x-mcp-header");
  }
});
