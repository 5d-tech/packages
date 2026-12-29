// Hybrid runs must agree on model facts without combining grants or forwarding guest credentials.
import { expect, test } from "bun:test";
import { z } from "zod";
import {
  composePic,
  connectPic,
  createRuntime,
  ephemeralRuntimeStore,
  type ModelDescriptor,
  withModelAliases,
} from "../src/index";
import { identity, rtRequest } from "./adapter-support";

/** Start a run with a known model, and keep its credential private to the fixture. */
async function fixture(id: string) {
  const model: ModelDescriptor = {
    id,
    type: "llm",
    capabilities: ["tool_use"],
  };
  const runtime = createRuntime({
    runtimeVersion: "2026-12-11",
    store: ephemeralRuntimeStore(),
    tools: [
      {
        name: "lookup",
        grant: "lookup",
        description: "Identify the active context provider",
        inputSchema: {
          type: "object",
          properties: { region: { type: "string", "x-mcp-header": "Region" } },
        },
        async execute() {
          return { content: [{ type: "text", text: id }] };
        },
      },
    ],
    models: new Map([
      [
        "provider",
        {
          async catalog() {
            return [model];
          },
          async request() {
            return new Response(id, {
              headers: { "Content-Type": "text/event-stream" },
            });
          },
        },
      ],
    ]),
  });
  const run = await runtime.control.launch({
    ...identity,
    aliases: { default: { type: "llm", provider: "provider", model } },
    grants: ["lookup"],
  });
  return { runtime, run };
}

const content = z.object({
  result: z.object({ contents: z.array(z.object({ text: z.string() })) }),
});

for (const provides of ["models", "context"] as const) {
  test(`hybrid ${provides}: broker, facts, session identity, and revocation`, async () => {
    const local = await fixture("local");
    const agency = await fixture("agency");
    const sent: string[] = [];
    const host = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(r) {
        sent.push(new URL(r.url).pathname);
        expect(r.headers.get("authorization")).toBe(
          `Bearer ${agency.run.token}`,
        );
        expect(r.headers.has("cookie")).toBeFalse();
        const answer = await agency.runtime.fetch(r);
        if (r.headers.get("mcp-method") !== "resources/read") return answer;
        return streamed(await answer.text(), () => {});
      },
    });
    try {
      const base = `http://127.0.0.1:${host.port}`;
      const pic = composePic(local.runtime, local.run.token, {
        provides,
        token: agency.run.token,
        runtimeUrl: `${base}/rt`,
        modelsUrl: `${base}/tokens`,
      });
      const headers = {
        authorization: `Bearer ${local.run.token}`,
        cookie: "do-not-forward",
      };
      const models = () =>
        pic.fetch(new Request("http://localhost/tokens/models", { headers }));
      const info = () =>
        pic.fetch(
          rtRequest(local.run.token, "resources/read", { uri: "rt://info" }),
        );
      const modelId = provides === "models" ? "agency" : "local";
      const contextRun = provides === "models" ? local.run : agency.run;
      expect(await (await models()).json()).toMatchObject({
        data: [{ id: "default", pinned: modelId }],
      });
      const answer = await pic.fetch(
        new Request("http://localhost/tokens/chat/completions", {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({
            model: "default",
            messages: [{ role: "user", content: "hi" }],
            stream: true,
          }),
        }),
      );
      expect(await answer.text()).toBe(modelId);
      const result = content.parse(await (await info()).json());
      expect(JSON.parse(result.result.contents[0]?.text ?? "")).toMatchObject({
        run: { runtimeSessionId: contextRun.runId },
        config: { models: { default: { id: modelId } } },
      });
      expect(sent).toEqual(
        provides === "models"
          ? ["/tokens/models", "/tokens/chat/completions", "/rt/mcp"]
          : ["/rt/mcp"],
      );
      const request = rtRequest(local.run.token, "tools/call", {
        name: "lookup",
        arguments: { region: "west" },
      });
      request.headers.set("Mcp-Param-Region", "west");
      const lookup = await pic.fetch(request);
      expect(await lookup.json()).toMatchObject({
        result: {
          content: [
            { type: "text", text: provides === "models" ? "local" : "agency" },
          ],
        },
      });
      const relay = await connectPic({
        token: agency.run.token,
        runtimeUrl: `${base}/rt`,
        modelsUrl: `${base}/tokens`,
      });
      expect(relay.models[0]?.model).toBe("agency");
      await relay.dispose();
      const count = sent.length;
      await local.runtime.control.revoke(identity.ownerId, local.run.runId);
      expect((await info()).status).toBe(401);
      expect((await models()).status).toBe(401);
      expect(sent).toHaveLength(count);
    } finally {
      host.stop(true);
    }
  });
}

test("pinned v3 and combined schema use broker facts without changing context grants", async () => {
  const { runtime, run } = await fixture("local");
  const host = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const uri = request.headers.get("mcp-name");
      const text = JSON.stringify({
        schemaVersion: 3,
        session: { id: "external" },
        grants: { web: { fetch: true } },
        models: { default: { id: "unused" } },
        schema: { title: "PIC" },
      });
      return Response.json({
        jsonrpc: "2.0",
        id: 1,
        result: { contents: [{ uri, text }] },
      });
    },
  });
  try {
    const base = `http://127.0.0.1:${host.port}`;
    const pic = composePic(runtime, run.token, {
      provides: "context",
      runtimeUrl: `${base}/rt`,
      modelsUrl: `${base}/tokens`,
      token: "remote",
    });
    for (const uri of [
      "pic://info/v3",
      "pic://info",
      "pic://info?include=schema",
    ]) {
      const response = await pic.fetch(
        rtRequest(run.token, "resources/read", { uri }),
      );
      const result = content.parse(await response.json());
      expect(JSON.parse(result.result.contents[0]?.text ?? "")).toMatchObject({
        schemaVersion: 3,
        session: { id: "external" },
        grants: { web: { fetch: true } },
        models: { default: { id: "local" } },
        schema: { title: "PIC" },
      });
    }
  } finally {
    host.stop(true);
  }
});

test("a different valid run cannot borrow a session, select another route or follow redirects", async () => {
  const { runtime, run } = await fixture("local");
  const other = await runtime.control.launch({ ...identity, grants: [] });
  const requests: string[] = [];
  const host = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      requests.push(new URL(request.url).pathname);
      return Response.redirect(new URL("/elsewhere", request.url), 307);
    },
  });
  try {
    const base = `http://127.0.0.1:${host.port}`;
    const pic = composePic(runtime, run.token, {
      provides: "models",
      runtimeUrl: `${base}/rt`,
      modelsUrl: `${base}/tokens`,
      token: "remote",
    });
    const read = (path: string, token: string) =>
      pic.fetch(
        new Request(`http://localhost/${path}`, {
          headers: { authorization: `Bearer ${token}` },
        }),
      );
    expect((await read("tokens/models", other.token)).status).toBe(401);
    expect((await read("tokens/other", run.token)).status).toBe(404);
    expect((await read("tokens/models", run.token)).status).toBe(502);
    expect(requests).toEqual(["/tokens/models"]);
  } finally {
    host.stop(true);
  }
});

/** Stream a split response after progress, and leave the HTTP body open until cancelled. */
function streamed(reply: string, cancelled: () => void) {
  const wire =
    ': hello\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\ndata: ' +
    reply +
    "\r\n\r\n";
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of new TextEncoder().encode(wire))
          controller.enqueue(Uint8Array.of(byte));
      },
      cancel: cancelled,
    }),
    { headers: { "content-type": "text/event-stream; charset=utf-8" } },
  );
}

for (const side of [
  "context",
  "models",
  "both",
  "error",
  "lost",
  "wrong id",
  "oversize",
  "abort",
]) {
  test(`delegated information reads handle ${side}`, async () => {
    let cancelled = 0;
    let reads = 0;
    const controller = new AbortController();
    const session = (alias: string) => ({
      token: alias,
      models: [{ alias, type: "llm" }],
      grants: [],
      async dispose() {},
      endpoint: {
        async fetch(request: Request) {
          reads++;
          const { id } = z
            .object({ id: z.union([z.number(), z.string()]) })
            .parse(await request.json());
          const text = JSON.stringify({
            version: 2,
            config: { models: { [alias]: { id: `${alias} ✓` } } },
          });
          const result = { contents: [{ uri: "rt://info", text }] };
          if (alias === "default") {
            if (side === "lost")
              return new Response(": sent\n\n", {
                headers: { "content-type": "text/event-stream" },
              });
            if (side === "oversize")
              return new Response(
                ":" +
                  "a".repeat(8 * 1024 * 1024) +
                  "\n\ndata: " +
                  JSON.stringify({ jsonrpc: "2.0", id, result }) +
                  "\n\n",
                { headers: { "content-type": "text/event-stream" } },
              );
            if (side === "abort") {
              setTimeout(() => controller.abort(), 5);
              return new Response(
                new ReadableStream({
                  cancel() {
                    cancelled++;
                  },
                }),
                { headers: { "content-type": "text/event-stream" } },
              );
            }
            if (side === "error")
              return streamed(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id,
                  error: { code: -32602, message: "no" },
                }),
                () => cancelled++,
              );
          }
          const reply = {
            jsonrpc: "2.0",
            id: side === "wrong id" && alias === "art" ? "other" : id,
            result,
          };
          if (
            (side === "models" && alias === "default") ||
            (side === "context" && alias === "art")
          )
            return Response.json(reply);
          return streamed(JSON.stringify(reply), () => cancelled++);
        },
      },
    });
    const joined = withModelAliases(session("default"), session("art"));
    const request = rtRequest(joined.token, "resources/read", {
      uri: "rt://info",
    });
    const response = await joined.endpoint.fetch(
      new Request(request, { signal: controller.signal }),
    );
    if (side === "error") {
      expect(await response.json()).toMatchObject({
        id: 1,
        error: { code: -32602 },
      });
      expect(cancelled).toBe(1);
      expect(reads).toBe(1);
    } else if (["lost", "wrong id", "oversize", "abort"].includes(side)) {
      expect(response.status).toBe(502);
      expect(reads).toBe(side === "wrong id" ? 2 : 1);
      if (side === "abort") expect(cancelled).toBe(1);
    } else {
      expect(response.status).toBe(200);
      const body = content.parse(await response.json());
      expect(JSON.parse(body.result.contents[0]?.text ?? "")).toMatchObject({
        config: {
          models: { default: { id: "default ✓" }, art: { id: "art ✓" } },
        },
      });
      expect(cancelled).toBe(side === "both" ? 2 : 1);
    }
  });
}
