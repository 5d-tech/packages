// End-to-end tests for the portal.v1 SDK: fixture agent behind a real
// Bun.serve HTTP server, exercised by the real client — no mocked transport.
// The conformance suite is the primary assertion; targeted tests cover the
// fixture-specific behaviors conformance keeps generic (steering content,
// hydration continuity, auth challenges, multi-subscriber echo).

import { afterAll, describe, expect, test } from "bun:test";
import { isValidSessionId, parseBearerChallenge } from "./auth.ts";
import { parseAgentCard } from "./card.ts";
import { commandFromEventPayload } from "./checkpoint.ts";
import { AgentClient } from "./client.ts";
import { runConformance } from "./conformance.ts";
import { createFixtureAgent } from "./fixture.ts";
import { createAgentServer, TurnFailedError } from "./server.ts";
import { parseSseStream } from "./sse.ts";
import { stubFetch } from "./test-fetch";
import {
  type AgentEvent,
  contentText,
  type HydrateSessionRequest,
  htmlBlock,
  htmlRefBlock,
  type JsonValue,
  textBlock,
} from "./types.ts";
import {
  isJsonObject,
  parseCommandAck,
  parseJsonText,
  parseSessionState,
} from "./wire.ts";

const fixture = createFixtureAgent();
const server = Bun.serve({ port: 0, fetch: fixture.fetch });
const baseUrl = `http://localhost:${server.port}`;

const TOKEN = "sekrit-token";
const authedFixture = createFixtureAgent({ bearerToken: TOKEN });
const authedServer = Bun.serve({ port: 0, fetch: authedFixture.fetch });
const authedUrl = `http://localhost:${authedServer.port}`;

afterAll(() => {
  server.stop(true);
  authedServer.stop(true);
});

/** Polls the session's local log until the turn's turnEnd arrives or the
 * deadline passes — the adoption tests' shared wait. */
async function waitForTurnEnd(
  session: import("./client.ts").AgentSession,
  turnId: string,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const done = session.log.some(
      (e) => e.payload.type === "turnEnd" && e.payload.turnId === turnId,
    );
    if (done) return;
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
}

describe("portal.v1 subscription recovery", () => {
  const STATE = {
    sessionId: "s1",
    hydration: "none",
    lastSequence: 0,
    isStreaming: false,
    createdAt: new Date(0).toISOString(),
  };

  /** A stub agent whose events endpoint is scripted per connection. */
  function stubAgent(events: (n: number) => Response): {
    port: number;
    subscribes: () => number;
    stop: () => void;
  } {
    let subscribes = 0;
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const url = new URL(request.url);
        if (url.pathname.endsWith("/events")) {
          subscribes += 1;
          return events(subscribes);
        }
        if (request.method === "PUT") return Response.json(STATE);
        if (url.pathname.endsWith("/portal.v1/")) {
          return Response.json({ protocol: "portal.v1", hydration: "none" });
        }
        return new Response("not found", { status: 404 });
      },
    });
    return {
      port: server.port as number,
      subscribes: () => subscribes,
      stop: () => server.stop(true),
    };
  }

  const sse = (body: string) =>
    new Response(body, { headers: { "content-type": "text/event-stream" } });

  async function waitFor(
    predicate: () => boolean,
    timeoutMs = 8000,
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 25));
    }
  }

  /**
   * A stream that ends without a terminal event must be retried, not treated as
   * a closed session.
   *
   * The production failure this pins (2026-08-07): a backend stream failure
   * closes the SSE controller, which arrives here as an ordinary end of stream.
   * The client concluded "session closed", stopped reading, and waited forever
   * while the agent finished the turn — the reply was never delivered.
   */
  test("a stream that ends without a terminal event is resubscribed", async () => {
    const agent = stubAgent((n) =>
      n === 1
        ? sse("retry: 1000\n\n")
        : Response.json(
            { code: "session-not-found", message: "gone" },
            { status: 404 },
          ),
    );
    try {
      const client = new AgentClient({
        baseUrl: `http://localhost:${agent.port}`,
        maxReconnects: 3,
      });
      const session = await client.resumeSession("s1");
      await session.connect();
      await waitFor(() => agent.subscribes() >= 2);
      expect(agent.subscribes()).toBeGreaterThanOrEqual(2);
      session.dispose();
    } finally {
      agent.stop();
    }
  }, 15000);

  /** A server that ends every stream at once must not become a hot loop: the
   * reconnect budget is only refreshed by a stream that lasted. */
  test("repeated immediate clean ends stop after the reconnect budget", async () => {
    const agent = stubAgent(() => sse("retry: 1000\n\n"));
    try {
      const client = new AgentClient({
        baseUrl: `http://localhost:${agent.port}`,
        maxReconnects: 2,
      });
      const session = await client.resumeSession("s1");
      await session.connect();
      await waitFor(() => agent.subscribes() >= 3);
      const settled = agent.subscribes();
      await new Promise((resolveWait) => setTimeout(resolveWait, 2000));
      // Budget spent: no further attempts, and it never ran away.
      expect(agent.subscribes()).toBe(settled);
      expect(settled).toBeLessThanOrEqual(4);
      session.dispose();
    } finally {
      agent.stop();
    }
  }, 20000);
});

describe("portal.v1", () => {
  test("conformance suite passes against the fixture agent", async () => {
    const report = await runConformance({ baseUrl });
    const failures = report.results
      .filter((r) => r.status === "fail")
      .map((r) => `${r.name}: ${r.detail ?? ""}`);
    expect(failures).toEqual([]);
    expect(report.skipped).toBe(0);
    expect(report.passed).toBeGreaterThanOrEqual(15);
  }, 30000);

  test("conformance fails a card without the blocks, which the SDK reader still reads", async () => {
    // The fixture, but its card has only the deprecated flat members.
    const flatOnly = Bun.serve({
      port: 0,
      fetch: async (request) => {
        const response = await fixture.fetch(request);
        const path = new URL(request.url).pathname.replace(/\/$/, "");
        if (request.method !== "GET" || path !== "/portal.v1") return response;
        const card = parseJsonText(await response.text());
        if (!isJsonObject(card))
          throw new Error("the fixture card is not an object");
        const { agent: _agent, endpoint: _endpoint, ...flat } = card;
        return Response.json(flat);
      },
    });
    try {
      const url = `http://localhost:${flatOnly.port}`;
      const report = await runConformance({ baseUrl: url });
      const status = (name: string) =>
        report.results.find((result) => result.name === name)?.status;
      expect(
        status("card: the response has the agent and endpoint blocks"),
      ).toBe("fail");
      expect(status("card: served at protocol root with required fields")).toBe(
        "pass",
      );
      expect((await new AgentClient({ baseUrl: url }).card()).agent.name).toBe(
        "fixture",
      );
    } finally {
      flatOnly.stop(true);
    }
  }, 30000);

  test("steering content is incorporated into the active turn", async () => {
    const client = new AgentClient({ baseUrl });
    const session = await client.createSession();
    const turnId = crypto.randomUUID();
    const generator = session.prompt("slow", { turnId });
    await generator.next();
    await session.steer(turnId, "pandas");
    let text = "";
    for (;;) {
      const next = await generator.next();
      if (next.done) {
        text = next.value.text;
        break;
      }
    }
    expect(text).toContain("steered: pandas");
    await session.close();
  }, 10000);

  test("a fresh client replays history it never saw", async () => {
    // Durable history can exist before any subscriber attaches — an agent
    // that opens the session itself (the engine's message-first opening), or
    // a reattach with no local log. A bare subscribe answers with a snapshot
    // and only LIVE events, so the client must ask for the explicit
    // replay-from-0 cursor whenever the reported high-water mark is ahead of
    // an empty local log; without that, the agent's greeting is lost.
    const writer = new AgentClient({ baseUrl });
    const first = await writer.createSession();
    await first.connect();
    await first.promptAndWait("echo greetings first");
    const high = first.lastSequence;
    expect(high).toBeGreaterThan(0);
    first.dispose();

    const reader = new AgentClient({ baseUrl });
    const second = await reader.resumeSession(first.id);
    expect(second.lastSequence).toBe(0);
    await second.connect();
    const deadline = Date.now() + 5000;
    while (second.lastSequence < high && Date.now() < deadline) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 25));
    }
    expect(second.lastSequence).toBe(high);
    expect(
      second.log.some((event) => event.payload.type === "messageEnd"),
    ).toBe(true);
    second.dispose();
  }, 10000);

  test("explicit after=0 replays the whole log; absent cursor stays snapshot-only", async () => {
    const client = new AgentClient({ baseUrl });
    const session = await client.createSession();
    await session.connect();
    await session.promptAndWait("echo history");
    const high = session.lastSequence;
    expect(high).toBeGreaterThan(0);

    const read = async (path: string) => {
      const response = await fetch(
        `${baseUrl}/portal.v1/sessions/${session.id}/events${path}`,
        { headers: { accept: "text/event-stream" } },
      );
      expect(response.status).toBe(200);
      const seen: number[] = [];
      let sawSnapshot = false;
      if (!response.body) throw new Error("no body");
      const reader = parseSseStream(response.body);
      const deadline = Date.now() + 3000;
      for await (const frame of reader) {
        if (frame.data === "") continue;
        const event = JSON.parse(frame.data) as AgentEvent;
        if (event.payload.type === "sessionState") sawSnapshot = true;
        if (typeof event.sequence === "number") seen.push(event.sequence);
        if (seen.at(-1) === high || Date.now() > deadline) break;
      }
      return { seen, sawSnapshot };
    };

    // Explicit 0 = resume from before the first event: full replay, and a
    // relay attaching "late" can never silently miss already-emitted events.
    const explicit = await read("?after=0");
    expect(explicit.seen).toEqual(
      Array.from({ length: high }, (_, i) => i + 1),
    );

    // Absent cursor = fresh: snapshot, no history on the wire.
    const controllerAbort = new AbortController();
    const fresh = await fetch(
      `${baseUrl}/portal.v1/sessions/${session.id}/events`,
      {
        headers: { accept: "text/event-stream" },
        signal: controllerAbort.signal,
      },
    );
    expect(fresh.status).toBe(200);
    let freshSawSnapshot = false;
    const freshSeen: number[] = [];
    if (fresh.body) {
      const deadline = Date.now() + 500;
      for await (const frame of parseSseStream(fresh.body)) {
        if (frame.data === "") continue;
        const event = JSON.parse(frame.data) as AgentEvent;
        if (event.payload.type === "sessionState") {
          freshSawSnapshot = true;
          break; // snapshot first; nothing sequenced may precede it
        }
        if (typeof event.sequence === "number") freshSeen.push(event.sequence);
        if (Date.now() > deadline) break;
      }
    }
    controllerAbort.abort();
    expect(freshSawSnapshot).toBe(true);
    expect(freshSeen).toEqual([]);
    await session.close();
  }, 15000);

  test("PUT with an explicit empty log ensures the session exists", async () => {
    const client = new AgentClient({ baseUrl });

    // Unknown session + explicit [] → created fresh under the caller's id.
    const chosenId = crypto.randomUUID();
    const created = await client.resumeSession(chosenId, []);
    expect(created.id).toBe(chosenId);
    const outcome = await created.promptAndWait("echo ensured");
    expect(outcome.text).toBe("ensured");

    // Known session + explicit [] → reattach, never truncation: the history
    // survives and a retry of the same ensure-exists PUT is a no-op.
    const again = await client.resumeSession(chosenId, []);
    expect(again.state.lastSequence).toBeGreaterThan(0);
    const counted = await again.promptAndWait("count");
    expect(counted.text).toBe("seen 2 prompts");
    await again.close();

    // Absent events (plain reattach) still refuses unknown sessions.
    await expect(client.resumeSession(crypto.randomUUID())).rejects.toThrow(
      /hydration-insufficient/,
    );
  }, 10000);

  test("events-mode hydration preserves conversational context across a crash", async () => {
    const client = new AgentClient({ baseUrl });
    const session = await client.createSession();
    await session.connect();
    await session.promptAndWait("echo one");
    await session.promptAndWait("echo two");
    const before = await session.promptAndWait("count");
    // count sees its own prompt echo too: two echoes + count = 3.
    expect(before.text).toBe("seen 3 prompts");

    const log = [...session.log];
    const id = session.id;
    session.dispose();

    // Simulate the sandbox dying: the server forgets everything.
    fixture.dropSessionState(id);

    // Reattach without the log fails — the agent is a pure function.
    await expect(client.resumeSession(id)).rejects.toThrow(
      /hydration-insufficient/,
    );

    // Rehydrate from the client-held log and continue the conversation.
    const resumed = await client.resumeSession(id, log);
    resumed.connect();
    const after = await resumed.promptAndWait("count");
    expect(after.text).toBe("seen 4 prompts");
    await resumed.close();
  }, 15000);

  test("auth: missing and invalid bearer tokens get distinct 401 challenges", async () => {
    const missing = await fetch(`${authedUrl}/portal.v1/sessions`, {
      method: "POST",
    });
    expect(missing.status).toBe(401);
    expect(missing.headers.get("www-authenticate")).toBe("Bearer");

    const invalid = await fetch(`${authedUrl}/portal.v1/sessions`, {
      method: "POST",
      headers: { authorization: "Bearer wrong" },
    });
    expect(invalid.status).toBe(401);
    expect(invalid.headers.get("www-authenticate")).toContain("invalid_token");

    // The card stays public discovery surface.
    const card = await fetch(`${authedUrl}/portal.v1/`);
    expect(card.status).toBe(200);

    const client = new AgentClient({ baseUrl: authedUrl, bearerToken: TOKEN });
    const session = await client.createSession();
    const outcome = await session.promptAndWait("echo authed");
    expect(outcome.text).toBe("authed");
    await session.close();
  }, 10000);

  test("auth: the card carries `auth` and every 401 names the metadata", async () => {
    const resourceMetadata =
      "https://bank.example/.well-known/oauth-protected-resource/portal.v1";
    const agent = createFixtureAgent({
      bearerToken: TOKEN,
      auth: { required: true, resourceMetadata },
    });
    const cardResponse = await agent.fetch(
      new Request("http://agent.test/portal.v1/"),
    );
    const card = parseAgentCard(
      parseJsonText(await cardResponse.text()) ?? null,
    );
    expect(card?.endpoint.auth).toEqual({
      required: true,
      methods: [{ type: "oauth", resourceMetadata }, { type: "bearer" }],
    });

    const request = (headers: Record<string, string>) =>
      agent.fetch(
        new Request("http://agent.test/portal.v1/sessions", {
          method: "POST",
          headers,
        }),
      );
    const missing = await request({});
    expect(
      parseBearerChallenge(missing.headers.get("www-authenticate") ?? ""),
    ).toEqual({ resource_metadata: resourceMetadata });
    const invalid = await request({ authorization: "Bearer wrong" });
    expect(
      parseBearerChallenge(invalid.headers.get("www-authenticate") ?? ""),
    ).toEqual({ error: "invalid_token", resource_metadata: resourceMetadata });
  });

  test("auth: a quote in the metadata URL is escaped in the challenge", async () => {
    const resourceMetadata = 'https://bank.example/.well-known/"x\\y';
    const agent = createFixtureAgent({
      bearerToken: TOKEN,
      auth: { required: true, resourceMetadata },
    });
    const response = await agent.fetch(
      new Request("http://agent.test/portal.v1/sessions", { method: "POST" }),
    );
    expect(
      parseBearerChallenge(response.headers.get("www-authenticate") ?? ""),
    ).toEqual({ resource_metadata: resourceMetadata });
  });

  test("auth: a server refuses a metadata URL that clients would refuse", () => {
    expect(() =>
      createFixtureAgent({
        auth: { required: false, resourceMetadata: "http://bank.example/m" },
      }),
    ).toThrow("auth.resourceMetadata");
  });

  test("command IDs: a segment that does not decode is 404", async () => {
    const client = new AgentClient({ baseUrl });
    const session = await client.createSession();
    const response = await fetch(
      `${baseUrl}/portal.v1/sessions/${session.id}/commands/%E0%A4%A`,
    );
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({
      error: { code: "command-not-found" },
    });
    // The session check and the method check come first, as for any ID.
    const unknownSession = await fetch(
      `${baseUrl}/portal.v1/sessions/no-such-session/commands/%FF`,
    );
    expect(unknownSession.status).toBe(404);
    expect(await unknownSession.json()).toMatchObject({
      error: { code: "session-not-found" },
    });
    const wrongMethod = await fetch(
      `${baseUrl}/portal.v1/sessions/${session.id}/commands/%FF`,
      { method: "POST", body: "{}" },
    );
    expect(wrongMethod.status).toBe(405);
    await session.close();
  });

  test("events: a segment under the events route is an unknown path, decodable or not", async () => {
    const client = new AgentClient({ baseUrl });
    const session = await client.createSession();
    for (const segment of ["x", "%E0%A4%A", "%FF"]) {
      const response = await fetch(
        `${baseUrl}/portal.v1/sessions/${session.id}/events/${segment}`,
      );
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({
        error: { code: "invalid-request" },
      });
    }
    await session.close();
  });

  test("session IDs: a percent-encoded or invalid segment is 404, never decoded", async () => {
    const client = new AgentClient({ baseUrl });
    const session = await client.createSession();
    expect(isValidSessionId(session.id)).toBe(true);
    // `%30…` would decode to an ID starting with `0`; the server must not
    // read it as that session.
    const encoded = `%${session.id.charCodeAt(0).toString(16)}${session.id.slice(1)}`;
    for (const [method, path] of [
      ["GET", `/sessions/${encoded}/events`],
      ["GET", `/sessions/${encoded}/other`],
      ["POST", `/sessions/${encoded}/commands`],
      ["PUT", `/sessions/${encoded}`],
      ["DELETE", `/sessions/${encoded}`],
      ["PUT", "/sessions/..x"],
    ] as const) {
      const response = await fetch(`${baseUrl}/portal.v1${path}`, {
        method,
        headers: { "content-type": "application/json" },
        body: method === "GET" || method === "DELETE" ? null : "{}",
      });
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({
        error: { code: "session-not-found" },
      });
    }
    await session.close();
  });

  test("multi-device: a second subscriber sees the first client's input echo", async () => {
    const client = new AgentClient({ baseUrl });
    const session = await client.createSession();

    const observer = await client.resumeSession(session.id);
    const seen: AgentEvent[] = [];
    observer.onEvent((event) => seen.push(event));
    await observer.connect(); // resolves once the subscription is attached

    await session.promptAndWait("echo hello from device one");

    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      if (
        seen.some((e) => commandFromEventPayload(e.payload)?.type === "prompt")
      )
        break;
      await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    }
    const promptEcho = seen.find(
      (e) => commandFromEventPayload(e.payload)?.type === "prompt",
    );
    expect(promptEcho).toBeDefined();
    expect(promptEcho?.sender?.kind).toBe("user");

    observer.dispose();
    await session.close();
  }, 10000);

  test("idempotency survives crash + rehydration (ack table rebuilt from log)", async () => {
    const client = new AgentClient({ baseUrl });
    const session = await client.createSession();
    await session.connect();

    // Send a prompt with a known commandId and capture its ack.
    const commandId = crypto.randomUUID();
    const payload = {
      type: "prompt" as const,
      turnId: crypto.randomUUID(),
      content: [{ type: "text" as const, text: "echo persisted" }],
    };
    const originalAck = await session.sendCommand(payload, commandId);
    // Drain until the turn's cascade is fully in the local log. (Client-side
    // state.isStreaming never updates mid-session — sessionState events are
    // only emitted as subscription snapshots — so the cursor is the signal.)
    while (session.lastSequence < originalAck.sequence + 2) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    }

    const log = [...session.log];
    const id = session.id;
    session.dispose();
    fixture.dropSessionState(id);

    // Rehydrate, then retry the SAME command: the ack must replay, not be
    // refused as a duplicate turnId.
    const resumed = await client.resumeSession(id, log);
    const replayedAck = await resumed.sendCommand(payload, commandId);
    expect(replayedAck.sequence).toBe(originalAck.sequence);

    // And a conflicting reuse still conflicts after rehydration.
    await expect(
      resumed.sendCommand(
        { ...payload, content: [{ type: "text", text: "different" }] },
        commandId,
      ),
    ).rejects.toThrow(/idempotency-conflict/);
    await resumed.close();
  }, 15000);

  test("forking: seeded create mints an independent session from a log prefix", async () => {
    const client = new AgentClient({ baseUrl });
    const original = await client.createSession();
    original.connect();
    await original.promptAndWait("echo one");
    await original.promptAndWait("echo two");

    // Fork at the first turn boundary: slice up to the first turnEnd.
    const firstTurnEnd = original.log.find((e) => e.payload.type === "turnEnd");
    expect(firstTurnEnd).toBeDefined();
    const prefix = original.log.filter(
      (e) => (e.sequence ?? 0) <= (firstTurnEnd?.sequence ?? 0),
    );

    const fork = await client.createSession(undefined, prefix);
    expect(fork.id).not.toBe(original.id);
    expect(fork.state.lastSequence).toBe(firstTurnEnd?.sequence ?? 0);
    fork.connect();

    // The fork only remembers the prefix: 1 prompt + its own count = 2.
    const forkCount = await fork.promptAndWait("count");
    expect(forkCount.text).toBe("seen 2 prompts");

    // The original is untouched: 2 prompts + its own count = 3.
    const originalCount = await original.promptAndWait("count");
    expect(originalCount.text).toBe("seen 3 prompts");

    await fork.close();
    await original.close();
  }, 15000);

  test("adoption resumes a turn whose crash predated turnStart (ack-only prefix)", async () => {
    const client = new AgentClient({ baseUrl });
    const donor = await client.createSession();
    donor.connect();
    await donor.promptAndWait("echo revived");

    // Slice to end exactly at the prompt echo — acked, but no turnStart yet.
    const echo = donor.log.find(
      (e) => commandFromEventPayload(e.payload)?.type === "prompt",
    );
    expect(echo).toBeDefined();
    const echoedCommand =
      echo === undefined ? undefined : commandFromEventPayload(echo.payload);
    const openTurnId =
      echoedCommand?.type === "prompt" ? echoedCommand.turnId : "";
    const prefix = donor.log.filter(
      (e) => (e.sequence ?? 0) <= (echo?.sequence ?? 0),
    );
    await donor.close();

    const fork = await client.createSession(undefined, prefix);
    fork.connect();
    await waitForTurnEnd(fork, openTurnId);
    // The missing turnStart was legitimately emitted by the resumed run…
    const starts = fork.log.filter(
      (e) => e.payload.type === "turnStart" && e.payload.turnId === openTurnId,
    );
    expect(starts.length).toBe(1);
    // …and the turn ran to a real completion.
    const turnEnd = fork.log.find(
      (e) => e.payload.type === "turnEnd" && e.payload.turnId === openTurnId,
    );
    expect(
      turnEnd?.payload.type === "turnEnd" && turnEnd.payload.stopReason,
    ).toBe("endTurn");
    await fork.close();
  }, 15000);

  test("seeded create rejects malformed events bodies with 400", async () => {
    const response = await fetch(`${baseUrl}/portal.v1/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ events: null }),
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe("invalid-request");
  }, 10000);

  test("adoption resumes an open turn, failing dangling tool calls", async () => {
    const client = new AgentClient({ baseUrl });
    const donor = await client.createSession();
    donor.connect();
    await donor.promptAndWait("tool weather");

    // Slice mid-turn: everything up to the toolCall inProgress event —
    // the turn is open and the tool call dangles non-terminally.
    const inProgress = donor.log.find(
      (e) => e.payload.type === "toolCall" && e.payload.status === "inProgress",
    );
    expect(inProgress).toBeDefined();
    const danglingId =
      inProgress?.payload.type === "toolCall"
        ? inProgress.payload.toolCallId
        : "";
    const openTurnId =
      inProgress?.payload.type === "toolCall" ? inProgress.payload.turnId : "";
    const prefix = donor.log.filter(
      (e) => (e.sequence ?? 0) <= (inProgress?.sequence ?? 0),
    );
    await donor.close();

    const fork = await client.createSession(undefined, prefix);
    fork.connect();
    await waitForTurnEnd(fork, openTurnId);
    const adopted = fork.log.filter(
      (e) => (e.sequence ?? 0) > (inProgress?.sequence ?? 0),
    );
    const types = adopted.map((e) => e.payload.type);

    // The dangling tool call was closed out with a failed terminal…
    const failedTerminal = adopted.find(
      (e) =>
        e.payload.type === "toolCall" &&
        e.payload.toolCallId === danglingId &&
        e.payload.status === "failed",
    );
    expect(failedTerminal).toBeDefined();
    // …the turn resumed under its original id without a second turnStart…
    expect(types).not.toContain("turnStart");
    const turnEnd = adopted.find(
      (e) => e.payload.type === "turnEnd" && e.payload.turnId === openTurnId,
    );
    expect(
      turnEnd?.payload.type === "turnEnd" && turnEnd.payload.stopReason,
    ).toBe("endTurn");
    // …and the recovery events are ordinary sequenced history.
    for (let i = 1; i < adopted.length; i += 1) {
      expect(adopted[i]?.sequence).toBe((adopted[i - 1]?.sequence ?? 0) + 1);
    }
    await fork.close();
  }, 15000);

  test("prompt() survives a slow subscription attach (no race hang)", async () => {
    // Delay only the /events GET so the command would win the race without
    // the attach-await in prompt(): the cascade would fire with no subscriber
    // and, since fresh subscribes replay no history, never be seen.
    const delayedFetch = stubFetch(
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.includes("/events")) {
          await new Promise((resolveWait) => setTimeout(resolveWait, 200));
        }
        return fetch(input, init);
      },
    );
    const client = new AgentClient({ baseUrl, fetch: delayedFetch });
    const session = await client.createSession();
    const outcome = await session.promptAndWait("echo raced");
    expect(outcome.text).toBe("raced");
    await session.close();
  }, 10000);

  test("abandoned tool calls reach a terminal status before turnEnd", async () => {
    const client = new AgentClient({ baseUrl });
    const session = await client.createSession();
    const events: AgentEvent[] = [];
    const generator = session.prompt("toolcrash");
    let stopReason = "";
    for (;;) {
      const next = await generator.next();
      if (next.done) {
        stopReason = next.value.turnEnd.stopReason;
        break;
      }
      events.push(next.value);
    }
    expect(stopReason).toBe("error");
    const statuses = events
      .filter((e) => e.payload.type === "toolCall")
      .map((e) => (e.payload.type === "toolCall" ? e.payload.status : ""));
    expect(statuses).toEqual(["pending", "inProgress", "failed"]);
    // The terminal event precedes turnEnd in the durable log.
    const durableTypes = session.log.map((e) => e.payload.type);
    expect(durableTypes.indexOf("turnEnd")).toBeGreaterThan(
      durableTypes.lastIndexOf("toolCall"),
    );
    await session.close();
  }, 10000);

  test("SSE heartbeats flow on quiet streams", async () => {
    const hbFixture = createFixtureAgent({ heartbeatMs: 40 });
    const hbServer = Bun.serve({ port: 0, fetch: hbFixture.fetch });
    try {
      const hbUrl = `http://localhost:${hbServer.port}`;
      const client = new AgentClient({ baseUrl: hbUrl });
      const session = await client.createSession();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 300);
      let raw = "";
      try {
        const response = await fetch(
          `${hbUrl}/portal.v1/sessions/${session.id}/events`,
          { signal: controller.signal },
        );
        const reader = response.body?.getReader();
        const decoder = new TextDecoder();
        for (;;) {
          const chunk = await reader?.read();
          if (!chunk || chunk.done) break;
          raw += decoder.decode(chunk.value);
        }
      } catch {
        // aborted by the timer — expected
      } finally {
        clearTimeout(timer);
      }
      expect(raw).toContain(": hb");
      session.dispose();
    } finally {
      hbServer.stop(true);
    }
  }, 10000);

  test("error turns terminate with stopReason error and ErrorInfo", async () => {
    const client = new AgentClient({ baseUrl });
    const session = await client.createSession();
    const outcome = await session.promptAndWait("error");
    expect(outcome.turnEnd.stopReason).toBe("error");
    expect(outcome.turnEnd.error?.message).toContain("fixture asked to fail");
    await session.close();
  }, 10000);

  test("a failed turn reports the usage the brain spent before it failed", async () => {
    const failing = createAgentServer({
      name: "spends-then-fails",
      runTurn: async () => {
        throw new TurnFailedError("model call failed", {
          usage: { inputTokens: 100, outputTokens: 20 },
        });
      },
    });
    const failingServer = Bun.serve({ port: 0, fetch: failing.fetch });
    try {
      const client = new AgentClient({
        baseUrl: `http://localhost:${failingServer.port}`,
      });
      const session = await client.createSession();
      const outcome = await session.promptAndWait("go");
      expect(outcome.turnEnd.stopReason).toBe("error");
      expect(outcome.turnEnd.error?.message).toBe("model call failed");
      expect(outcome.turnEnd.usage).toEqual({
        inputTokens: 100,
        outputTokens: 20,
      });
      await session.close();
    } finally {
      failingServer.stop(true);
    }
  }, 10000);
});

// HTML snippets are inert display content: an agent returns an `html` content
// block (inline markup or a by-reference `url`), a client renders it in a
// sandboxed, SCRIPT-LESS iframe, and it lands in the durable log like any
// message content. There is no interaction back-channel — users reply by
// prompting, so a "move" is ordinary prompt text.
describe("portal.v1 html snippets", () => {
  const boardAgent = createAgentServer({
    name: "board",
    runTurn: async (ctx) => {
      ctx.message().end([
        textBlock('Your move — reply with e.g. "e2e4".'),
        htmlBlock("<div class='board'>board</div>", {
          title: "Board",
          height: 400,
        }),
      ]);
    },
  });
  const server = Bun.serve({ port: 0, fetch: boardAgent.fetch });
  afterAll(() => server.stop(true));

  test("an html block rides messageEnd content and is durable in the log", async () => {
    const client = new AgentClient({
      baseUrl: `http://localhost:${server.port}`,
    });
    const session = await client.createSession();
    const outcome = await session.promptAndWait("play");
    expect(outcome.turnEnd.stopReason).toBe("endTurn");

    const messageEnd = session.log.find((e) => e.payload.type === "messageEnd");
    expect(messageEnd?.sequence).toBeGreaterThan(0); // durable, sequenced
    const content =
      messageEnd?.payload.type === "messageEnd"
        ? messageEnd.payload.content
        : [];
    const html = content.find((b) => b.type === "html");
    expect(html).toBeDefined();
    expect(contentText(content)).toContain("Your move"); // canonical text too
    await session.close();
  }, 10000);

  test("a by-reference (url) block carries only the reference", async () => {
    const refAgent = createAgentServer({
      name: "board-ref",
      runTurn: async (ctx) => {
        ctx.message().end([
          htmlRefBlock("https://snippets.example/s/deadbeef", {
            sha256: "deadbeef",
          }),
        ]);
      },
    });
    const refServer = Bun.serve({ port: 0, fetch: refAgent.fetch });
    try {
      const client = new AgentClient({
        baseUrl: `http://localhost:${refServer.port}`,
      });
      const session = await client.createSession();
      await session.promptAndWait("go");
      const messageEnd = session.log.find(
        (e) => e.payload.type === "messageEnd",
      );
      const content =
        messageEnd?.payload.type === "messageEnd"
          ? messageEnd.payload.content
          : [];
      const block = content.find((b) => b.type === "html") as
        | { url?: string; html?: string }
        | undefined;
      expect(block?.url).toBe("https://snippets.example/s/deadbeef");
      expect(block?.html).toBeUndefined();
      await session.close();
    } finally {
      refServer.stop(true);
    }
  }, 10000);
});

describe("portal.v1 reasoning traces", () => {
  /** The durable log of one fresh session after one prompt. */
  async function logAfter(prompt: string): Promise<AgentEvent[]> {
    const client = new AgentClient({ baseUrl });
    const session = await client.createSession();
    await session.connect();
    await session.promptAndWait(prompt);
    const log = [...session.log];
    await session.close();
    return log;
  }

  test("a think prompt records a durable thinkingEnd immediately before its messageEnd", async () => {
    const log = await logAfter("think");
    const at = log.findIndex((e) => e.payload.type === "thinkingEnd");
    expect(at).toBeGreaterThan(0);
    const thinkingEnd = log[at];
    const messageEnd = log[at + 1];
    if (
      thinkingEnd?.payload.type !== "thinkingEnd" ||
      messageEnd?.payload.type !== "messageEnd"
    ) {
      throw new Error("thinkingEnd is not directly followed by messageEnd");
    }
    expect(thinkingEnd.payload.text).toBe(
      "fixture reasoning step 1; fixture reasoning step 2",
    );
    expect(messageEnd.payload.messageId).toBe(thinkingEnd.payload.messageId);
    expect(messageEnd.sequence).toBe((thinkingEnd.sequence ?? 0) + 1);
    expect(contentText(messageEnd.payload.content)).toBe(
      "thinking scenario complete",
    );
    // The client log is durable-only: the deltas never became facts.
    expect(log.some((e) => e.payload.type === "thinkingDelta")).toBe(false);
  });

  test("a message without reasoning has no thinkingEnd", async () => {
    const log = await logAfter("echo plain");
    expect(log.some((e) => e.payload.type === "thinkingEnd")).toBe(false);
  });

  test("a cancelled turn still records the reasoning it had", async () => {
    const agent = createAgentServer({
      name: "half-a-thought",
      runTurn: async (ctx) => {
        const message = ctx.message();
        message.thinking("half a thought");
        await new Promise<void>((resolve) => {
          ctx.signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return undefined;
      },
    });
    const server = Bun.serve({ port: 0, fetch: agent.fetch });
    try {
      const client = new AgentClient({
        baseUrl: `http://localhost:${server.port}`,
      });
      const session = await client.createSession();
      await session.connect();
      const turnId = crypto.randomUUID();
      const generator = session.prompt("go", { turnId });
      await generator.next();
      await session.cancel(turnId);
      for (;;) {
        const next = await generator.next();
        if (next.done) break;
      }
      const types = session.log.map((e) => e.payload.type);
      expect(types).toEqual([
        "echoCommand",
        "turnStart",
        "messageStart",
        "echoCommand",
        "thinkingEnd",
        "messageEnd",
        "turnEnd",
      ]);
      const trace = session.log.find((e) => e.payload.type === "thinkingEnd");
      expect(
        trace?.payload.type === "thinkingEnd" ? trace.payload.text : undefined,
      ).toBe("half a thought");
      await session.close();
    } finally {
      server.stop(true);
    }
  }, 15000);
});

describe("portal.v1 adopted high-water mark", () => {
  /** One complete echo turn, sequences 1..5, for a session id of the caller's choosing. */
  function completeTurnLog(sessionId: string): AgentEvent[] {
    const turnId = "turn-1";
    const messageId = "message-1";
    return [
      {
        sessionId,
        sequence: 1,
        commandId: "command-1",
        sender: { kind: "user" },
        payload: {
          type: "echoCommand",
          command: { type: "prompt", turnId, content: [textBlock("echo one")] },
        },
      },
      { sessionId, sequence: 2, payload: { type: "turnStart", turnId } },
      {
        sessionId,
        sequence: 3,
        payload: { type: "messageStart", turnId, messageId },
      },
      {
        sessionId,
        sequence: 4,
        payload: {
          type: "messageEnd",
          turnId,
          messageId,
          content: [textBlock("one")],
        },
      },
      {
        sessionId,
        sequence: 5,
        payload: { type: "turnEnd", turnId, stopReason: "endTurn" },
      },
    ];
  }

  /** Reads a JSON body as a wire value, the way the SDK does. */
  async function wireBody(response: Response): Promise<JsonValue> {
    return parseJsonText(await response.text()) ?? null;
  }

  /** PUTs a log with the given mark and returns the response. */
  function hydrate(id: string, body: HydrateSessionRequest): Promise<Response> {
    return fetch(`${baseUrl}/portal.v1/sessions/${id}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  test("a lastSequence above the log's last event becomes the counter", async () => {
    const id = crypto.randomUUID();
    const response = await hydrate(id, {
      events: completeTurnLog(id),
      lastSequence: 9,
    });
    expect(response.status).toBe(200);
    expect(parseSessionState(await wireBody(response))?.lastSequence).toBe(9);

    // The next accepted command is echoed at 10: the ack IS the proof.
    const prompt = await fetch(`${baseUrl}/portal.v1/sessions/${id}/commands`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        commandId: crypto.randomUUID(),
        payload: {
          type: "prompt",
          turnId: "turn-2",
          content: [textBlock("echo two")],
        },
      }),
    });
    expect(prompt.status).toBe(200);
    expect(parseCommandAck(await wireBody(prompt))?.sequence).toBe(10);
  });

  test("a lastSequence at or below the log's last event changes nothing", async () => {
    const id = crypto.randomUUID();
    const response = await hydrate(id, {
      events: completeTurnLog(id),
      lastSequence: 1,
    });
    expect(response.status).toBe(200);
    expect(parseSessionState(await wireBody(response))?.lastSequence).toBe(5);
  });

  test("a seeded create adopts the mark the same way", async () => {
    const response = await fetch(`${baseUrl}/portal.v1/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        events: completeTurnLog("donor"),
        lastSequence: 9,
      }),
    });
    expect(response.status).toBe(201);
    expect(parseSessionState(await wireBody(response))?.lastSequence).toBe(9);
  });

  test("a malformed lastSequence is refused as an invalid request", async () => {
    const id = crypto.randomUUID();
    // A negative mark cannot be typed, so the body is built as raw JSON.
    const response = await fetch(`${baseUrl}/portal.v1/sessions/${id}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ events: completeTurnLog(id), lastSequence: -1 }),
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("invalid-request");
  });
});

test("checkpoint restart forgets covered commands, refuses their retries, and rejects unsupported opaque state", async () => {
  let state: import("./engine-checkpoint.ts").EngineCheckpointState | undefined;
  let allowRestore = true;
  let restored = 0;
  const agent = createAgentServer({
    name: "checkpoint-test",
    restoreCheckpoint: (checkpoint, context) => {
      if (
        !allowRestore ||
        state === undefined ||
        checkpoint.data !== "harness-state" ||
        context.isFork
      )
        throw new Error("unsupported state");
      restored += 1;
      return state;
    },
    runTurn: async (ctx) => {
      if (contentText(ctx.prompt) === "compact") {
        const boundary = ctx.history.findLast(
          (event) => event.payload.type === "turnEnd",
        )?.sequence;
        if (boundary === undefined) throw new Error("missing boundary");
        const capture = ctx.captureCheckpoint(boundary);
        expect(capture.previousCheckpointDigest).toBeUndefined();
        const secondCapture = ctx.captureCheckpoint(boundary);
        state = capture.engineState;
        const candidate = {
          checkpointId: "cp",
          summary: "First turn completed.",
          data: "harness-state",
        };
        expect(() =>
          ctx.appendCheckpoint(
            { ...capture },
            { ...candidate, checkpointId: "forged" },
          ),
        ).toThrow("stale");
        const event = ctx.appendCheckpoint(capture, candidate);
        expect(ctx.appendCheckpoint(capture, candidate).sequence).toBe(
          event.sequence,
        );
        expect(() =>
          ctx.appendCheckpoint(secondCapture, {
            ...candidate,
            checkpointId: "stale",
          }),
        ).toThrow("stale");
        expect(() =>
          ctx.appendCheckpoint(capture, { ...candidate, data: "changed" }),
        ).toThrow("conflict");
      }
      ctx.message().end([textBlock("done")]);
      return undefined;
    },
  });
  const http = Bun.serve({ port: 0, fetch: agent.fetch });
  try {
    const client = new AgentClient({
      baseUrl: `http://localhost:${http.port}`,
    });
    const session = await client.createSession();
    await session.connect();
    const payload = {
      type: "prompt" as const,
      turnId: "first",
      content: [textBlock("first")],
    };
    const ack = await session.sendCommand(payload, "first-command");
    await waitForTurnEnd(session, "first");
    await session.promptAndWait("compact");
    const log = [...session.log];
    const checkpoint = log.find((event) => event.payload.type === "checkpoint");
    expect(checkpoint).toBeDefined();
    session.dispose();
    agent.dropSessionState(session.id);
    const resumed = await client.resumeSession(session.id, log);
    expect(restored).toBe(1);
    // The checkpoint covers the first command, so the restored engine no
    // longer holds its ack. A retry is refused and never runs again.
    expect(ack.commandId).toBe("first-command");
    await expect(
      resumed.sendCommand(payload, "first-command"),
    ).rejects.toMatchObject({ code: "command-expired" });
    await expect(resumed.commandStatus("first-command")).rejects.toMatchObject({
      code: "command-expired",
    });
    resumed.dispose();
    agent.dropSessionState(session.id);
    allowRestore = false;
    await expect(client.resumeSession(session.id, log)).rejects.toThrow(
      "checkpoint restoration failed",
    );
  } finally {
    http.stop(true);
  }
}, 15000);

test("a turn open between the covered boundary and the checkpoint survives restart", async () => {
  // The TDD critical case: turn B's echo and turnStart land after turn A's
  // boundary but before the checkpoint record that covers only A. A restart
  // must keep B's original ack, resume B (not A) with B's own prompt, and
  // treat the checkpoint as bookkeeping rather than an execution input.
  let state: import("./engine-checkpoint.ts").EngineCheckpointState | undefined;
  const runs: { turnId: string; prompt: string }[] = [];
  const agent = createAgentServer({
    name: "checkpoint-open-turn-test",
    restoreCheckpoint: (checkpoint, context) => {
      if (
        state === undefined ||
        checkpoint.data !== "harness-state" ||
        context.isFork
      )
        throw new Error("unsupported state");
      return state;
    },
    runTurn: async (ctx) => {
      runs.push({ turnId: ctx.turnId, prompt: contentText(ctx.prompt) });
      if (contentText(ctx.prompt) !== "hold") {
        ctx.message().end([textBlock("done")]);
        return undefined;
      }
      // Compact once, covering only the completed turn, then stay open until
      // cancelled — a restart in this window is the case under test.
      const alreadyCompacted = ctx.history.some(
        (event) => event.payload.type === "checkpoint",
      );
      if (!alreadyCompacted) {
        const boundary = ctx.history.findLast(
          (event) => event.payload.type === "turnEnd",
        )?.sequence;
        if (boundary === undefined) throw new Error("missing boundary");
        const capture = ctx.captureCheckpoint(boundary);
        state = capture.engineState;
        ctx.appendCheckpoint(capture, {
          checkpointId: "cp",
          summary: "First turn completed.",
          data: "harness-state",
        });
      }
      await new Promise<void>((resolve) => {
        if (ctx.signal.aborted) resolve();
        else ctx.signal.addEventListener("abort", () => resolve());
      });
      return undefined;
    },
  });
  const http = Bun.serve({ port: 0, fetch: agent.fetch });
  try {
    const client = new AgentClient({
      baseUrl: `http://localhost:${http.port}`,
    });
    const session = await client.createSession();
    await session.connect();
    const first = {
      type: "prompt" as const,
      turnId: "first",
      content: [textBlock("first")],
    };
    const firstAck = await session.sendCommand(first, "first-command");
    await waitForTurnEnd(session, "first");
    const second = {
      type: "prompt" as const,
      turnId: "second",
      content: [textBlock("hold")],
    };
    const secondAck = await session.sendCommand(second, "second-command");
    const deadline = Date.now() + 5000;
    while (
      !session.log.some((event) => event.payload.type === "checkpoint") &&
      Date.now() < deadline
    ) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 25));
    }
    const log = [...session.log];
    const types = log.map((event) => event.payload.type);
    // Turn B is open and its echo + turnStart precede the checkpoint.
    expect(types.at(-1)).toBe("checkpoint");
    expect(types.filter((type) => type === "turnStart")).toHaveLength(2);
    expect(types.filter((type) => type === "turnEnd")).toHaveLength(1);
    const checkpoint = log.at(-1);
    expect(
      checkpoint?.payload.type === "checkpoint" &&
        checkpoint.payload.throughSequence,
    ).toBeLessThan(secondAck.sequence);
    session.dispose();
    agent.dropSessionState(session.id);

    const resumed = await client.resumeSession(session.id, log);
    await resumed.connect();
    // (a) B's ack survives the restart from the tail, and a retry replays it
    // without a new echo. The covered command is behind the floor, so its
    // retry is refused and never runs again.
    expect(firstAck.commandId).toBe("first-command");
    await expect(
      resumed.sendCommand(first, "first-command"),
    ).rejects.toMatchObject({ code: "command-expired" });
    expect(await resumed.sendCommand(second, "second-command")).toEqual(
      secondAck,
    );
    // (b) The engine's open turn is B: its cancel is accepted and ends it.
    const cancelAck = await resumed.cancel("second");
    expect(cancelAck.sequence).toBeGreaterThan(checkpoint?.sequence ?? 0);
    await waitForTurnEnd(resumed, "second");
    const adopted = resumed.log.filter(
      (event) => (event.sequence ?? 0) > (checkpoint?.sequence ?? 0),
    );
    const adoptedTypes = adopted.map((event) => event.payload.type);
    expect(adoptedTypes).not.toContain("turnStart");
    expect(
      adopted.filter((event) => event.payload.type === "echoCommand"),
    ).toHaveLength(1);
    const turnEnd = adopted.find(
      (event) =>
        event.payload.type === "turnEnd" && event.payload.turnId === "second",
    );
    expect(
      turnEnd?.payload.type === "turnEnd" && turnEnd.payload.stopReason,
    ).toBe("cancelled");
    // (c) Only B resumed, with B's own prompt; the checkpoint started nothing
    // and turn A never ran again.
    expect(runs.map((run) => [run.turnId, run.prompt])).toEqual([
      ["first", "first"],
      ["second", "hold"],
      ["second", "hold"],
    ]);
    await resumed.close();
  } finally {
    http.stop(true);
  }
}, 15000);

test("explicit full-history fallback reports the choice and preserves old acknowledgements", async () => {
  const agent = createAgentServer({
    name: "fallback-test",
    checkpointFallback: "fullHistory",
    runTurn: async () => undefined,
  });
  const http = Bun.serve({ port: 0, fetch: agent.fetch });
  try {
    const client = new AgentClient({
      baseUrl: `http://localhost:${http.port}`,
    });
    const command = {
      type: "prompt" as const,
      turnId: "t",
      content: [textBlock("work")],
    };
    const log: AgentEvent[] = [
      {
        sessionId: "s",
        sequence: 1,
        commandId: "c",
        payload: { type: "echoCommand", command },
      },
      {
        sessionId: "s",
        sequence: 2,
        payload: { type: "turnEnd", turnId: "t", stopReason: "endTurn" },
      },
      {
        sessionId: "s",
        sequence: 3,
        payload: {
          type: "checkpoint",
          checkpointId: "cp",
          throughSequence: 2,
          summary: "done",
          data: "unsupported",
        },
      },
    ];
    const resumed = await client.resumeSession("s", log);
    expect(await resumed.sendCommand(command, "c")).toEqual({
      commandId: "c",
      sequence: 1,
    });
    const controller = new AbortController();
    const response = await fetch(
      `http://localhost:${http.port}/portal.v1/sessions/s/events?after=3`,
      { signal: controller.signal },
    );
    if (response.body === null) throw new Error("missing event stream");
    const frames = parseSseStream(response.body);
    let data = "";
    for await (const frame of frames) {
      if (frame.data.includes("checkpoint-fallback")) {
        data = frame.data;
        break;
      }
    }
    expect(data).toContain("checkpoint-fallback");
    controller.abort();
    await frames.return();
    resumed.dispose();
  } finally {
    http.stop(true);
  }
}, 15000);

test("checkpoint hydration rejects a prefix that has not completed its turn", async () => {
  const agent = createAgentServer({
    name: "checkpoint-boundary-test",
    restoreCheckpoint: () => ({ commands: [], usedTurnIds: ["t"] }),
    runTurn: async () => undefined,
  });
  const events: AgentEvent[] = [
    {
      sessionId: "s",
      sequence: 1,
      commandId: "c",
      payload: {
        type: "echoCommand",
        command: {
          type: "prompt",
          turnId: "t",
          content: [textBlock("unfinished")],
        },
      },
    },
    {
      sessionId: "s",
      sequence: 2,
      payload: { type: "turnStart", turnId: "t" },
    },
    {
      sessionId: "s",
      sequence: 3,
      payload: {
        type: "checkpoint",
        checkpointId: "cp",
        throughSequence: 2,
        summary: "Unfinished work",
        data: "state",
      },
    },
  ];
  const response = await agent.fetch(
    new Request("http://local/portal.v1/sessions/s", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ events }),
    }),
  );
  expect(response.status).toBe(409);
  expect(await response.text()).toContain("checkpoint restoration failed");
});
