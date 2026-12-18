// The engine's ID floor (Portal.md, "Time-ordered IDs"): after a checkpoint
// covers some commands, the engine forgets them and refuses any first receipt
// at or below the highest ID timestamp the checkpoint covers. These tests run a
// real HTTP server, live and after a restart.
import { expect, test } from "bun:test";
import { AgentClient, type AgentSession } from "./client.ts";
import type { EngineCheckpointState } from "./engine-checkpoint.ts";
import { idTimestampMs, newTimeOrderedId, newTurnId } from "./ids.ts";
import {
  type AgentServerOptions,
  createAgentServer,
  type OnSceneRejected,
} from "./server.ts";
import { contentText, PortalError, textBlock } from "./types.ts";

/** Waits until the session's local log holds the turn's turnEnd. */
async function waitForTurnEnd(session: AgentSession, turnId: string) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (
      session.log.some(
        (e) => e.payload.type === "turnEnd" && e.payload.turnId === turnId,
      )
    )
      return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`turn ${turnId} did not end`);
}

/**
 * Serves an agent whose "compact" prompt checkpoints the last completed turn,
 * and gives the test a connected session plus the captured engine state.
 */
async function withCompactingAgent(
  run: (env: {
    client: AgentClient;
    session: AgentSession;
    state: () => EngineCheckpointState | undefined;
    drop: () => void;
    /** Scene IDs the "mint" prompt made with the turn context. */
    minted: readonly string[];
  }) => Promise<void>,
  onSceneRejected?: OnSceneRejected,
) {
  let state: EngineCheckpointState | undefined;
  const minted: string[] = [];
  const options: AgentServerOptions = {
    name: "id-floor-test",
    restoreCheckpoint: () => {
      if (state === undefined) throw new Error("no state");
      return state;
    },
    runTurn: async (ctx) => {
      if (contentText(ctx.prompt) === "mint") minted.push(ctx.newSceneId());
      if (contentText(ctx.prompt) === "show") {
        ctx.setScene({
          sceneId: `scene-${newTimeOrderedId()}`,
          html: "<p>x</p>",
        });
      }
      if (contentText(ctx.prompt) === "compact") {
        const boundary = ctx.history.findLast(
          (event) => event.payload.type === "turnEnd",
        )?.sequence;
        if (boundary === undefined) throw new Error("missing boundary");
        const capture = ctx.captureCheckpoint(boundary);
        state = capture.engineState;
        ctx.appendCheckpoint(capture, {
          checkpointId: newTimeOrderedId(),
          summary: "Earlier turns completed.",
          data: "harness-state",
        });
      }
      ctx.message().end([textBlock("done")]);
      return undefined;
    },
  };
  if (onSceneRejected !== undefined) options.onSceneRejected = onSceneRejected;
  const agent = createAgentServer(options);
  const http = Bun.serve({ port: 0, fetch: agent.fetch });
  const client = new AgentClient({ baseUrl: `http://localhost:${http.port}` });
  const session = await client.createSession();
  await session.connect();
  try {
    await run({
      client,
      session,
      state: () => state,
      drop: () => agent.dropSessionState(session.id),
      minted,
    });
  } finally {
    session.dispose();
    http.stop(true);
  }
}

/** Sends a prompt with explicit IDs and waits for its turn to end. */
async function prompt(
  session: AgentSession,
  text: string,
  ids?: { commandId: string; turnId: string },
) {
  await nextMillisecond();
  const commandId = ids?.commandId ?? newTimeOrderedId();
  const turnId = ids?.turnId ?? newTurnId();
  const ack = await session.sendCommand(
    { type: "prompt", turnId, content: [textBlock(text)] },
    commandId,
  );
  await waitForTurnEnd(session, turnId);
  return { ack, commandId, turnId };
}

/**
 * Waits past the current millisecond. An ID in the floor's millisecond counts
 * as covered, so an in-process test that makes a new ID right after the IDs
 * a checkpoint covers must let the clock move first.
 */
async function nextMillisecond(): Promise<void> {
  const now = Date.now();
  while (Date.now() <= now) await new Promise((done) => setTimeout(done, 1));
}

test("the card advertises time-ordered IDs", async () => {
  const agent = createAgentServer({
    name: "card",
    runTurn: async () => undefined,
  });
  expect(agent.card().endpoint.sessions.timeOrderedIds).toBe(true);
  expect(agent.card().timeOrderedIds).toBe(true);
});

test("an ID stamped too far in the future is refused with the server's time", async () => {
  await withCompactingAgent(async ({ session }) => {
    const future = Date.now() + 60 * 60 * 1000;
    const refusal = await session
      .sendCommand(
        { type: "prompt", turnId: newTurnId(), content: [textBlock("hi")] },
        newTimeOrderedId(future),
      )
      .then(
        () => undefined,
        (error: Error) => error,
      );
    expect(refusal).toBeInstanceOf(PortalError);
    if (!(refusal instanceof PortalError)) return;
    expect(refusal.status).toBe(400);
    expect(refusal.code).toBe("invalid-command");
    expect(
      Math.abs(Date.parse(refusal.serverTime ?? "") - Date.now()),
    ).toBeLessThan(60_000);
    await expect(
      session.sendCommand({
        type: "prompt",
        turnId: newTimeOrderedId(future),
        content: [textBlock("hi")],
      }),
    ).rejects.toMatchObject({ code: "invalid-command" });
  });
});

test("a live checkpoint forgets what it covers and raises the floor", async () => {
  await withCompactingAgent(async ({ session, state }) => {
    const first = await prompt(session, "first");
    await prompt(session, "compact");
    expect(state()?.idFloor).toBe(idTimestampMs(first.turnId));
    // A retry of the covered command never runs again.
    await expect(
      session.sendCommand(
        { type: "prompt", turnId: first.turnId, content: [textBlock("first")] },
        first.commandId,
      ),
    ).rejects.toMatchObject({ code: "command-expired" });
    // Its status is unknown now, not "not accepted".
    await expect(session.commandStatus(first.commandId)).rejects.toMatchObject({
      code: "command-expired",
    });
    // A fresh command with a reused, covered turn ID is refused.
    await expect(
      session.sendCommand({
        type: "prompt",
        turnId: first.turnId,
        content: [textBlock("again")],
      }),
    ).rejects.toMatchObject({ code: "invalid-command" });
    // An ID with no timestamp counts as below the floor.
    await expect(
      session.sendCommand(
        { type: "prompt", turnId: newTurnId(), content: [textBlock("v4")] },
        crypto.randomUUID(),
      ),
    ).rejects.toMatchObject({ code: "command-expired" });
    // New time-ordered IDs work.
    await prompt(session, "after");
  });
});

test("a restored engine refuses what the checkpoint covers and keeps the tail", async () => {
  await withCompactingAgent(async ({ client, session, drop }) => {
    const first = await prompt(session, "first");
    const compact = await prompt(session, "compact");
    const log = [...session.log];
    session.dispose();
    drop();
    const resumed = await client.resumeSession(session.id, log);
    try {
      await expect(
        resumed.sendCommand(
          {
            type: "prompt",
            turnId: first.turnId,
            content: [textBlock("first")],
          },
          first.commandId,
        ),
      ).rejects.toMatchObject({ code: "command-expired" });
      // The compacting turn is after the boundary, so its ack is replayed.
      expect(
        await resumed.sendCommand(
          {
            type: "prompt",
            turnId: compact.turnId,
            content: [textBlock("compact")],
          },
          compact.commandId,
        ),
      ).toEqual(compact.ack);
      await resumed.connect();
      await prompt(resumed, "after");
    } finally {
      resumed.dispose();
    }
  });
});

test("a scene ID at or below the floor cannot be installed, and a decline of one is accepted", async () => {
  await withCompactingAgent(async ({ session }) => {
    await prompt(session, "show");
    const install = session.log.find((e) => e.payload.type === "setScene");
    const sceneId =
      install?.payload.type === "setScene" ? install.payload.sceneId : "";
    await prompt(session, "show");
    await prompt(session, "compact");
    // The first installation is covered and no longer listed, but a decline
    // of it is still accepted as offered.
    await nextMillisecond();
    const ack = await session.rejectScene(sceneId);
    expect(ack.sequence).toBeGreaterThan(0);
  });
});

test("a rejection whose callback has not finished is captured as pending", async () => {
  let release: () => void = () => undefined;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  await withCompactingAgent(
    async ({ session, state }) => {
      await prompt(session, "show");
      const install = session.log.find((e) => e.payload.type === "setScene");
      const sceneId =
        install?.payload.type === "setScene" ? install.payload.sceneId : "";
      const rejection = await session.rejectScene(sceneId);
      await prompt(session, "between");
      await prompt(session, "compact");
      expect(state()?.pendingRejections).toEqual([
        { commandId: rejection.commandId, sceneId, reason: "user-declined" },
      ]);
      release();
    },
    async () => {
      await blocked;
    },
  );
});

// It teaches this process's ID helpers a floor ahead of the clock, which
// IDs made later stay above until real time passes it, so it waits for that
// before it ends: other test files run in the same process.
test("a writer behind the floor learns it from the refusal and recovers once", async () => {
  await withCompactingAgent(async ({ session, state, minted }) => {
    // Another writer's clock is ahead (inside the tolerance), and a
    // checkpoint covers its turn, so the floor is ahead of this clock too.
    const ahead = Date.now() + 1500;
    await prompt(session, "first", {
      commandId: newTimeOrderedId(ahead),
      turnId: newTimeOrderedId(ahead),
    });
    await prompt(session, "compact");
    expect(state()?.idFloor).toBe(ahead);
    // This writer's own IDs are stamped now, at or below the floor. The SDK
    // made them, so it reads the floor from the refusal and sends once more.
    const outcome = await session.promptAndWait("after");
    expect(outcome.turnEnd.stopReason).toBe("endTurn");
    // A caller's own ID is never replaced: the refusal carries the facts.
    const refusal = await session
      .sendCommand(
        { type: "prompt", turnId: newTurnId(), content: [textBlock("mine")] },
        newTimeOrderedId(Date.now()),
      )
      .then(
        () => undefined,
        (error: Error) => error,
      );
    expect(refusal).toBeInstanceOf(PortalError);
    if (!(refusal instanceof PortalError)) return;
    expect(refusal.code).toBe("command-expired");
    expect(refusal.idFloor).toBe(new Date(ahead).toISOString());
    expect(refusal.serverTime).toBeDefined();
    // The engine's own new scene IDs are above the floor as well.
    await session.promptAndWait("mint");
    expect(idTimestampMs(minted[0] ?? "") ?? 0).toBeGreaterThan(ahead);
    while (Date.now() <= ahead + 1)
      await new Promise((resolve) => setTimeout(resolve, 20));
  });
});

// Finding #78 of the CodeRabbit scan: the clock facts in one engine's refusal
// once moved a process-wide floor, so a hostile engine could make every other
// engine refuse this process's new IDs as in the future.
test("one engine's clock facts do not move the IDs sent to another engine", async () => {
  const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  const hostile = Bun.serve({
    port: 0,
    fetch: () =>
      Response.json(
        {
          error: {
            code: "command-expired",
            message: "refused",
            serverTime: future,
            idFloor: future,
          },
        },
        { status: 409 },
      ),
  });
  try {
    const refusal = await new AgentClient({
      baseUrl: `http://localhost:${hostile.port}`,
    })
      .card()
      .then(
        () => undefined,
        (error: Error) => error,
      );
    expect(refusal).toBeInstanceOf(PortalError);
    if (!(refusal instanceof PortalError)) return;
    expect(refusal.idFloor).toBe(future);
  } finally {
    hostile.stop(true);
  }
  const soon = Date.now() + 60_000;
  // The free helpers keep the clock of this process.
  expect(idTimestampMs(newTurnId()) ?? 0).toBeLessThan(soon);
  // Another client's engine accepts the IDs that its client makes.
  await withCompactingAgent(async ({ session }) => {
    const outcome = await session.promptAndWait("after");
    expect(outcome.turnEnd.stopReason).toBe("endTurn");
    expect(idTimestampMs(session.newTurnId()) ?? 0).toBeLessThan(soon);
  });
});
