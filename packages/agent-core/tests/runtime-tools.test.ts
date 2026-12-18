// Unit tests for the runtime tools client: where access comes from, what one
// request looks like on the wire, how a listing and a result are read, and
// how a gated call parks on the owner and later redeems its approval. No
// network: the fetcher is a function.

import { expect, test } from "bun:test";
import type { JsonObject, JsonValue } from "@portal-protocol/core/v1";
import { isRecord } from "../src/json.ts";
import {
  createRuntimeTools,
  runtimeAccessFrom,
  runtimeMeta,
} from "../src/runtime-tools.ts";

const signal = new AbortController().signal;
const ACCESS = { mcpUrl: "http://rt.test/api/v1/rt/mcp", bearer: "tok-1" };

/** One request as the fake runtime saw it. */
interface Seen {
  url: string;
  headers: Record<string, string>;
  body: JsonObject;
}

/** A fake runtime that answers every request with `answer`'s result. */
function runtime(answer: (seen: Seen) => JsonValue | Response) {
  const seen: Seen[] = [];
  const tools = createRuntimeTools(ACCESS, async (url, init) => {
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    const parsed: JsonValue = JSON.parse(String(init.body));
    const body = isRecord(parsed) ? parsed : {};
    const request = { url, headers, body };
    seen.push(request);
    const result = answer(request);
    return result instanceof Response
      ? result
      : Response.json({ jsonrpc: "2.0", id: body.id, result });
  });
  return { seen, tools };
}

/** The `params` of one seen request. */
const paramsOf = (request: Seen | undefined): JsonObject =>
  isRecord(request?.body.params) ? request.body.params : {};

/** Only the `tools/call` requests, in order. The client lists once before
 * its first call, so positions in `seen` are not call positions. */
const callsOf = (seen: readonly Seen[]): Seen[] =>
  seen.filter((request) => request.body.method === "tools/call");

/** The listing the fake runtime answers with. */
const LISTING: JsonValue = {
  tools: [
    {
      name: "web_search",
      description: "Search the web.",
      inputSchema: {
        type: "object",
        properties: { query: { type: "string" } },
      },
    },
    {
      name: "mcp_3p_linear_list_issues",
      description: "List issues.",
      inputSchema: { type: "object" },
      _meta: {
        "agency.rt/connector": "linear",
        "agency.rt/origin": "external",
        "agency.rt/approval": "gated",
      },
    },
    {
      name: "compact_context",
      description: "Summarize a transcript.",
      inputSchema: { type: "object" },
      _meta: { "agency.rt/invocation": "harness" },
    },
    { description: "no name, not a tool" },
  ],
};

test("runtimeMeta reads agrt/ first, then the deprecated agency.rt/", () => {
  const cases: [JsonValue | undefined, JsonValue | undefined][] = [
    [{ "agrt/grant": "requestable" }, "requestable"],
    [{ "agency.rt/grant": "requestable" }, "requestable"],
    [{ "agrt/grant": "granted", "agency.rt/grant": "requestable" }, "granted"],
    [{ "agrt/grant": null, "agency.rt/grant": "requestable" }, "requestable"],
    [{ "rt/grant": "requestable", grant: "requestable" }, undefined],
    [{}, undefined],
    [["agrt/grant"], undefined],
    [undefined, undefined],
  ];
  for (const [meta, expected] of cases)
    expect(runtimeMeta(meta, "grant")).toEqual(expected);
});

test("a listing with only the new key names reads the same", async () => {
  const renamed = JSON.parse(
    JSON.stringify(LISTING).replaceAll('"agency.rt/', '"agrt/'),
  );
  const { tools } = runtime(() => renamed);
  const listed = await tools.listTools(new AbortController().signal);
  expect(listed.map((tool) => tool.name)).not.toContain("compact_context");
  expect(
    listed.find((tool) => tool.name === "mcp_3p_linear_list_issues"),
  ).toMatchObject({
    origin: "external",
    connector: "linear",
    gated: true,
  });
});

test("a sandbox has runtime access from RT_URL and the broker token; a developer machine has none", () => {
  expect(
    runtimeAccessFrom({
      RT_URL: "http://backend/api/v1/rt/",
      AGRT_AUTH_TOKEN: "t",
    }),
  ).toEqual({ mcpUrl: "http://backend/api/v1/rt/mcp", bearer: "t" });
  // The deprecated alias alone is not read: RT_URL is the one name.
  expect(
    runtimeAccessFrom({
      AGENCY_RUNTIME_URL: "http://backend/api/v1/rt",
      AGRT_AUTH_TOKEN: "t",
    }),
  ).toBeUndefined();
  expect(
    runtimeAccessFrom({
      RT_URL: "http://rt/api/v1/rt",
      AGENCY_RUNTIME_URL: "http://old/api/v1/rt",
      AGRT_AUTH_TOKEN: "t",
    }),
  ).toEqual({ mcpUrl: "http://rt/api/v1/rt/mcp", bearer: "t" });
  expect(
    runtimeAccessFrom({ RT_URL: "http://backend/api/v1/rt" }),
  ).toBeUndefined();
  expect(runtimeAccessFrom({ AGRT_AUTH_TOKEN: "t" })).toBeUndefined();
});

test("the harness's own tools are hidden from the catalog and refused by name", async () => {
  const { seen, tools } = runtime(() => LISTING);
  const signal2 = new AbortController().signal;
  expect(
    (await tools.listTools(signal2)).map((tool) => tool.name),
  ).not.toContain("compact_context");
  // Named directly, it is refused: nothing reaches the runtime.
  const before = seen.length;
  await expect(tools.callTool("compact_context", {}, signal2)).rejects.toThrow(
    "harness's own maintenance tool",
  );
  expect(seen).toHaveLength(before);
  // A model that names it without ever listing is refused too: the client
  // lists once before its first call.
  const fresh = runtime(() => LISTING);
  await expect(
    fresh.tools.callTool("compact_context", {}, signal2),
  ).rejects.toThrow("harness's own maintenance tool");
  expect(fresh.seen.map((request) => request.body.method)).toEqual([
    "tools/list",
  ]);
});

test("a listing is one credential-free MCP request, and the runtime's metadata is read", async () => {
  const { seen, tools } = runtime(() => LISTING);
  const listed = await tools.listTools(signal);
  expect(listed).toEqual([
    {
      name: "web_search",
      description: "Search the web.",
      inputSchema: {
        type: "object",
        properties: { query: { type: "string" } },
      },
      origin: "host",
      connector: undefined,
      gated: false,
    },
    {
      name: "mcp_3p_linear_list_issues",
      description: "List issues.",
      inputSchema: { type: "object" },
      origin: "external",
      connector: "linear",
      gated: true,
    },
  ]);
  const [request] = seen;
  expect(request?.url).toBe(ACCESS.mcpUrl);
  expect(request?.headers).toMatchObject({
    authorization: "Bearer tok-1",
    "content-type": "application/json",
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": "tools/list",
  });
  expect(request?.headers["mcp-name"]).toBeUndefined();
  expect(request?.body).toEqual({
    jsonrpc: "2.0",
    id: expect.any(String),
    method: "tools/list",
    params: {
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": {},
        "io.modelcontextprotocol/clientInfo": {
          name: "@5d-tech/agent-core",
          version: "0.1.0",
        },
      },
    },
  });
});

test("a web_fetch result keeps its framed text, an image, audio and a PDF blob", async () => {
  const fetched: JsonValue = {
    content: [
      {
        type: "text",
        text: "Fetched https://acme.test/a.pdf: application/pdf, 3 bytes",
      },
      { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
      { type: "audio", mimeType: "audio/mpeg", data: "SUQz" },
      {
        type: "resource",
        resource: {
          uri: "https://acme.test/a.pdf",
          mimeType: "application/pdf",
          blob: "JVBE",
        },
      },
      // Not blobs: a text resource, and parts with a field missing.
      {
        type: "resource",
        resource: { uri: "rt://x", mimeType: "text/plain", text: "hi" },
      },
      { type: "audio", data: "SUQz" },
      {
        type: "resource",
        resource: { mimeType: "application/pdf", blob: "JVBE" },
      },
    ],
    isError: false,
  };
  const { tools } = runtime((request) =>
    request.body.method === "tools/call" ? fetched : {},
  );
  const outcome = await tools.callTool(
    "web_fetch",
    { url: "https://acme.test/a.pdf" },
    signal,
  );
  expect(outcome).toEqual({
    text: "Fetched https://acme.test/a.pdf: application/pdf, 3 bytes",
    isError: false,
    awaitingApproval: false,
    images: [{ mimeType: "image/png", data: "iVBORw0KGgo=" }],
    audio: [{ mimeType: "audio/mpeg", data: "SUQz" }],
    blobs: [
      {
        uri: "https://acme.test/a.pdf",
        mimeType: "application/pdf",
        blob: "JVBE",
      },
    ],
  });
});

test("a call names its tool in the header, joins the text parts, and reports a tool's own error", async () => {
  const searched: JsonValue = {
    content: [
      { type: "text", text: "Acme launch" },
      { type: "image", data: "..." },
      { type: "text", text: "https://acme.test/launch" },
    ],
    isError: false,
  };
  const { seen, tools } = runtime((request) =>
    request.body.method === "tools/call" ? searched : {},
  );
  const outcome = await tools.callTool("web_search", { query: "acme" }, signal);
  expect(outcome).toEqual({
    text: "Acme launch\nhttps://acme.test/launch",
    isError: false,
    awaitingApproval: false,
  });
  expect(callsOf(seen)[0]?.headers["mcp-name"]).toBe("web_search");
  expect(paramsOf(callsOf(seen)[0])).toMatchObject({
    name: "web_search",
    arguments: { query: "acme" },
  });
  expect(paramsOf(callsOf(seen)[0])).not.toHaveProperty("requestState");

  const failing = runtime(() => ({
    content: [{ type: "text", text: "no such issue" }],
    isError: true,
  }));
  expect(
    await failing.tools.callTool(
      "mcp_3p_linear_get_issue",
      { id: "x" },
      signal,
    ),
  ).toEqual({ text: "no such issue", isError: true, awaitingApproval: false });
});

test("a gated call parks on the owner, a repeat echoes the request state, and the approval is then redeemed", async () => {
  let approved = false;
  const parked: JsonValue = {
    resultType: "input_required",
    requestState: "ap-7",
  };
  const done: JsonValue = {
    content: [{ type: "text", text: "3 issues" }],
    resultType: "complete",
  };
  const { seen, tools } = runtime((request) => {
    if (request.body.method !== "tools/call") return {};
    return approved ? done : parked;
  });
  const name = "mcp_3p_linear_list_issues";
  const first = await tools.callTool(name, { team: "5d" }, signal);
  expect(first).toEqual({
    text: "",
    isError: false,
    awaitingApproval: true,
    requestState: "ap-7",
  });
  expect(tools.isParked(name, { team: "5d" })).toBe(true);
  const second = await tools.callTool(name, { team: "5d" }, signal);
  expect(second.awaitingApproval).toBe(true);
  expect(paramsOf(callsOf(seen)[1]).requestState).toBe("ap-7");
  // A different call is a new call, with no state to echo.
  await tools.callTool(name, { team: "other" }, signal);
  expect(paramsOf(callsOf(seen)[2])).not.toHaveProperty("requestState");
  approved = true;
  const third = await tools.callTool(name, { team: "5d" }, signal);
  expect(third).toEqual({
    text: "3 issues",
    isError: false,
    awaitingApproval: false,
  });
  expect(paramsOf(callsOf(seen)[3]).requestState).toBe("ap-7");
  // Redeemed: the next identical call starts over.
  expect(tools.isParked(name, { team: "5d" })).toBe(false);
  await tools.callTool(name, { team: "5d" }, signal);
  expect(paramsOf(callsOf(seen)[4])).not.toHaveProperty("requestState");
});

test("a parked call keeps the runtime's approval card; a card that is not an object is dropped", async () => {
  const card = { title: "Run list_issues on Linear", text: "team: 5d" };
  let meta: JsonValue = { "agency.rt/card": card };
  const { tools } = runtime((request): JsonValue => {
    if (request.body.method !== "tools/call") return {};
    return { resultType: "input_required", requestState: "ap-3", _meta: meta };
  });
  const name = "mcp_3p_linear_list_issues";
  expect(await tools.callTool(name, { team: "5d" }, signal)).toEqual({
    text: "",
    isError: false,
    awaitingApproval: true,
    requestState: "ap-3",
    card,
  });
  meta = { "agency.rt/card": "Run list_issues" };
  expect(await tools.callTool(name, { team: "5d" }, signal)).not.toHaveProperty(
    "card",
  );
});

test("redeem echoes the given state, and a parked call read from a log is echoed by a repeat", async () => {
  const parked: JsonValue = {
    resultType: "input_required",
    requestState: "ap-9",
  };
  const { seen, tools } = runtime((request) =>
    request.body.method === "tools/call" ? parked : {},
  );
  const name = "mcp_3p_linear_list_issues";
  tools.park(name, { team: "5d" }, "ap-9");
  expect(tools.isParked(name, { team: "5d" })).toBe(true);
  await tools.callTool(name, { team: "5d" }, signal);
  expect(paramsOf(callsOf(seen)[0]).requestState).toBe("ap-9");
  const waiting = await tools.redeem(name, { team: "5d" }, "ap-9", signal);
  expect(waiting.awaitingApproval).toBe(true);
  expect(paramsOf(callsOf(seen)[1]).requestState).toBe("ap-9");
});

test("the same call with its keys in another order redeems the approval", async () => {
  let approved = false;
  const parked: JsonValue = {
    resultType: "input_required",
    requestState: "ap-9",
  };
  const done: JsonValue = {
    content: [{ type: "text", text: "2 issues" }],
    resultType: "complete",
  };
  const { seen, tools } = runtime((request) =>
    request.body.method === "tools/call" ? (approved ? done : parked) : {},
  );
  const name = "mcp_3p_linear_list_issues";
  expect(
    (await tools.callTool(name, { team: "5d", limit: 10 }, signal))
      .awaitingApproval,
  ).toBe(true);
  approved = true;
  // The model writes the same arguments, in another order. The runtime binds
  // the approval to the canonical argument hash, so this is the same call.
  const redeemed = await tools.callTool(
    name,
    { limit: 10, team: "5d" },
    signal,
  );
  expect(redeemed).toEqual({
    text: "2 issues",
    isError: false,
    awaitingApproval: false,
  });
  expect(paramsOf(seen.at(-1)).requestState).toBe("ap-9");
});

test("a fault is thrown with words for the user", async () => {
  const refused = runtime(() => new Response("no", { status: 401 }));
  await expect(refused.tools.listTools(signal)).rejects.toThrow(
    "the runtime refused my credentials",
  );
  const errored = runtime(
    ({ body }) =>
      new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          error: { code: -32601, message: "Method not found" },
        }),
        { headers: { "content-type": "application/json" } },
      ),
  );
  await expect(errored.tools.callTool("nope", {}, signal)).rejects.toThrow(
    "the runtime refused the request: Method not found",
  );
  const broken = runtime(() => new Response("<html>", { status: 200 }));
  await expect(broken.tools.listTools(signal)).rejects.toThrow(
    "no shape I know",
  );
  const down = runtime(() => new Response("", { status: 503 }));
  await expect(down.tools.listTools(signal)).rejects.toThrow(
    "the runtime answered HTTP 503",
  );
});
