// Unit tests for the shared model plumbing: where access comes from, what one
// request carries, what a fault says, and how tool calls are read. No
// network: the fetcher is a function.

import { expect, test } from "bun:test";
import type { JsonValue } from "@portal-protocol/core/v1";
import {
  aliasModelsFromManifest,
  echoOf,
  firstChoice,
  modelAccessFrom,
  pendingToolCalls,
  postChatCompletion,
  toolArguments,
  withModelAlias,
} from "../src/model.ts";

test("an alias is sent verbatim via the broker and looked up in direct mode", () => {
  const table = { fast: "deepseek/deepseek-v4-flash" };
  const broker = modelAccessFrom(
    { TOKENS_URL: "http://backend/api/tokens/v1", AGRT_AUTH_TOKEN: "t" },
    "d/model",
    table,
  );
  // The broker resolves the alias to the model it pinned at launch, so the
  // direct table is not used (and not even kept).
  expect(broker?.aliases).toEqual({});
  expect(broker && withModelAlias(broker, "fast").model).toBe("fast");
  const direct = modelAccessFrom({ OPENROUTER_API_KEY: "k" }, "d/model", table);
  expect(direct && withModelAlias(direct, "fast").model).toBe(
    "deepseek/deepseek-v4-flash",
  );
  expect(() => direct && withModelAlias(direct, "vision")).toThrow(
    /"vision" has no model outside the platform broker/,
  );
});

test("aliasModelsFromManifest reads both model forms and skips systemone aliases", () => {
  expect(
    aliasModelsFromManifest({
      runtime: {
        model: {
          default: { recommended: ["a/big", "a/other"] },
          fast: { type: "llm", recommended: ["a/small"] },
          empty: { recommended: [] },
          triage: { type: "systemone", recommended: ["typesafe/jev"] },
        },
      },
    }),
  ).toEqual({ default: "a/big", fast: "a/small" });
  expect(
    aliasModelsFromManifest({
      runtime: { model: { recommended: ["a/one"], capabilities: [] } },
    }),
  ).toEqual({ default: "a/one" });
  expect(aliasModelsFromManifest({ runtime: {} })).toEqual({});
  expect(aliasModelsFromManifest("not a manifest")).toEqual({});
});

test("a sandbox uses the Tokens broker; a developer machine uses OpenRouter", () => {
  expect(
    modelAccessFrom(
      {
        TOKENS_URL: "http://backend/api/tokens/v1/",
        AGRT_AUTH_TOKEN: "$MSB_AGRT_AUTH_TOKEN",
        OPENROUTER_API_KEY: "ignored",
      },
      "d/model",
    ),
  ).toEqual({
    completionsUrl: "http://backend/api/tokens/v1/chat/completions",
    // The placeholder is passed through as it is; the network layer swaps it.
    bearer: "$MSB_AGRT_AUTH_TOKEN",
    model: "d/model",
    via: "broker",
    aliases: {},
  });
  expect(
    modelAccessFrom(
      { OPENROUTER_API_KEY: "sk-or", TOKENS_MODEL: " m/x " },
      "d",
    ),
  ).toEqual({
    completionsUrl: "https://openrouter.ai/api/v1/chat/completions",
    bearer: "sk-or",
    model: "m/x",
    via: "direct",
    aliases: {},
  });
  expect(
    modelAccessFrom({ TOKENS_URL: "http://backend" }, "d"),
  ).toBeUndefined();
});

test("one request carries the bearer, the model, and the agent's body; a fault says what to do", async () => {
  const seen: { auth: string | null; body: string }[] = [];
  const post = (status: number) =>
    postChatCompletion(
      {
        completionsUrl: "http://model/c",
        bearer: "secret",
        model: "m",
        via: "broker",
        aliases: {},
      },
      { messages: [], max_tokens: 10 },
      {
        signal: new AbortController().signal,
        timeoutMs: 1000,
        fetcher: async (_url, init) => {
          seen.push({
            auth: new Headers(init.headers).get("authorization"),
            body: String(init.body),
          });
          return new Response("{}", { status });
        },
      },
    );
  expect(await post(200)).toBe("{}");
  expect(seen[0]?.auth).toBe("Bearer secret");
  expect(JSON.parse(seen[0]?.body ?? "")).toEqual({
    model: "m",
    messages: [],
    max_tokens: 10,
  });
  await expect(post(402)).rejects.toThrow("enough credit");
  await expect(post(401)).rejects.toThrow("refused my credentials");
  await expect(post(429)).rejects.toThrow("rate limited");
  await expect(post(500)).rejects.toThrow("HTTP 500");
});

/** A completion request whose answer is `status` with `body`. */
const postWith = (status: number, body: string) =>
  postChatCompletion(
    {
      completionsUrl: "http://model/c",
      bearer: "secret",
      model: "m",
      via: "broker",
      aliases: {},
    },
    { messages: [] },
    {
      signal: new AbortController().signal,
      timeoutMs: 1000,
      fetcher: async () => new Response(body, { status }),
    },
  );

test("a refusal shows the broker's message in the shared format, on any status", async () => {
  const message = "You've reached your free limit. Upgrade for more usage!";
  const body = JSON.stringify({ error: { message, type: "limit" } });
  await expect(postWith(403, body)).rejects.toThrow(
    `the chat model answered HTTP 403: ${message}`,
  );
  // Deliberate: every status shows it, not only 403.
  await expect(postWith(429, body)).rejects.toThrow(
    `the chat model answered HTTP 429: ${message}`,
  );
  await expect(
    postWith(
      400,
      JSON.stringify({ error: { message: "bad", param: "max_tokens" } }),
    ),
  ).rejects.toThrow("HTTP 400 (field max_tokens): bad");
});

test("a fault without a broker message keeps the generic text", async () => {
  for (const body of ["", "not json", "{}", '{"error":{"message":7}}']) {
    await expect(postWith(403, body)).rejects.toThrow("refused my credentials");
    await expect(postWith(429, body)).rejects.toThrow("rate limited");
  }
});

test("our own deadline is named; a cancelled turn is not", async () => {
  const hang = (_url: string, init: RequestInit) =>
    new Promise<Response>((_resolve, reject) =>
      init.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
    );
  const access = {
    completionsUrl: "http://m",
    bearer: "b",
    model: "m",
    via: "broker" as const,
    aliases: {},
  };
  await expect(
    postChatCompletion(
      access,
      {},
      {
        signal: new AbortController().signal,
        timeoutMs: 20,
        fetcher: hang,
      },
    ),
  ).rejects.toThrow("the model did not answer within 0.02 seconds");
  const turn = new AbortController();
  const cancelled = postChatCompletion(
    access,
    {},
    {
      signal: turn.signal,
      timeoutMs: 5000,
      fetcher: hang,
    },
  );
  turn.abort(new Error("cancelled"));
  await expect(cancelled).rejects.toThrow("cancelled");
});

test("tool calls are read from the first choice, never asserted", () => {
  const toolCalls: JsonValue[] = [
    {
      id: "c1",
      type: "function",
      function: { name: "go", arguments: '{"a":1}' },
    },
    {
      id: "c2",
      type: "function",
      function: { name: "go", arguments: "{oops" },
    },
    { type: "function", function: { name: "no-id", arguments: "{}" } },
  ];
  const body = {
    choices: [{ message: { content: "hi", tool_calls: toolCalls } }],
  };
  const read = firstChoice(body);
  expect(read?.message.content).toBe("hi");
  const message = read?.message ?? {};
  expect(toolArguments(message, "go")).toEqual({ a: 1 });
  expect(
    toolArguments({ tool_calls: [toolCalls[1] ?? null] }, "go"),
  ).toBeNull();
  expect(toolArguments(message, "absent")).toBeUndefined();
  expect(pendingToolCalls(message)).toEqual([
    { callId: "c1", name: "go", args: { a: 1 } },
    { callId: "c2", name: "go", args: undefined },
  ]);
  expect(echoOf(message)).toEqual({
    role: "assistant",
    content: "hi",
    tool_calls: toolCalls,
  });
  expect(echoOf({ content: "x" })).toBeUndefined();
  for (const other of [undefined, [], { choices: [] }, { choices: [{}] }])
    expect(firstChoice(other)).toBeUndefined();
});
