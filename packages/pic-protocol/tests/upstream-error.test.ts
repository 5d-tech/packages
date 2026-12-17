// An upstream error reaches the agent only as the broker's own reply
// (ModelBroker.md, "Errors"): the status class for each upstream status, no
// upstream text or header for any status, and a context overflow that a
// harness can still find.
import { describe, expect, test } from "bun:test";
import type { ModelProvider } from "../src/contracts";
import { createRuntime } from "../src/runtime";
import { ephemeralRuntimeStore } from "../src/state";
import {
  brokerReplyForUpstreamError,
  upstreamErrorReplyFor,
} from "../src/upstream-error";
import { identity } from "./adapter-support";

/** An upstream error body that holds an account id, routing and its own text. */
const SECRET_BODY = JSON.stringify({
  error: {
    message: "upstream-secret-text",
    metadata: { routing_funnel: [{ step: "Initial Endpoints" }] },
  },
  user_id: "org_leaksentinel",
});

/** Upstream headers that name the upstream's infrastructure. */
const SECRET_HEADERS = {
  "cf-ray": "ray-leaksentinel",
  "x-openrouter-release": "release-leaksentinel",
  server: "server-leaksentinel",
};

/** A failed upstream response with every kind of secret and this Retry-After. */
function upstreamError(status: number, body = SECRET_BODY, retryAfter = "7") {
  return new Response(body, {
    status,
    headers: { ...SECRET_HEADERS, "retry-after": retryAfter },
  });
}

/** Every status a `Response` can carry. */
const ALL_STATUSES = Array.from({ length: 500 }, (_, i) => i + 100).filter(
  (status) => {
    try {
      new Response(null, { status });
      return true;
    } catch {
      return false;
    }
  },
);

describe("upstreamErrorReplyFor", () => {
  test.each([
    [400, 400, "upstream_error"],
    [413, 413, "upstream_error"],
    [422, 422, "upstream_error"],
    [429, 429, "upstream_error"],
    [408, 504, "upstream_timeout"],
    [524, 504, "upstream_timeout"],
    [401, 502, "upstream_error"],
    [402, 502, "upstream_error"],
    [404, 502, "upstream_error"],
    [503, 502, "upstream_error"],
  ])("upstream %p is answered %p %s", (upstream, status, type) => {
    expect(upstreamErrorReplyFor(upstream, "")).toMatchObject({
      status,
      type,
    });
  });

  test.each([
    [400, "This endpoint's maximum context length is 200000 tokens."],
    [400, "prompt is too long: 250000 tokens > 200000 maximum"],
    [413, "request_too_large"],
    [400, "Your input exceeds the context window of this model"],
  ])("a %p saying %p is context_length_exceeded", (status, text) => {
    const reply = upstreamErrorReplyFor(status, text);
    expect(reply).toMatchObject({
      status: 400,
      type: "context_length_exceeded",
    });
    expect(reply.message).toContain("context_length_exceeded");
  });

  test.each([
    [400, "rate limit: maximum context length is shared"],
    [500, "maximum context length is 200000 tokens"],
    [429, "prompt is too long"],
  ])("a %p saying %p is not an overflow", (status, text) => {
    expect(upstreamErrorReplyFor(status, text).type).not.toBe(
      "context_length_exceeded",
    );
  });
});

describe("brokerReplyForUpstreamError", () => {
  test("for every status, no upstream text or header gets out", async () => {
    for (const status of ALL_STATUSES) {
      const reply = await brokerReplyForUpstreamError(upstreamError(status));
      const text = await reply.text();
      expect(text).not.toContain("leaksentinel");
      expect(text).not.toContain("upstream-secret");
      expect(text).not.toContain("routing");
      expect([...reply.headers.keys()].sort()).toEqual(
        reply.status === 429
          ? ["content-type", "retry-after"]
          : ["content-type"],
      );
    }
  });

  test.each([
    ["7", "7"],
    ["Wed, 21 Oct 2026 07:28:00 GMT", null],
    ["123456", null],
  ])("a 429 with Retry-After %p sends %p", async (sent, kept) => {
    const reply = await brokerReplyForUpstreamError(
      upstreamError(429, SECRET_BODY, sent),
    );
    expect(reply.headers.get("retry-after")).toBe(kept);
  });

  test("an overflow phrase past the read limit is not found", async () => {
    const body = `${"x".repeat(20 * 1024)} maximum context length`;
    const reply = await brokerReplyForUpstreamError(upstreamError(400, body));
    expect(await reply.json()).toMatchObject({
      error: { type: "upstream_error" },
    });
  });
});

test("the broker route answers a chat upstream error with its own reply", async () => {
  const provider: ModelProvider = {
    async catalog() {
      return [];
    },
    async request() {
      return upstreamError(404);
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
    aliases: { default: { provider: "fake", model, type: "llm" } },
  });
  const response = await runtime.fetch(
    new Request("http://localhost/tokens/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${run.token}` },
      body: JSON.stringify({
        model: "default",
        messages: [{ role: "user", content: "hello" }],
      }),
    }),
  );
  expect(response.status).toBe(502);
  const text = await response.text();
  expect(JSON.parse(text)).toEqual({
    error: { message: "the model's provider failed", type: "upstream_error" },
  });
  for (const name of Object.keys(SECRET_HEADERS))
    expect(response.headers.has(name)).toBe(false);
});

describe("review fixes (5D-1256)", () => {
  test("an explicit overflow code wins over rate-limit text in the body", () => {
    const body = JSON.stringify({
      error: { code: "context_length_exceeded" },
      metadata: { note: "rate limit documentation" },
    });
    expect(upstreamErrorReplyFor(400, body).type).toBe(
      "context_length_exceeded",
    );
  });

  test.each([
    400, 503,
  ])("an upstream %p body that fails mid-read still gets the broker's reply", async (status) => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error("upstream stream failed"));
      },
    });
    const reply = await brokerReplyForUpstreamError(
      new Response(body, { status }),
    );
    expect(reply.status).toBe(status === 400 ? 400 : 502);
    expect(await reply.json()).toMatchObject({
      error: { type: "upstream_error" },
    });
  });

  test("an overflow at the start of a large refusal is found, and the rest is cancelled", async () => {
    let cancelled = false;
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode('{"error":{"code":"context_length_exceeded"},'),
        );
        controller.enqueue(
          encoder.encode(`"metadata":"${"x".repeat(20 * 1024)}"}`),
        );
      },
      cancel() {
        cancelled = true;
      },
    });
    const reply = await brokerReplyForUpstreamError(
      new Response(body, { status: 400 }),
    );
    expect(await reply.json()).toMatchObject({
      error: { type: "context_length_exceeded" },
    });
    expect(cancelled).toBe(true);
  });

  test.each([
    ["0", "0"],
    ["99999", "99999"],
    ["100000", null],
  ])("a 429 with Retry-After %p sends %p (at most 99,999 seconds)", async (sent, kept) => {
    const reply = await brokerReplyForUpstreamError(
      new Response("{}", { status: 429, headers: { "retry-after": sent } }),
    );
    expect(reply.headers.get("retry-after")).toBe(kept);
  });
});
