// Cut seeds (Portal.md, "Cut seeds"): a PUT with `coveredPrefix: "omitted"`
// carries only the events after the newest checkpoint's boundary. The engine
// restores from the checkpoint's recorded sourceDigest and its constant-size
// state.
import { expect, test } from "bun:test";
import { AgentClient, type AgentSession } from "./client.ts";
import { runConformance } from "./conformance.ts";
import {
  decodeCheckpointData,
  type EngineCheckpointState,
  encodeCheckpointData,
  parseEngineCheckpointState,
  type RestoreCheckpointContext,
} from "./engine-checkpoint.ts";
import { fixtureRunTurn } from "./fixture.ts";
import { newSceneId, newTimeOrderedId, newTurnId } from "./ids.ts";
import {
  type AgentServerOptions,
  checkpointSourceDigest,
  createAgentServer,
} from "./server.ts";
import {
  type AgentEvent,
  contentText,
  type SceneRejectedCommand,
  textBlock,
} from "./types.ts";
import { parseJsonText } from "./wire.ts";

/**
 * Decodes the harness data written by `compact` below: the source digest on
 * the first line, then the engine state as JSON. Returns undefined for data
 * this harness did not write.
 */
function decode(
  data: string | undefined,
  throughSequence: number,
): { sourceDigest: string; engine: EngineCheckpointState } | undefined {
  const [sourceDigest, engine] = (data ?? "").split("\n", 2);
  if (sourceDigest === undefined || engine === undefined) return undefined;
  const state = parseEngineCheckpointState(
    parseJsonText(engine) ?? null,
    throughSequence,
  );
  return state === undefined ? undefined : { sourceDigest, engine: state };
}

/** Builds an agent whose "compact" prompt checkpoints the last completed
 * turn, and whose "show" prompt installs a scene. */
function agentOptions(
  digests: string[],
  rejections: { input: SceneRejectedCommand; replayed: boolean }[],
  cutSeeds = true,
): AgentServerOptions {
  return {
    name: "cut-seed-test",
    cutSeeds,
    restoreCheckpoint: (checkpoint, context: RestoreCheckpointContext) => {
      const data = decode(checkpoint.data, checkpoint.throughSequence);
      if (data === undefined || data.sourceDigest !== context.sourceDigest)
        throw new Error("binding mismatch");
      digests.push(context.sourceDigest);
      return data.engine;
    },
    onSceneRejected: async (ctx) => {
      rejections.push({ input: ctx.input, replayed: ctx.replayed });
      // The first delivery never finishes, as if its process were lost.
      if (!ctx.replayed) await new Promise(() => undefined);
    },
    runCustomTurn: async () => undefined,
    runTurn: async (ctx) => {
      if (contentText(ctx.prompt) === "show")
        ctx.setScene({ sceneId: newSceneId(), html: "<p>x</p>" });
      if (contentText(ctx.prompt) === "compact") {
        const boundary = ctx.history.findLast(
          (event) => event.payload.type === "turnEnd",
        )?.sequence;
        if (boundary === undefined) throw new Error("missing boundary");
        const capture = ctx.captureCheckpoint(boundary);
        ctx.appendCheckpoint(capture, {
          checkpointId: newTimeOrderedId(),
          summary: "Earlier turns completed.",
          data: `${capture.sourceDigest}\n${JSON.stringify(capture.engineState)}`,
        });
      }
      ctx.message().end([textBlock("done")]);
      return undefined;
    },
  };
}

/** Serves one agent for the length of `run`. */
async function serve(
  options: AgentServerOptions,
  run: (client: AgentClient) => Promise<void>,
) {
  const agent = createAgentServer(options);
  const http = Bun.serve({ port: 0, fetch: agent.fetch });
  try {
    await run(new AgentClient({ baseUrl: `http://localhost:${http.port}` }));
  } finally {
    http.stop(true);
  }
}

/** Sends one prompt and waits for its turn to end. */
async function prompt(session: AgentSession, text: string) {
  const turnId = newTurnId();
  await session.sendCommand({
    type: "prompt",
    turnId,
    content: [textBlock(text)],
  });
  const deadline = Date.now() + 5000;
  while (
    !session.log.some(
      (e) => e.payload.type === "turnEnd" && e.payload.turnId === turnId,
    )
  ) {
    if (Date.now() > deadline) throw new Error(`turn ${turnId} did not end`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** The events after the newest checkpoint's boundary. */
function cut(log: readonly AgentEvent[]): AgentEvent[] {
  const newest = log.findLast((event) => event.payload.type === "checkpoint");
  const through =
    newest?.payload.type === "checkpoint" ? newest.payload.throughSequence : 0;
  return log.filter((event) => (event.sequence ?? 0) > through);
}

/** Builds a session with two turns and a checkpoint over the first. */
async function compacted(client: AgentClient, before?: string) {
  const session = await client.createSession();
  await session.connect();
  if (before !== undefined) await prompt(session, before);
  await prompt(session, "first");
  await prompt(session, "compact");
  return session;
}

test("a cut seed restores from the recorded digest and the card says so", async () => {
  const digests: string[] = [];
  await serve(agentOptions(digests, []), async (client) => {
    expect((await client.card()).endpoint.sessions.cutSeeds).toBe(true);
    const session = await compacted(client);
    const log = [...session.log];
    const checkpoint = log.find((event) => event.payload.type === "checkpoint");
    const recorded =
      checkpoint?.payload.type === "checkpoint"
        ? checkpoint.payload.sourceDigest
        : undefined;
    expect(recorded).toMatch(/^sha256:[0-9a-f]{64}$/);
    session.dispose();
    const resumed = await client.resumeSession(session.id, cut(log), {
      coveredPrefix: "omitted",
    });
    expect(digests).toEqual([recorded ?? ""]);
    await resumed.connect();
    await prompt(resumed, "after");
    resumed.dispose();
  });
});

test("an agent without cutSeeds refuses a cut seed", async () => {
  await serve(agentOptions([], [], false), async (client) => {
    expect((await client.card()).endpoint.sessions.cutSeeds).toBeUndefined();
    const session = await compacted(client);
    const log = [...session.log];
    session.dispose();
    await expect(
      client.resumeSession(session.id, cut(log), { coveredPrefix: "omitted" }),
    ).rejects.toMatchObject({ code: "hydration-insufficient" });
  });
});

test("a cut seed needs a recorded digest and only the window", async () => {
  await serve(agentOptions([], []), async (client) => {
    const session = await compacted(client);
    const log = [...session.log];
    session.dispose();
    await expect(
      client.resumeSession(session.id, log, { coveredPrefix: "omitted" }),
    ).rejects.toMatchObject({ code: "hydration-insufficient" });
    const stripped = cut(log).map((event) => {
      if (event.payload.type !== "checkpoint") return event;
      const { sourceDigest: _, ...payload } = event.payload;
      return { ...event, payload };
    });
    await expect(
      client.resumeSession(session.id, stripped, { coveredPrefix: "omitted" }),
    ).rejects.toMatchObject({ code: "hydration-insufficient" });
  });
});

test("a checkpoint written after a cut resume still restores from the full log", async () => {
  const digests: string[] = [];
  await serve(agentOptions(digests, []), async (client) => {
    const session = await compacted(client);
    const full = [...session.log];
    session.dispose();
    const resumed = await client.resumeSession(session.id, cut(full), {
      coveredPrefix: "omitted",
    });
    await resumed.connect();
    await prompt(resumed, "more");
    await prompt(resumed, "compact");
    // The whole history: the prefix the cut left out, then all the resumed
    // session holds. Both resume paths accept its newest checkpoint.
    const covered = full.filter(
      (event) => (event.sequence ?? 0) < (cut(full)[0]?.sequence ?? 0),
    );
    const whole = [...covered, ...resumed.log];
    resumed.dispose();
    digests.length = 0;
    const again = await client.resumeSession(session.id, whole);
    expect(digests).toHaveLength(1);
    again.dispose();
    const cutAgain = await client.resumeSession(session.id, cut(whole), {
      coveredPrefix: "omitted",
    });
    cutAgain.dispose();
  });
});

test("the window starts at the previous checkpoint in log order, even past the new boundary", () => {
  // Another engine can checkpoint a boundary that comes before the previous
  // checkpoint event: here checkpoint A (sequence 5) covers 2, and the new
  // checkpoint covers 4. A sequence-order lookup misses A, starts the window
  // at 0, and a cut seed (which holds only 3 onward) cannot match the full log.
  const turnEnd = (sequence: number): AgentEvent => ({
    sessionId: "s",
    sequence,
    payload: { type: "turnEnd", turnId: `t${sequence}`, stopReason: "endTurn" },
  });
  const full: AgentEvent[] = [
    turnEnd(1),
    turnEnd(2),
    turnEnd(3),
    turnEnd(4),
    {
      sessionId: "s",
      sequence: 5,
      payload: {
        type: "checkpoint",
        checkpointId: "a",
        throughSequence: 2,
        summary: "two turns",
        sourceDigest: checkpointSourceDigest([turnEnd(1), turnEnd(2)], 2),
      },
    },
    turnEnd(6),
  ];
  const digest = checkpointSourceDigest(full, 4);
  expect(checkpointSourceDigest(cut(full), 4)).toBe(digest);
  // The previous checkpoint is bound: a different A gives a different digest.
  const otherA = full.map((event) =>
    event.payload.type === "checkpoint"
      ? { ...event, payload: { ...event.payload, summary: "changed" } }
      : event,
  );
  expect(checkpointSourceDigest(otherA, 4)).not.toBe(digest);
});

test("an active scene and a pending rejection survive a cut seed", async () => {
  const rejections: { input: SceneRejectedCommand; replayed: boolean }[] = [];
  let log: AgentEvent[] = [];
  let sessionId = "";
  let sceneId = "";
  await serve(agentOptions([], rejections), async (client) => {
    const session = await client.createSession();
    sessionId = session.id;
    await session.connect();
    await prompt(session, "show");
    const install = session.log.find((e) => e.payload.type === "setScene");
    sceneId =
      install?.payload.type === "setScene" ? install.payload.sceneId : "";
    await session.rejectScene(sceneId);
    await prompt(session, "first");
    await prompt(session, "compact");
    log = [...session.log];
    session.dispose();
  });
  // A new process resumes from the cut.
  await serve(agentOptions([], rejections), async (client) => {
    const resumed = await client.resumeSession(sessionId, cut(log), {
      coveredPrefix: "omitted",
    });
    const deadline = Date.now() + 5000;
    while (!rejections.some((entry) => entry.replayed)) {
      if (Date.now() > deadline) throw new Error("rejection not redelivered");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(rejections.find((entry) => entry.replayed)?.input).toEqual({
      type: "sceneRejected",
      sceneId,
      reason: "user-declined",
    });
    // The scene installed before the cut is still current.
    await resumed.connect();
    const ack = await resumed.custom(sceneId, "tick", 1);
    expect(ack.sequence).toBeGreaterThan(0);
    resumed.dispose();
  });
});

test("a cut seed whose tail declines a covered scene is adopted", async () => {
  const rejections: { input: SceneRejectedCommand; replayed: boolean }[] = [];
  let log: AgentEvent[] = [];
  let sessionId = "";
  let sceneId = "";
  await serve(agentOptions([], rejections), async (client) => {
    const session = await client.createSession();
    sessionId = session.id;
    await session.connect();
    await prompt(session, "show");
    const install = session.log.find((e) => e.payload.type === "setScene");
    sceneId =
      install?.payload.type === "setScene" ? install.payload.sceneId : "";
    await prompt(session, "first");
    await prompt(session, "compact");
    // The decline comes after the checkpoint, so it is in the cut's tail,
    // while the setScene it names is in the covered prefix. Its own ID must
    // be later than the floor's millisecond.
    await new Promise((resolve) => setTimeout(resolve, 2));
    await session.rejectScene(sceneId);
    log = [...session.log];
    session.dispose();
  });
  expect(
    cut(log).some((event) => event.payload.type === "setScene"),
  ).toBeFalse();
  await serve(agentOptions([], rejections), async (client) => {
    const resumed = await client.resumeSession(sessionId, cut(log), {
      coveredPrefix: "omitted",
    });
    expect(resumed.state.lastSequence).toBe(log.at(-1)?.sequence ?? -1);
    resumed.dispose();
  });
});

test("the SDK codec restores with no harness restore code, and cut seeds are on by default", async () => {
  const options: AgentServerOptions = {
    name: "codec-test",
    runTurn: async (ctx) => {
      if (contentText(ctx.prompt) === "compact") {
        const boundary = ctx.history.findLast(
          (event) => event.payload.type === "turnEnd",
        )?.sequence;
        if (boundary === undefined) throw new Error("missing boundary");
        const capture = ctx.captureCheckpoint(boundary);
        ctx.appendCheckpoint(capture, {
          checkpointId: newTimeOrderedId(),
          summary: "Earlier turns completed.",
          data: encodeCheckpointData(capture, { mine: 1 }),
        });
      }
      ctx.message().end([textBlock("done")]);
      return undefined;
    },
  };
  await serve(options, async (client) => {
    expect((await client.card()).endpoint.sessions.cutSeeds).toBe(true);
    const session = await compacted(client);
    const log = [...session.log];
    session.dispose();
    const full = await client.resumeSession(session.id, log);
    full.dispose();
    const resumed = await client.resumeSession(session.id, cut(log), {
      coveredPrefix: "omitted",
    });
    await resumed.connect();
    await prompt(resumed, "after");
    resumed.dispose();
    // The default refuses a fork: it cannot judge harness state.
    await expect(client.createSession(undefined, log)).rejects.toMatchObject({
      code: "hydration-insufficient",
    });
  });
});

test("a seed setScene at or below the floor is history, not a reuse", async () => {
  await serve(agentOptions([], []), async (client) => {
    const session = await compacted(client);
    const log = [...session.log];
    session.dispose();
    // A writer that predates time-ordered scene IDs named its installation
    // freely. The floor guards new writes; this one is already in the log.
    const legacy: AgentEvent = {
      sessionId: session.id,
      sequence: (log.at(-1)?.sequence ?? 0) + 1,
      payload: { type: "setScene", sceneId: "legacy-scene", html: "<p>x</p>" },
    };
    const resumed = await client.resumeSession(
      session.id,
      [...cut(log), legacy],
      { coveredPrefix: "omitted" },
    );
    expect(resumed.state.lastSequence).toBe(legacy.sequence ?? -1);
    resumed.dispose();
    // A reuse inside the seed is still refused.
    await expect(
      client.resumeSession(
        session.id,
        [
          ...cut(log),
          legacy,
          { ...legacy, sequence: (legacy.sequence ?? 0) + 1 },
        ],
        { coveredPrefix: "omitted" },
      ),
    ).rejects.toMatchObject({ code: "hydration-insufficient" });
  });
});

test("conformance skips the codec cut seed check for an agent with its own checkpoint format", async () => {
  // A valid agent: its hook reads only its own data format, which needs
  // nothing but the checkpoint, so it may set cutSeeds.
  const agent = createAgentServer({
    name: "own-format",
    cutSeeds: true,
    // This agent's format is never the SDK codec the check writes.
    restoreCheckpoint: () => {
      throw new Error("not this agent's checkpoint format");
    },
    runTurn: fixtureRunTurn,
  });
  const http = Bun.serve({ port: 0, fetch: agent.fetch });
  try {
    const report = await runConformance({
      baseUrl: `http://localhost:${http.port}`,
    });
    const check = report.results.find(
      (result) =>
        result.name ===
        "resume: a cut seed restores from an SDK codec checkpoint",
    );
    expect(check?.status).toBe("skip");
  } finally {
    http.stop(true);
  }
}, 30000);

test("the SDK codec gives the harness its own state back, and checks the binding", () => {
  const capture = {
    throughSequence: 4,
    sourceDigest: `sha256:${"a".repeat(64)}`,
    engineState: { idFloor: 1, pendingRejections: [] },
  };
  const checkpoint = {
    type: "checkpoint" as const,
    checkpointId: newTimeOrderedId(),
    throughSequence: 4,
    summary: "Earlier turns completed.",
    data: encodeCheckpointData(capture, { mine: 1 }),
  };
  const context: RestoreCheckpointContext = {
    sourceSessionId: "s",
    targetSessionId: "s",
    isFork: false,
    throughSequence: 4,
    sourceEvents: [],
    sourceDigest: capture.sourceDigest,
  };
  const decoded = decodeCheckpointData(checkpoint, context);
  expect(decoded.harness).toEqual({ mine: 1 });
  expect(decoded.engine.idFloor).toBe(1);
  expect(() =>
    decodeCheckpointData(checkpoint, {
      ...context,
      sourceDigest: `sha256:${"b".repeat(64)}`,
    }),
  ).toThrow("checkpoint source binding does not match");
});
