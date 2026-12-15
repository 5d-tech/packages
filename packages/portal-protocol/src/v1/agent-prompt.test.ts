// A turn the agent starts itself (`promptAsAgent`): real HTTP server, real
// client.

import { expect, test } from "bun:test";
import { commandFromEventPayload } from "./checkpoint.ts";
import { AgentClient } from "./client.ts";
import { createAgentServer } from "./server.ts";
import { type AgentEvent, contentText } from "./types.ts";

/** An agent that answers each prompt with its text, slowly for "slow". */
function echoAgent() {
  return createAgentServer({
    name: "echo",
    async runTurn(ctx) {
      const text = contentText(ctx.prompt);
      if (text === "slow") await new Promise((r) => setTimeout(r, 300));
      const message = ctx.message();
      message.text(`You said ${text}.`);
      message.end();
      return undefined;
    },
  });
}

/** Polls until `predicate` holds. */
async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("an agent's own prompt is a turn with the sender agent", async () => {
  const agent = echoAgent();
  const server = Bun.serve({ port: 0, fetch: agent.fetch });
  try {
    const client = new AgentClient({
      baseUrl: `http://localhost:${server.port}`,
    });
    const session = await client.createSession();
    await session.connect();

    const turnId = agent.promptAsAgent(session.id, [
      { type: "text", text: "continue" },
    ]);
    expect(turnId).toBeString();
    await waitFor(() =>
      session.log.some(
        (e) => e.payload.type === "turnEnd" && e.payload.turnId === turnId,
      ),
    );

    const echo = session.log[0];
    expect(echo?.sender).toEqual({ kind: "agent" });
    expect(echo && commandFromEventPayload(echo.payload)).toMatchObject({
      type: "prompt",
      turnId,
    });
    expect(echo?.commandId).toBeString();
    const ack = await session.commandStatus(echo?.commandId ?? "");
    expect(ack?.sequence).toBe(echo?.sequence);
    await session.close();
  } finally {
    await server.stop(true);
  }
});

test("an agent's own prompt that is not well-formed Unicode throws, and starts no turn", async () => {
  const agent = echoAgent();
  const server = Bun.serve({ port: 0, fetch: agent.fetch });
  try {
    const client = new AgentClient({
      baseUrl: `http://localhost:${server.port}`,
    });
    const session = await client.createSession();
    await session.connect();
    expect(() =>
      agent.promptAsAgent(session.id, [{ type: "text", text: "half \uD83D" }]),
    ).toThrow(TypeError);
    const turnId = agent.promptAsAgent(session.id, [
      { type: "text", text: "whole" },
    ]);
    expect(turnId).toBeString();
    await waitFor(() => session.log.some((e) => e.payload.type === "turnEnd"));
    expect(
      session.log.filter((e) => e.payload.type === "turnStart"),
    ).toHaveLength(1);
    await session.close();
  } finally {
    await server.stop(true);
  }
});

test("an agent's own prompt waits while a turn is active, and for a session it does not hold", async () => {
  const agent = echoAgent();
  const server = Bun.serve({ port: 0, fetch: agent.fetch });
  try {
    const client = new AgentClient({
      baseUrl: `http://localhost:${server.port}`,
    });
    const session = await client.createSession();
    const running = session.promptAndWait("slow");
    await waitFor(() => agent.sessionIds().includes(session.id));
    await new Promise((r) => setTimeout(r, 50));

    expect(
      agent.promptAsAgent(session.id, [{ type: "text", text: "x" }]),
    ).toBeUndefined();
    expect(
      agent.promptAsAgent("no-such-session", [{ type: "text", text: "x" }]),
    ).toBeUndefined();
    await running;
    expect(
      agent.promptAsAgent(session.id, [{ type: "text", text: "now" }]),
    ).toBeString();
    await session.close();
  } finally {
    await server.stop(true);
  }
});

test("a session adopted from its log is reported with that log, and can then take the agent's own prompt", async () => {
  const loaded: { id: string; types: string[] }[] = [];
  const first = echoAgent();
  const firstServer = Bun.serve({ port: 0, fetch: first.fetch });
  let events: AgentEvent[] = [];
  let id = "";
  try {
    const client = new AgentClient({
      baseUrl: `http://localhost:${firstServer.port}`,
    });
    const session = await client.createSession();
    await session.promptAndWait("hello");
    events = [...session.log];
    id = session.id;
  } finally {
    await firstServer.stop(true);
  }

  const second = createAgentServer({
    name: "echo",
    runTurn: async (ctx) => {
      ctx.message().end([{ type: "text", text: "again" }]);
      return undefined;
    },
    onSessionLoaded: (sessionId, history) =>
      loaded.push({ id: sessionId, types: history.map((e) => e.payload.type) }),
  });
  const secondServer = Bun.serve({ port: 0, fetch: second.fetch });
  try {
    const client = new AgentClient({
      baseUrl: `http://localhost:${secondServer.port}`,
    });
    const session = await client.resumeSession(id, events);
    expect(loaded).toEqual([{ id, types: events.map((e) => e.payload.type) }]);
    expect(
      second.promptAsAgent(session.id, [{ type: "text", text: "go on" }]),
    ).toBeString();
    await session.close();
  } finally {
    await secondServer.stop(true);
  }
});
