// Blocks (Portal.md, "Blocks"): a blocked call, the recheck command, the
// server's unblock, and open blocks that survive hydration and a cut seed.
// Real HTTP server, real client.

import { expect, test } from "bun:test";
import { AgentClient, type AgentSession } from "./client.ts";
import {
  encodeCheckpointData,
  parseEngineCheckpointState,
} from "./engine-checkpoint.ts";
import { newTimeOrderedId, newTurnId } from "./ids.ts";
import {
  type AgentServer,
  createAgentServer,
  type RecheckContext,
} from "./server.ts";
import { type AgentEvent, contentText, textBlock } from "./types.ts";

/** An agent whose prompts drive the cases: `send` blocks a call on `b1`,
 * `wait` opens a block of no call, `hold` and `hold-briefly` block a call
 * and wait for its recheck in the turn (5 s or 20 ms) before they close the
 * block, `compact` checkpoints the last completed turn, and anything else
 * answers in text. */
function blockingAgent(rechecks: RecheckContext[]): AgentServer {
  const agent: AgentServer = createAgentServer({
    name: "blocks-test",
    capabilities: ["blocks"],
    onRecheck: (ctx) => {
      rechecks.push(ctx);
    },
    runTurn: async (ctx) => {
      const text = contentText(ctx.prompt);
      if (text === "send") {
        const call = ctx.toolCall("send_mail", { to: "ana" });
        call.block("b1", "approval", { approvalId: "b1" });
        return undefined;
      }
      if (text === "hold" || text === "hold-briefly") {
        const blockId = text === "hold" ? "b3" : "b4";
        const call = ctx.toolCall("send_mail", { to: "ana" });
        call.block(blockId, "approval", { approvalId: blockId });
        const rechecked = await ctx.waitForRecheck(
          blockId,
          text === "hold" ? 5000 : 20,
        );
        ctx.unblock(blockId, rechecked ? "completed" : "expired", {
          output: { text: rechecked ? "sent" : "no decision" },
          isError: !rechecked,
        });
        ctx.message().end([textBlock("done")]);
        return undefined;
      }
      if (text === "wait") {
        ctx.block("b2", "payment");
        return undefined;
      }
      if (text === "background") {
        // Background work opens a block of no turn while this turn runs.
        agent.block(ctx.sessionId, { blockId: "s2", kind: "approval" });
      }
      if (text === "compact") {
        const boundary = ctx.history.findLast(
          (event) => event.payload.type === "turnEnd",
        )?.sequence;
        if (boundary === undefined) throw new Error("missing boundary");
        const capture = ctx.captureCheckpoint(boundary);
        ctx.appendCheckpoint(capture, {
          checkpointId: newTimeOrderedId(),
          summary: "A mail waits for approval.",
          data: encodeCheckpointData(capture),
        });
      }
      ctx.message().end([textBlock("done")]);
      return undefined;
    },
  });
  return agent;
}

/** Serves one agent for the length of `run`. */
async function serve(
  agent: AgentServer,
  run: (client: AgentClient) => Promise<void>,
): Promise<void> {
  const http = Bun.serve({ port: 0, fetch: agent.fetch });
  try {
    await run(new AgentClient({ baseUrl: `http://localhost:${http.port}` }));
  } finally {
    await http.stop(true);
  }
}

/** Polls until `predicate` holds. */
async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("blocks test timeout");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Sends one prompt and waits for its `turnEnd`. */
async function prompt(
  session: AgentSession,
  text: string,
): Promise<AgentEvent> {
  const turnId = newTurnId();
  await session.sendCommand({
    type: "prompt",
    turnId,
    content: [textBlock(text)],
  });
  let end: AgentEvent | undefined;
  await waitFor(() => {
    end = session.log.find(
      (e) => e.payload.type === "turnEnd" && e.payload.turnId === turnId,
    );
    return end !== undefined;
  });
  if (end === undefined) throw new Error("no turnEnd");
  return end;
}

/** The events after the newest checkpoint's boundary. */
function cut(log: readonly AgentEvent[]): AgentEvent[] {
  const newest = log.findLast((event) => event.payload.type === "checkpoint");
  const through =
    newest?.payload.type === "checkpoint" ? newest.payload.throughSequence : 0;
  return log.filter((event) => (event.sequence ?? 0) > through);
}

test("a blocked call ends its turn blocked, and recheck reaches the hook once", async () => {
  const rechecks: RecheckContext[] = [];
  const agent = blockingAgent(rechecks);
  await serve(agent, async (client) => {
    expect((await client.card()).agent.features).toContain("blocks");
    const session = await client.createSession();
    await session.connect();
    const end = await prompt(session, "send");
    expect(end.payload).toMatchObject({ stopReason: "blocked" });
    expect(session.log.map((e) => e.payload.type)).toEqual([
      "echoCommand",
      "turnStart",
      "toolCall",
      "blocked",
      "turnEnd",
    ]);
    const call = session.log[2]?.payload;
    expect(session.log[3]?.payload).toEqual({
      type: "blocked",
      blockId: "b1",
      kind: "approval",
      turnId: call?.type === "toolCall" ? call.turnId : "",
      toolCallId: call?.type === "toolCall" ? call.toolCallId : "",
      toolName: "send_mail",
      payload: { approvalId: "b1" },
    });
    expect(agent.openBlocks(session.id)).toMatchObject([
      { blockId: "b1", kind: "approval", toolName: "send_mail" },
    ]);

    await expect(session.recheck("nope")).rejects.toMatchObject({
      status: 409,
      code: "unknown-block",
    });
    const ack = await session.sendCommand(
      { type: "recheck", blockId: "b1" },
      "recheck-1",
    );
    const replay = await session.sendCommand(
      { type: "recheck", blockId: "b1" },
      "recheck-1",
    );
    expect(replay).toEqual(ack);
    await waitFor(() => rechecks.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(rechecks).toHaveLength(1);
    expect(rechecks[0]).toMatchObject({
      sessionId: session.id,
      commandId: "recheck-1",
      block: { blockId: "b1", toolName: "send_mail" },
    });

    const unblocked = agent.unblock(session.id, {
      blockId: "b1",
      outcome: "completed",
      result: { output: { text: "sent" } },
    });
    expect(unblocked.payload).toEqual({
      type: "unblocked",
      blockId: "b1",
      kind: "approval",
      outcome: "completed",
      toolCallId: call?.type === "toolCall" ? call.toolCallId : "",
      toolName: "send_mail",
      result: { output: { text: "sent" } },
    });
    expect(agent.openBlocks(session.id)).toEqual([]);
    expect(() =>
      agent.unblock(session.id, { blockId: "b1", outcome: "completed" }),
    ).toThrow("no open block b1");
    await expect(session.recheck("b1")).rejects.toMatchObject({
      code: "unknown-block",
    });
    session.dispose();
  });
});

test("a block of no call keeps the stop reason, and a block id is used once", async () => {
  const agent = blockingAgent([]);
  await serve(agent, async (client) => {
    const session = await client.createSession();
    await session.connect();
    expect((await prompt(session, "wait")).payload).toMatchObject({
      stopReason: "endTurn",
    });
    expect(agent.openBlocks(session.id)).toEqual([
      {
        blockId: "b2",
        kind: "payment",
        turnId: expect.any(String),
      },
    ]);
    agent.unblock(session.id, { blockId: "b2", outcome: "denied" });
    const again = await prompt(session, "wait");
    expect(again.payload).toMatchObject({ stopReason: "error" });
    expect(
      session.log.filter((e) => e.payload.type === "blocked"),
    ).toHaveLength(1);
    session.dispose();
  });
});

test("an open block survives a full hydration and a cut seed", async () => {
  const rechecks: RecheckContext[] = [];
  const agent = blockingAgent(rechecks);
  await serve(agent, async (client) => {
    const session = await client.createSession();
    await session.connect();
    await prompt(session, "send");
    await prompt(session, "compact");
    const log = [...session.log];
    session.dispose();
    const checkpoint = log.find((e) => e.payload.type === "checkpoint");
    expect(checkpoint?.payload.type).toBe("checkpoint");

    const full = await client.resumeSession(session.id, log);
    expect(agent.openBlocks(full.id)).toMatchObject([
      { blockId: "b1", toolName: "send_mail" },
    ]);
    full.dispose();

    const resumed = await client.resumeSession(session.id, cut(log), {
      coveredPrefix: "omitted",
    });
    expect(cut(log).some((e) => e.payload.type === "blocked")).toBe(false);
    expect(agent.openBlocks(resumed.id)).toMatchObject([
      { blockId: "b1", kind: "approval", toolName: "send_mail" },
    ]);
    await resumed.recheck("b1");
    await waitFor(() => rechecks.length === 1);
    agent.unblock(resumed.id, { blockId: "b1", outcome: "expired" });
    resumed.dispose();
  });
});

test("checkpoint state keeps valid open blocks and refuses malformed ones", () => {
  const block = {
    blockId: "b1",
    kind: "approval",
    toolCallId: "k1",
    toolName: "send_mail",
    payload: { approvalId: "b1" },
  };
  expect(
    parseEngineCheckpointState(
      { idFloor: 0, pendingRejections: [], openBlocks: [block] },
      4,
    )?.openBlocks,
  ).toEqual([block]);
  for (const openBlocks of [
    {},
    [{ kind: "approval" }],
    [{ blockId: "", kind: "approval" }],
    [block, block],
    [{ ...block, payload: [1] }],
    [{ ...block, extra: true }],
  ])
    expect(
      parseEngineCheckpointState(
        { idFloor: 0, pendingRejections: [], openBlocks },
        4,
      ),
    ).toBeUndefined();
});

test("a turn that closes its own block in place ends endTurn, and a recheck wakes it", async () => {
  const rechecks: RecheckContext[] = [];
  const agent = blockingAgent(rechecks);
  await serve(agent, async (client) => {
    const session = await client.createSession();
    await session.connect();
    const turnId = newTurnId();
    await session.sendCommand({
      type: "prompt",
      turnId,
      content: [textBlock("hold")],
    });
    await waitFor(() => agent.openBlocks(session.id).length === 1);
    const started = Date.now();
    await session.recheck("b3");
    await waitFor(() => session.log.some((e) => e.payload.type === "turnEnd"));
    // Woken by the recheck, not by the 5 s wait running out.
    expect(Date.now() - started).toBeLessThan(2000);
    expect(rechecks).toHaveLength(1);
    expect(session.log.map((e) => e.payload.type)).toEqual([
      "echoCommand",
      "turnStart",
      "toolCall",
      "blocked",
      "echoCommand",
      "unblocked",
      "messageStart",
      "messageEnd",
      "turnEnd",
    ]);
    expect(session.log.at(-1)?.payload).toMatchObject({
      turnId,
      stopReason: "endTurn",
    });
    expect(session.log[5]?.payload).toMatchObject({
      blockId: "b3",
      outcome: "completed",
      result: { output: { text: "sent" }, isError: false },
    });

    const end = await prompt(session, "hold-briefly");
    expect(end.payload).toMatchObject({ stopReason: "endTurn" });
    expect(
      session.log.findLast((e) => e.payload.type === "unblocked")?.payload,
    ).toMatchObject({ blockId: "b4", outcome: "expired" });
    expect(agent.openBlocks(session.id)).toEqual([]);
    session.dispose();
  });
});

test("a block of no turn opens, wakes on recheck, closes, and changes no turn's end", async () => {
  const rechecks: RecheckContext[] = [];
  const agent = blockingAgent(rechecks);
  await serve(agent, async (client) => {
    const session = await client.createSession();
    await session.connect();
    const opened = agent.block(session.id, {
      blockId: "s1",
      kind: "approval",
      payload: { approvalId: "a1", card: { title: "Send an email" } },
    });
    expect(opened.payload).toEqual({
      type: "blocked",
      blockId: "s1",
      kind: "approval",
      payload: { approvalId: "a1", card: { title: "Send an email" } },
    });
    expect(opened.sender).toEqual({ kind: "agent" });
    expect(agent.openBlocks(session.id)).toEqual([
      {
        blockId: "s1",
        kind: "approval",
        payload: { approvalId: "a1", card: { title: "Send an email" } },
      },
    ]);
    // A used block ID is refused, open or closed, and writes nothing.
    expect(() =>
      agent.block(session.id, { blockId: "s1", kind: "approval" }),
    ).toThrow("block id s1 was already used");
    expect(() => agent.block(session.id, { blockId: "", kind: "x" })).toThrow(
      "a block needs a blockId and a kind",
    );
    expect(() =>
      agent.block("no-such-session", { blockId: "s9", kind: "x" }),
    ).toThrow();

    // A recheck wakes the wait long before its 10 s run out.
    const started = Date.now();
    const woken = agent.waitForRecheck(session.id, "s1", 10_000);
    await session.recheck("s1");
    expect(await woken).toBe(true);
    expect(Date.now() - started).toBeLessThan(5000);
    await waitFor(() => rechecks.length === 1);
    expect(rechecks[0]?.block).toMatchObject({ blockId: "s1" });
    // With no recheck, the wait ends when its time runs out, or at an abort.
    expect(await agent.waitForRecheck(session.id, "s1", 20)).toBe(false);
    const abort = new AbortController();
    const aborted = agent.waitForRecheck(
      session.id,
      "s1",
      10_000,
      abort.signal,
    );
    abort.abort();
    expect(await aborted).toBe(false);

    // An open block of no turn does not make a turn end `blocked`.
    expect((await prompt(session, "plain")).payload).toMatchObject({
      stopReason: "endTurn",
    });
    // Nor does one that opens during a turn.
    expect((await prompt(session, "background")).payload).toMatchObject({
      stopReason: "endTurn",
    });
    expect(
      session.log.find(
        (e) => e.payload.type === "blocked" && e.payload.blockId === "s2",
      )?.payload,
    ).toEqual({ type: "blocked", blockId: "s2", kind: "approval" });

    agent.unblock(session.id, { blockId: "s1", outcome: "completed" });
    agent.unblock(session.id, { blockId: "s2", outcome: "cancelled" });
    expect(agent.openBlocks(session.id)).toEqual([]);
    await waitFor(() => session.log.at(-1)?.payload.type === "unblocked");
    expect(session.log.at(-1)?.payload).toEqual({
      type: "unblocked",
      blockId: "s2",
      kind: "approval",
      outcome: "cancelled",
    });
    expect(() =>
      agent.block(session.id, { blockId: "s1", kind: "approval" }),
    ).toThrow("block id s1 was already used");
    await expect(session.recheck("s1")).rejects.toMatchObject({
      code: "unknown-block",
    });
    session.dispose();
  });
});
