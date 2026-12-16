// Exa and RT integration fixtures verify filters, bounded responses and owner authorization.
import { expect, test } from "bun:test";
import { z } from "zod";
import { exaSearch } from "../src/exa";
import { createRuntime } from "../src/runtime";
import { webSearchComponent } from "../src/search";
import { ephemeralRuntimeStore } from "../src/state";

const context = {
  signal: AbortSignal.timeout(30_000),
  requestId: "search-test",
};
const identity = {
  ownerId: "owner",
  agentId: "agent",
  conversationId: "chat",
  runId: "run",
};

test("Exa maps filters, requests only highlights, and rotates keys", async () => {
  const requests: Request[] = [];
  let key = "first";
  const provider = exaSearch({
    credential: {
      async resolve() {
        return key;
      },
    },
    fetch: async (input, init) => {
      requests.push(new Request(input, init));
      return Response.json({
        results: [
          {
            url: "https://example.com/a",
            title: "A",
            publishedDate: "2026-12-12",
            highlights: ["Excerpt"],
            text: "Full page must not escape",
          },
        ],
      });
    },
  });
  expect(
    await provider.search(context, {
      query: "test",
      max_results: 5,
      include_domains: ["example.com"],
      exclude_domains: ["blocked.example.com"],
      published_after: "2026-01-01",
      published_before: "2026-12-12",
    }),
  ).toEqual([
    {
      url: "https://example.com/a",
      title: "A",
      publishedAt: "2026-12-12",
      excerpts: ["Excerpt"],
    },
  ]);
  key = "second";
  await provider.search(context, { query: "again", max_results: 1 });
  expect(requests.map((request) => request.headers.get("x-api-key"))).toEqual([
    "first",
    "second",
  ]);
  expect(requests[0]?.url).toBe("https://api.exa.ai/search");
  expect(requests[0]?.redirect).toBe("error");
  expect(await requests[0]?.json()).toEqual({
    query: "test",
    type: "auto",
    numResults: 5,
    includeDomains: ["example.com"],
    excludeDomains: ["blocked.example.com"],
    startPublishedDate: "2026-01-01T00:00:00.000Z",
    endPublishedDate: "2026-12-12T00:00:00.000Z",
    contents: { highlights: { maxCharacters: 2000 } },
  });
});

test("search enforces domains locally and emits bounded text-only excerpts", async () => {
  const component = webSearchComponent({
    async search() {
      return [
        { url: "https://example.com.evil.test", excerpts: ["spoof"] },
        { url: "https://blocked.example.com", excerpts: ["excluded"] },
        { url: "file:///secret", excerpts: ["local"] },
        { url: "https://user:password@example.com", excerpts: ["credentials"] },
        {
          url: "https://docs.example.com/ok",
          title: "Title\nInjected",
          excerpts: ["x".repeat(5000)],
        },
        { url: "https://EXAMPLE.com./second", excerpts: [] },
      ];
    },
  });
  const tool = component.tools?.[0];
  if (!tool) throw new Error("Missing search tool");
  const result = await tool.execute(context, identity, {
    query: "q",
    include_domains: ["EXAMPLE.com"],
    exclude_domains: ["blocked.example.com"],
  });
  expect(result.structuredContent).toBeUndefined();
  expect(result.content).toHaveLength(1);
  const serialized = JSON.stringify(result);
  expect(serialized).toContain("Title Injected");
  expect(serialized).toContain("2.");
  expect(serialized).not.toContain("spoof");
  expect(serialized).not.toContain("excluded");
  expect(serialized).not.toContain("file:");
  expect(serialized).not.toContain("password");
  expect(serialized.length).toBeLessThan(3000);
  await expect(
    tool.execute(context, identity, { query: "q", max_results: 21 }),
  ).rejects.toThrow();
  await expect(
    tool.execute(context, identity, {
      query: "q",
      include_domains: ["example.com/path"],
    }),
  ).rejects.toThrow();
  await expect(
    tool.execute(context, identity, {
      query: "q",
      published_after: "2026-12-12",
      published_before: "2026-01-01",
    }),
  ).rejects.toThrow();
});

test("Exa failures are bounded, sanitized, and do not retry billable calls", async () => {
  let calls = 0;
  let response = new Response("secret upstream error", { status: 429 });
  const provider = exaSearch({
    credential: {
      async resolve() {
        return "secret";
      },
    },
    fetch: async () => {
      calls++;
      return response;
    },
  });
  await expect(
    provider.search(context, { query: "q", max_results: 1 }),
  ).rejects.toThrow("Exa search failed (429)");
  expect(calls).toBe(1);
  response = new Response("secret malformed JSON");
  await expect(
    provider.search(context, { query: "q", max_results: 1 }),
  ).rejects.toThrow("invalid search response");
  response = new Response("x".repeat(2 * 1024 * 1024 + 1));
  await expect(
    provider.search(context, { query: "q", max_results: 1 }),
  ).rejects.toThrow("byte limit");
  await expect(
    provider.search(
      { ...context, signal: AbortSignal.abort() },
      { query: "q", max_results: 1 },
    ),
  ).rejects.toThrow();
  expect(calls).toBe(3);
});

/** Sends the same stateless MCP envelope used by agents, without a real listening socket. */
function rpc(
  token: string,
  method: string,
  params: {
    name?: string;
    arguments?: { query: string };
    requestState?: string;
  } = {},
) {
  return new Request("http://localhost/rt/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": method,
      "Mcp-Name": params.name ?? "",
    },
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

test("web search remains uncalled until owner approval and disappears on revocation", async () => {
  const queries: string[] = [];
  const component = webSearchComponent({
    async search(_context, input) {
      queries.push(input.query);
      return [];
    },
  });
  const runtime = createRuntime({
    runtimeVersion: "2026-12-11",
    store: ephemeralRuntimeStore(),
    tools: component.tools,
  });
  const run = await runtime.control.launch({
    ...identity,
    grants: [],
    requestable: ["web:search"],
    internet: false,
  });
  const pending = await (
    await runtime.fetch(
      rpc(run.token, "tools/call", {
        name: "web_search",
        arguments: { query: "original" },
      }),
    )
  ).json();
  const state = z.string().parse(pending.result.requestState);
  expect(queries).toEqual([]);
  await runtime.control.resolve("owner", state, true);
  const result = await (
    await runtime.fetch(
      rpc(run.token, "tools/call", {
        name: "web_search",
        arguments: { query: "swapped" },
        requestState: state,
      }),
    )
  ).json();
  expect(result.result.content[0].text).toContain("No matching results");
  expect(queries).toEqual(["original"]);
  const resumed = await runtime.control.launch({ ...identity, grants: [] });
  expect(
    (await (await runtime.fetch(rpc(resumed.token, "tools/list"))).json())
      .result.tools,
  ).toHaveLength(1);
  const foreign = await runtime.control.launch({
    ...identity,
    ownerId: "other",
    grants: [],
  });
  expect(
    (await (await runtime.fetch(rpc(foreign.token, "tools/list"))).json())
      .result.tools,
  ).toEqual([]);
  await runtime.control.revokeGrant("owner", run.runId, "web:search");
  expect(
    (await (await runtime.fetch(rpc(run.token, "tools/list"))).json()).result
      .tools,
  ).toEqual([]);
  expect(
    (await (await runtime.fetch(rpc(resumed.token, "tools/list"))).json())
      .result.tools,
  ).toEqual([]);
  const afterRevocation = await runtime.control.launch({
    ...identity,
    grants: [],
  });
  expect(
    (
      await (
        await runtime.fetch(rpc(afterRevocation.token, "tools/list"))
      ).json()
    ).result.tools,
  ).toEqual([]);
});
