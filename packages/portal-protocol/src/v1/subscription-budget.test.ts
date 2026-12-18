// Memory bounds of one event subscription (Portal.md, "Subscription and
// replay"). A reader that stops reading must not make the server hold the
// whole replay, nor an unbounded queue of live events. The session is driven
// over a real Bun.serve server; the subscription under test is opened by
// calling the engine's fetch in process, so the test owns the response
// stream and can leave it unread (a socket would absorb bytes in its own
// buffers and hide the server's queue).

import { afterEach, expect, spyOn, test } from "bun:test";
import { AgentClient } from "./client.ts";
import { type AgentServer, createAgentServer } from "./server.ts";
import { textBlock } from "./types.ts";

const MESSAGES_PER_TURN = 400;
const http: { stop(force: boolean): void }[] = [];

afterEach(() => {
  for (const server of http.splice(0)) server.stop(true);
});

/** An agent whose every turn emits many durable messages, and a client
 * session on it over real HTTP. */
async function busySession(
  opts: { maxQueuedEventBytes?: number } = {},
): Promise<{
  agent: AgentServer;
  session: Awaited<ReturnType<AgentClient["createSession"]>>;
}> {
  const agent = createAgentServer({
    name: "busy",
    heartbeatMs: 0,
    ...opts,
    runTurn: async (ctx) => {
      for (let i = 0; i < MESSAGES_PER_TURN; i += 1) {
        ctx.message().end([textBlock(`message ${i} ${"x".repeat(200)}`)]);
      }
      return undefined;
    },
  });
  const server = Bun.serve({ port: 0, fetch: agent.fetch });
  http.push(server);
  const client = new AgentClient({
    baseUrl: `http://localhost:${server.port}`,
  });
  const session = await client.createSession();
  return { agent, session };
}

/** Opens a subscription in process and returns its unread body. */
async function subscribe(
  agent: AgentServer,
  sessionId: string,
  query = "",
): Promise<ReadableStream<Uint8Array>> {
  const response = await agent.fetch(
    new Request(
      `http://agent.test/portal.v1/sessions/${sessionId}/events${query}`,
    ),
  );
  expect(response.status).toBe(200);
  if (response.body === null) throw new Error("subscription has no body");
  return response.body;
}

/** Reads a stream to its end and returns its byte count, or throws when it
 * does not end within `timeoutMs`. */
async function drain(
  body: ReadableStream<Uint8Array>,
  timeoutMs: number,
): Promise<number> {
  const reader = body.getReader();
  let bytes = 0;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const left = deadline - Date.now();
    const next = await Promise.race([
      reader.read(),
      new Promise<"timeout">((resolveWait) =>
        setTimeout(() => resolveWait("timeout"), Math.max(left, 0)),
      ),
    ]);
    if (next === "timeout") {
      await reader.cancel();
      throw new Error("stream did not end");
    }
    if (next.done) return bytes;
    bytes += next.value.byteLength;
  }
}

test("an unread replay encodes only what the reader asked for", async () => {
  const { agent, session } = await busySession();
  await session.promptAndWait("go");
  const encode = spyOn(TextEncoder.prototype, "encode");
  try {
    const body = await subscribe(agent, session.id, "?after=0");
    // Let the stream run its start and pull steps without a reader.
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    // The log holds more than 800 durable events; an eager replay encodes
    // every one of them here. A pulled replay stops near its 64 KiB mark.
    expect(encode.mock.calls.length).toBeLessThan(MESSAGES_PER_TURN / 2);
    await body.cancel();
  } finally {
    encode.mockRestore();
    session.dispose();
  }
});

test("a pulled replay delivers each event once, in order, across the handoff", async () => {
  const { agent, session } = await busySession();
  await session.promptAndWait("go");
  const reader = (await subscribe(agent, session.id, "?after=0")).getReader();
  const decoder = new TextDecoder();
  // Read one chunk of the replay, then commit a second turn mid-replay.
  const first = await reader.read();
  let text = first.done ? "" : decoder.decode(first.value, { stream: true });
  await session.promptAndWait("again");
  const total = session.log.length;
  while (countIds(text) < total) {
    const chunk = await reader.read();
    if (chunk.done) break;
    text += decoder.decode(chunk.value, { stream: true });
  }
  const ids = [...text.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
  expect(ids).toEqual(Array.from({ length: total }, (_, i) => i + 1));
  await reader.cancel();
  session.dispose();
});

test("a subscription that stops reading live events is closed at its byte budget", async () => {
  const budget = 4096;
  const { agent, session } = await busySession({ maxQueuedEventBytes: budget });
  const body = await subscribe(agent, session.id);
  await session.promptAndWait("go");
  // Every event is far over the budget in total; the stream must end
  // instead of holding them, and hold at most the budget plus one event.
  const bytes = await drain(body, 2000);
  expect(bytes).toBeLessThan(budget + 4096);
  session.dispose();
});

/** Counts the durable (`id:`) frames in SSE text. */
function countIds(text: string): number {
  return text.match(/^id: /gm)?.length ?? 0;
}
