// An upstream error reaches the agent only as the broker's own reply
// (ModelBroker.md, "Errors"): the status class for each upstream status, no
// upstream text or header for any status, and a context overflow that a
// harness can still find. A refusal body that stalls is read only for a
// bounded time, and an error event inside a successful chat stream becomes
// the broker's own event, at every place a network read can split it.
import { describe, expect, test } from "bun:test";
import type { ModelProvider } from "../src/contracts";
import { createRuntime } from "../src/runtime";
import { ephemeralRuntimeStore } from "../src/state";
import {
  brokerReplyForUpstreamError,
  upstreamErrorReplyFor,
  withoutUpstreamErrorEvents,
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

/** Sends one chat completion through the runtime to a provider that answers `upstream`. */
async function chatThroughRuntime(upstream: () => Response): Promise<Response> {
  const provider: ModelProvider = {
    async catalog() {
      return [];
    },
    async request() {
      return upstream();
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
  return runtime.fetch(
    new Request("http://localhost/tokens/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${run.token}` },
      body: JSON.stringify({
        model: "default",
        stream: true,
        messages: [{ role: "user", content: "hello" }],
      }),
    }),
  );
}

test("the broker route answers a chat upstream error with its own reply", async () => {
  const response = await chatThroughRuntime(() => upstreamError(404));
  expect(response.status).toBe(502);
  const text = await response.text();
  expect(JSON.parse(text)).toEqual({
    error: { message: "the model's provider failed", type: "upstream_error" },
  });
  for (const name of Object.keys(SECRET_HEADERS))
    expect(response.headers.has(name)).toBe(false);
});

test("the broker route replaces an error event in a 200 chat stream", async () => {
  const head = 'data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n';
  const response = await chatThroughRuntime(
    () =>
      new Response(`${head}data: ${SECRET_BODY}\n\n`, {
        headers: { ...SECRET_HEADERS, "content-type": "text/event-stream" },
      }),
  );
  expect(response.status).toBe(200);
  const text = await response.text();
  expect(text).toBe(
    `${head}data: ${JSON.stringify({
      error: { message: "the model's provider failed", type: "upstream_error" },
    })}\n\n`,
  );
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

/** A body that sends `prefix`, then stays open; `cancelled` resolves on cancel. */
function stalledBody(prefix: string) {
  const cancelled = Promise.withResolvers<void>();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(prefix));
    },
    cancel() {
      cancelled.resolve();
    },
  });
  return { body, cancelled: cancelled.promise };
}

describe("a refusal body that stalls", () => {
  test.each([
    [
      "This model's maximum context length is 8192 tokens",
      400,
      "context_length_exceeded",
    ],
    ["upstream-secret-text: bad request", 400, "upstream_error"],
  ])("a refusal %p that never ends is answered from its prefix in time", async (prefix, status, type) => {
    const { body, cancelled } = stalledBody(prefix);
    const started = performance.now();
    const reply = await brokerReplyForUpstreamError(
      new Response(body, { status: 400 }),
      30,
    );
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(reply.status).toBe(status);
    const text = await reply.text();
    expect(JSON.parse(text).error.type).toBe(type);
    expect(text).not.toContain("upstream-secret-text");
    await cancelled;
  });
});

/** Runs `text` through the filter, cut into chunks at `cuts` (byte offsets). */
async function filtered(text: string, cuts: number[]): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const bounds = [0, ...cuts, bytes.length];
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i + 1 < bounds.length; i += 1) {
        controller.enqueue(bytes.subarray(bounds[i], bounds[i + 1]));
      }
      controller.close();
    },
  });
  return new Response(source.pipeThrough(withoutUpstreamErrorEvents())).text();
}

/** Every one-cut and two-cut split of `text` (with no cut first). */
function splitsOf(text: string): number[][] {
  const length = new TextEncoder().encode(text).length;
  const splits: number[][] = [[]];
  for (let a = 1; a < length; a += 1) {
    splits.push([a]);
    for (let b = a + 1; b < length; b += 7) splits.push([a, b]);
  }
  return splits;
}

/** A normal stream: comments, LF and CRLF events, UTF-8, an "error" in content. */
const CLEAN_STREAM =
  ": OPENROUTER PROCESSING\n\n" +
  'data: {"choices":[{"delta":{"content":"caf\u00e9 error"}}]}\r\n\r\n' +
  'data: {"choices":[{"delta":{"content":"two"}}],"usage":null}\n\n' +
  "data: [DONE]\n\n";

/** An error event as OpenRouter sends one mid-stream, with leak sentinels. */
const ERROR_EVENT = `data: ${JSON.stringify({
  id: "gen-leaksentinel",
  provider: "bogus-provider",
  error: {
    code: 502,
    message: "upstream-secret-text",
    metadata: { routing_funnel: [], user_id: "org_leaksentinel" },
  },
  choices: [{ index: 0, delta: { content: "" }, finish_reason: "error" }],
})}\n\n`;

/** The broker's own event in place of an upstream error event. */
const BROKER_EVENT = `data: ${JSON.stringify({
  error: { message: "the model's provider failed", type: "upstream_error" },
})}\n\n`;

describe("withoutUpstreamErrorEvents", () => {
  test("a stream with no error event passes unchanged at every split", async () => {
    for (const cuts of splitsOf(CLEAN_STREAM)) {
      expect(await filtered(CLEAN_STREAM, cuts)).toBe(CLEAN_STREAM);
    }
  });

  test("an error event becomes the broker's event at every split", async () => {
    const head = 'data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n';
    const stream = `${head}${ERROR_EVENT}data: [DONE]\n\n`;
    for (const cuts of splitsOf(stream)) {
      const out = await filtered(stream, cuts);
      expect(out).toBe(`${head}${BROKER_EVENT}data: [DONE]\n\n`);
    }
  });

  test("an error event with CRLF endings and no blank line at the end is replaced", async () => {
    const event = ERROR_EVENT.replace("\n\n", "\r\n");
    expect(await filtered(event, [])).toBe(BROKER_EVENT);
    expect(await filtered(ERROR_EVENT.replace("\n\n", "\r\n\r\n"), [9])).toBe(
      BROKER_EVENT,
    );
  });

  test("a CRLF error event is replaced cleanly at every split", async () => {
    const event = ERROR_EVENT.replace("\n\n", "\r\n\r\n");
    const stream = `${event}data: [DONE]\r\n\r\n`;
    for (const cuts of splitsOf(stream)) {
      expect(await filtered(stream, cuts)).toBe(
        `${BROKER_EVENT}data: [DONE]\r\n\r\n`,
      );
    }
  });

  test("an event whose error is null, or an array, passes unchanged", async () => {
    const stream =
      'data: {"choices":[],"error":null}\n\ndata: [{"error":1}]\n\n';
    expect(await filtered(stream, [])).toBe(stream);
  });

  test("an event whose data spans lines is read as one JSON value", async () => {
    const event =
      'data: {"error":\ndata: {"message":"upstream-secret-text"}}\n\n';
    expect(await filtered(event, [12])).toBe(BROKER_EVENT);
  });

  test("a cancel of the output cancels the upstream stream", async () => {
    const cancelled = Promise.withResolvers<unknown>();
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("data: {}\n\n"));
      },
      cancel(reason) {
        cancelled.resolve(reason);
      },
    });
    const reader = source.pipeThrough(withoutUpstreamErrorEvents()).getReader();
    await reader.read();
    await reader.cancel("client left");
    expect(await cancelled.promise).toBe("client left");
  });
});
