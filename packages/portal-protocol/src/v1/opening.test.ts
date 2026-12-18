// The opening turn: an agent that speaks first. Real HTTP server, real client.

import { expect, test } from "bun:test";
import { commandFromEventPayload } from "./checkpoint.ts";
import { AgentClient } from "./client.ts";
import { createAgentServer, OPENING_TURN_ID } from "./server.ts";
import { contentText } from "./types.ts";

/** Runs `run` against an agent that greets, or not when `openingPrompt` is unset. */
async function withAgent(
  openingPrompt: string | undefined,
  run: (client: AgentClient, turns: string[]) => Promise<void>,
): Promise<void> {
  const turns: string[] = [];
  const agent = createAgentServer({
    name: "greeter",
    openingPrompt,
    async runTurn(ctx) {
      turns.push(ctx.turnId);
      const message = ctx.message();
      message.text(
        ctx.turnId === OPENING_TURN_ID
          ? "Hello first."
          : `You said ${contentText(ctx.prompt)}.`,
      );
      message.end();
      return undefined;
    },
  });
  const server = Bun.serve({ port: 0, fetch: agent.fetch });
  try {
    await run(
      new AgentClient({ baseUrl: `http://localhost:${server.port}` }),
      turns,
    );
  } finally {
    await server.stop(true);
  }
}

/** Polls until `predicate` holds. */
async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("opening event timeout");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("a fresh session opens with one system-sent turn under the fixed IDs", async () => {
  await withAgent("Greet the user.", async (client, turns) => {
    const session = await client.createSession();
    await session.connect();
    await waitFor(() => session.log.some((e) => e.payload.type === "turnEnd"));
    const echo = session.log[0];
    expect(echo?.commandId).toBe(OPENING_TURN_ID);
    expect(echo?.sender).toEqual({ kind: "system", handle: "runtime" });
    expect(echo && commandFromEventPayload(echo.payload)).toMatchObject({
      type: "prompt",
      turnId: OPENING_TURN_ID,
    });
    expect(session.log.map((e) => e.payload.type)).toEqual([
      "echoCommand",
      "turnStart",
      "messageStart",
      "messageEnd",
      "turnEnd",
    ]);
    expect(await session.commandStatus(OPENING_TURN_ID)).toMatchObject({
      sequence: 1,
    });
    // The user's own prompt is an ordinary second turn.
    const reply = await session.promptAndWait("hi");
    expect(reply.text).toBe("You said hi.");
    expect(turns).toEqual([OPENING_TURN_ID, reply.turnEnd.turnId]);
    session.dispose();
  });
});

test("no opening without the option, for a suppressed creation, or for adopted history", async () => {
  await withAgent(undefined, async (client, turns) => {
    const session = await client.createSession();
    await session.connect();
    await session.promptAndWait("hi");
    expect(turns).toHaveLength(1);
    session.dispose();
  });
  await withAgent("Greet the user.", async (client, turns) => {
    // An explicit empty log creates the session; the host asked for silence.
    const quiet = await client.resumeSession(crypto.randomUUID(), [], {
      suppressOpening: true,
    });
    await quiet.connect();
    await quiet.promptAndWait("hi");
    expect(turns).toHaveLength(1);
    // The same creation without the flag does open.
    const loud = await client.resumeSession(crypto.randomUUID(), []);
    await loud.connect();
    await waitFor(() => loud.log.some((e) => e.payload.type === "turnEnd"));
    expect(turns).toContain(OPENING_TURN_ID);
    // A session that adopts history (a resume or a fork) never opens again.
    const before = turns.length;
    const fork = await client.createSession(undefined, [...loud.log]);
    await fork.connect();
    await fork.promptAndWait("again");
    expect(turns.slice(before).filter((id) => id === OPENING_TURN_ID)).toEqual(
      [],
    );
    quiet.dispose();
    loud.dispose();
    fork.dispose();
  });
});
