// The per-session subscription limit (AgentServerOptions
// `maxSubscriptionsPerSession`). Past the limit the server ends the OLDEST
// subscription, and its client resubscribes with its cursor. The
// subscriptions are opened in process, so the test owns each response body.

import { afterEach, expect, test } from "bun:test";
import { AgentClient } from "./client.ts";
import {
  type AgentServer,
  type AgentServerOptions,
  createAgentServer,
} from "./server.ts";

/** The part of a stream reader the tests use. */
interface BodyReader {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel(): Promise<void>;
}

const http: { stop(force: boolean): void }[] = [];

afterEach(() => {
  for (const server of http.splice(0)) server.stop(true);
});

/** A trivial agent with the given limit, and one client session on it. */
async function limitedSession(maxSubscriptionsPerSession?: number): Promise<{
  agent: AgentServer;
  session: Awaited<ReturnType<AgentClient["createSession"]>>;
}> {
  const options: AgentServerOptions = {
    name: "limited",
    heartbeatMs: 0,
    runTurn: async () => undefined,
  };
  if (maxSubscriptionsPerSession !== undefined) {
    options.maxSubscriptionsPerSession = maxSubscriptionsPerSession;
  }
  const agent = createAgentServer(options);
  const server = Bun.serve({ port: 0, fetch: agent.fetch });
  http.push(server);
  const client = new AgentClient({
    baseUrl: `http://localhost:${server.port}`,
  });
  return { agent, session: await client.createSession() };
}

/** Opens a subscription in process and returns its reader. */
async function subscribe(
  agent: AgentServer,
  sessionId: string,
  query = "",
): Promise<BodyReader> {
  const response = await agent.fetch(
    new Request(
      `http://agent.test/portal.v1/sessions/${sessionId}/events${query}`,
    ),
  );
  expect(response.status).toBe(200);
  if (response.body === null) throw new Error("subscription has no body");
  return response.body.getReader();
}

/** Reports whether the stream ends within `timeoutMs`; an open stream with
 * nothing to send does not. Reads past data until the end or the deadline. */
async function endsWithin(
  reader: BodyReader,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const next = await Promise.race([
      reader.read(),
      new Promise<"timeout">((resolveWait) =>
        setTimeout(
          () => resolveWait("timeout"),
          Math.max(deadline - Date.now(), 0),
        ),
      ),
    ]);
    if (next === "timeout") return false;
    if (next.done) return true;
  }
}

test("a subscription past the session limit ends the oldest one", async () => {
  const { agent, session } = await limitedSession(3);
  const oldest = await subscribe(agent, session.id);
  const rest = [];
  for (let i = 0; i < 3; i += 1) {
    rest.push(await subscribe(agent, session.id));
  }
  expect(await endsWithin(oldest, 1000)).toBe(true);
  for (const reader of rest) {
    expect(await endsWithin(reader, 100)).toBe(false);
    await reader.cancel();
  }
  session.dispose();
});

test("a replaying subscription counts toward the limit", async () => {
  const { agent, session } = await limitedSession(2);
  await session.promptAndWait("go");
  // Two resumes that have not been read yet, then a third.
  const first = await subscribe(agent, session.id, "?after=0");
  const second = await subscribe(agent, session.id, "?after=0");
  const third = await subscribe(agent, session.id, "?after=0");
  expect(await endsWithin(first, 1000)).toBe(true);
  expect(await endsWithin(second, 100)).toBe(false);
  expect(await endsWithin(third, 100)).toBe(false);
  await second.cancel();
  await third.cancel();
  session.dispose();
});

test("the default limit lets a person with many tabs subscribe", async () => {
  const { agent, session } = await limitedSession();
  const readers = [];
  for (let i = 0; i < 20; i += 1) {
    readers.push(await subscribe(agent, session.id));
  }
  for (const reader of readers) {
    expect(await endsWithin(reader, 5)).toBe(false);
    await reader.cancel();
  }
  session.dispose();
});
