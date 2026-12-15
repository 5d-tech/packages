// Exercises scene commands, lifecycle, and recovery through real Portal HTTP sessions.
import { expect, test } from "bun:test";
import { commandFromEventPayload } from "./checkpoint.ts";
import { AgentClient, type AgentSession } from "./client.ts";
import { runConformance } from "./conformance.ts";
import {
  captureEngineCheckpointState,
  parseEngineCheckpointState,
} from "./engine-checkpoint.ts";
import { createFixtureAgent } from "./fixture.ts";
import { newTurnId } from "./ids.ts";
import {
  SCENE_EVENT_MAX_WIRE_BYTES,
  SCENE_HTML_MAX_BYTES,
} from "./scene-limits.ts";
import type {
  AgentServer,
  AgentServerOptions,
  CustomTurnContext,
  TurnContext,
} from "./server.ts";
import type { AgentEvent, JsonObject, JsonValue } from "./types.ts";
import { parseJsonText } from "./wire.ts";

interface SceneFixture {
  agent: AgentServer;
  client: AgentClient;
  session: AgentSession;
  baseUrl: string;
}

/** Reuses the reference brain with a real HTTP transport and bounded cleanup. */
async function withSceneFixture(
  run: (fixture: SceneFixture) => Promise<void>,
  overrides: Partial<AgentServerOptions> = {},
): Promise<void> {
  const agent = createFixtureAgent(overrides);
  const server = Bun.serve({ port: 0, fetch: agent.fetch });
  const baseUrl = `http://localhost:${server.port}`;
  const client = new AgentClient({ baseUrl });
  let session: AgentSession | undefined;
  try {
    session = await client.createSession();
    await session.connect();
    await run({ agent, client, session, baseUrl });
  } finally {
    try {
      await session?.close();
    } finally {
      server.stop(true);
    }
  }
}

/** Waits for delivered events, failing rather than silently accepting a timeout. */
async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("scene event timeout");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Finds a terminal turn in the client's retained durable history. */
function ended(session: AgentSession, turnId: string): boolean {
  return session.log.some(
    (event) =>
      event.payload.type === "turnEnd" && event.payload.turnId === turnId,
  );
}

/** Creates an installation through the ordinary prompt context. */
async function install(
  session: AgentSession,
  sceneId = "scene-a",
): Promise<void> {
  await session.promptAndWait(`scene ${sceneId}`);
}

// Moves two near-14 MiB requests and their events: about 3 s under Bun 1.3
// locally and over 5 s (the default timeout) on a shared CI runner.
test("a command whose echo would not fit the wire bound is refused, and the log stays clean", async () => {
  await withSceneFixture(async ({ agent, session, baseUrl }) => {
    await install(session);
    const url = `${baseUrl}/portal.v1/sessions/${encodeURIComponent(session.id)}/commands`;
    const post = (body: string) =>
      agent.fetch(
        new Request(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        }),
      );
    // A request padded to exactly the wire bound. Its echo adds the envelope
    // (session id, sequence, time, sender, the echoCommand wrapper), so it
    // would not fit; a request a little under the bound echoes within it.
    const request = (pad: number, turnId: string) =>
      JSON.stringify({
        commandId: `c-${turnId}`,
        payload: {
          type: "custom",
          sceneId: "scene-a",
          turnId,
          name: "move",
          data: null,
          pad: "x".repeat(pad),
        },
      });
    const bytes = (text: string) => new TextEncoder().encode(text).byteLength;
    const bare = bytes(request(0, "t-full"));
    const before = session.log.length;
    const refused = await post(
      request(SCENE_EVENT_MAX_WIRE_BYTES - bare, "t-full"),
    );
    expect(refused.status).toBe(413);
    expect(await refused.json()).toEqual({
      error: { code: "invalid-command", message: expect.any(String) },
    });
    // Nothing entered the log: a retry of the same command is refused again.
    expect(session.log.length).toBe(before);
    const accepted = await post(
      request(SCENE_EVENT_MAX_WIRE_BYTES - bare - 512, "t-fits"),
    );
    expect(accepted.status).toBe(200);
    await waitFor(() => ended(session, "t-fits"));
    const echo = session.log.find(
      (event) =>
        event.payload.type === "echoCommand" &&
        event.payload.command.type === "custom" &&
        event.payload.command.turnId === "t-fits",
    );
    expect(echo).toBeDefined();
    expect(bytes(JSON.stringify(echo))).toBeLessThanOrEqual(
      SCENE_EVENT_MAX_WIRE_BYTES,
    );
  });
}, 30000);

test("a command body larger than one scene event is refused before it is parsed", async () => {
  await withSceneFixture(async ({ agent, session, baseUrl }) => {
    await install(session);
    const url = `${baseUrl}/portal.v1/sessions/${encodeURIComponent(session.id)}/commands`;
    // Through the agent's own handler, so a streamed body reaches the same
    // code the network path runs, without a server's own limits in between.
    const post = (body: string | ReadableStream<Uint8Array>) =>
      agent.fetch(
        new Request(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
          duplex: "half",
        }),
      );
    const command = (pad: number) =>
      JSON.stringify({
        commandId: "c-pad",
        pad: "x".repeat(pad),
        payload: {
          type: "custom",
          sceneId: "scene-a",
          turnId: "t-pad",
          name: "move",
          data: null,
        },
      });
    // Declared too large: refused from the header alone.
    const declared = await post(command(SCENE_EVENT_MAX_WIRE_BYTES));
    expect(declared.status).toBe(413);
    expect(await declared.json()).toEqual({
      error: { code: "invalid-command", message: expect.any(String) },
    });
    // Streamed without a length: cut off on the stream at the bound.
    const bytes = new TextEncoder().encode(command(SCENE_EVENT_MAX_WIRE_BYTES));
    const streamed = await post(
      new ReadableStream({
        start(controller) {
          for (let at = 0; at < bytes.byteLength; at += 1_048_576)
            controller.enqueue(bytes.subarray(at, at + 1_048_576));
          controller.close();
        },
      }),
    );
    expect(streamed.status).toBe(413);
    // The session is unharmed: a well-formed command still goes through.
    const ack = await session.custom("scene-a", "move", null);
    expect(ack.sequence).toBeGreaterThan(0);
  });
});

test("custom acceptance orders echo, start, output, and end; retries preserve identity", async () => {
  await withSceneFixture(async ({ session }) => {
    await install(session);
    const ack = await session.custom(
      "scene-a",
      "echo",
      { move: ["e2", "e4"] },
      { turnId: "move", commandId: "move-command" },
    );
    await waitFor(() => ended(session, "move"));
    const cascade = session.log.filter(
      (event) => (event.sequence ?? 0) >= ack.sequence,
    );
    expect(cascade.map((event) => event.payload.type)).toEqual([
      "echoCommand",
      "turnStart",
      "custom",
      "turnEnd",
    ]);
    const accepted = cascade[0];
    if (accepted === undefined) throw new Error("custom echo is missing");
    expect(commandFromEventPayload(accepted.payload)).toEqual({
      type: "custom",
      turnId: "move",
      sceneId: "scene-a",
      name: "echo",
      data: { move: ["e2", "e4"] },
    });
    expect(cascade[2]?.commandId).toBeUndefined();
    expect(await session.commandStatus("move-command")).toEqual(ack);
    expect(
      await session.custom(
        "scene-a",
        "echo",
        { move: ["e2", "e4"] },
        { turnId: "move", commandId: "move-command" },
      ),
    ).toEqual(ack);
    expect(
      session.log.filter((event) => event.commandId === "move-command"),
    ).toHaveLength(1);
    await expect(
      session.custom("scene-a", "echo", null, {
        turnId: "move",
        commandId: "move-command",
      }),
    ).rejects.toMatchObject({ code: "idempotency-conflict" });
    await expect(
      session.custom("scene-a", "echo", null, {
        turnId: "move",
        commandId: "new-command",
      }),
    ).rejects.toMatchObject({ code: "invalid-command" });
  });
});

test("expiry and stale scene refusals do not reserve IDs; accepted retry survives removal", async () => {
  await withSceneFixture(async ({ agent, session }) => {
    await install(session);
    await expect(
      session.custom("scene-a", "echo", null, {
        turnId: "expired",
        commandId: "expired",
        expiresAt: new Date(0).toISOString(),
      }),
    ).rejects.toMatchObject({ code: "command-expired" });
    expect(await session.commandStatus("expired")).toBeNull();
    await expect(
      session.rejectScene("scene-a", {
        commandId: "expired-rejection",
        expiresAt: new Date(0).toISOString(),
      }),
    ).rejects.toMatchObject({ code: "command-expired" });
    expect(await session.commandStatus("expired-rejection")).toBeNull();
    const ack = await session.custom("scene-a", "echo", null, {
      turnId: "accepted",
      commandId: "accepted",
    });
    await waitFor(() => ended(session, "accepted"));
    agent.removeScene(session.id, "scene-a");
    expect(
      await session.custom("scene-a", "echo", null, {
        turnId: "accepted",
        commandId: "accepted",
      }),
    ).toEqual(ack);
    await expect(
      session.custom("scene-a", "echo", null, {
        turnId: "stale",
        commandId: "stale",
      }),
    ).rejects.toMatchObject({ code: "scene-not-active" });
    expect(await session.commandStatus("stale")).toBeNull();
  });
});

test("custom commands require a registered handler before acceptance", async () => {
  await withSceneFixture(
    async ({ session }) => {
      await install(session);
      await expect(
        session.custom("scene-a", "echo", null, { commandId: "unsupported" }),
      ).rejects.toMatchObject({ code: "invalid-command" });
      expect(await session.commandStatus("unsupported")).toBeNull();
    },
    { runCustomTurn: undefined },
  );
});

// The POC departs from Portal.md here: input during a turn waits for it
// instead of a 409 (plans/2026-11-03-scenes-poc.md).
test("custom input during a turn waits for it, while rejection is durable and does not start a turn", async () => {
  await withSceneFixture(async ({ session }) => {
    await install(session);
    await session.custom("scene-a", "slow", null, {
      turnId: "active",
      commandId: "active",
    });
    await waitFor(() =>
      session.log.some(
        (event) =>
          event.payload.type === "turnStart" &&
          event.payload.turnId === "active",
      ),
    );
    const waiting = await session.custom("scene-a", "echo", null, {
      commandId: "busy",
      turnId: "waiting",
    });
    expect(waiting.sequence).toBeGreaterThan(0);
    expect(await session.commandStatus("busy")).not.toBeNull();
    const reject = await session.rejectScene("scene-a", {
      commandId: "reject",
    });
    expect(
      await session.rejectScene("scene-a", { commandId: "reject" }),
    ).toEqual(reject);
    await waitFor(() =>
      session.log.some((event) => event.payload.type === "removeScene"),
    );
    expect(ended(session, "active")).toBe(false);
    expect(
      session.log.filter((event) => event.payload.type === "turnStart"),
    ).toHaveLength(2);
    expect(
      session.log.filter((event) => event.commandId === "reject"),
    ).toHaveLength(1);
    await session.cancel("active");
    await waitFor(() => ended(session, "active"));
    // The waiting input's turn starts once the active one ends.
    await waitFor(() => ended(session, "waiting"));
    const terminal = session.log.find(
      (event) =>
        event.payload.type === "turnEnd" && event.payload.turnId === "active",
    );
    if (terminal === undefined || terminal.payload.type !== "turnEnd")
      throw new Error("missing cancelled turn end");
    expect(terminal.payload.stopReason).toBe("cancelled");
  });
});

test("old rejection records a decision without removing a replacement", async () => {
  await withSceneFixture(async ({ agent, session }) => {
    await install(session);
    agent.setScene(session.id, {
      sceneId: "scene-b",
      html: "<!doctype html><p>B</p>",
    });
    await session.rejectScene("scene-a", { commandId: "old-rejection" });
    const ack = await session.custom("scene-b", "echo", "still current", {
      turnId: "replacement",
    });
    await waitFor(() => ended(session, "replacement"));
    expect(ack.sequence).toBeGreaterThan(0);
    expect(
      session.log.some((event) => event.payload.type === "removeScene"),
    ).toBe(false);
    await expect(session.rejectScene("never-installed")).rejects.toMatchObject({
      code: "scene-not-active",
    });
  });
});

test("idle outputs and removal are durable without fake turns; scene IDs cannot be reused", async () => {
  await withSceneFixture(async ({ agent, session }) => {
    const installed = agent.setScene(session.id, {
      sceneId: "idle",
      html: "<!doctype html><p>Idle</p>",
      initialState: null,
    });
    const output = agent.custom(session.id, "idle", "update", [1, true, null]);
    const removal = agent.removeScene(session.id, "idle");
    await waitFor(() => session.lastSequence === removal.sequence);
    expect([installed.sequence, output.sequence, removal.sequence]).toEqual([
      1, 2, 3,
    ]);
    expect(session.log.map((event) => event.payload.type)).toEqual([
      "setScene",
      "custom",
      "removeScene",
    ]);
    expect(
      session.log.every(
        (event) =>
          event.commandId === undefined && !("turnId" in event.payload),
      ),
    ).toBe(true);
    expect(() =>
      agent.setScene(session.id, {
        sceneId: "idle",
        html: "<!doctype html><p>Again</p>",
      }),
    ).toThrow();
    expect(() => agent.custom(session.id, "idle", "update", null)).toThrow();
    expect(() => agent.removeScene(session.id, "idle")).toThrow();
  });
});

test("custom removal stays inside its turn and stale context writes fail", async () => {
  let context: CustomTurnContext | undefined;
  await withSceneFixture(
    async ({ agent, session }) => {
      await install(session);
      await session.custom("scene-a", "remove", null, { turnId: "remove" });
      await waitFor(() => ended(session, "remove"));
      expect(
        session.log.some(
          (event) =>
            event.payload.type === "removeScene" &&
            event.payload.turnId === "remove",
        ),
      ).toBe(true);
      if (context === undefined) throw new Error("custom handler did not run");
      const retained = context;
      expect(() =>
        retained.setScene({ sceneId: "late", html: "late" }),
      ).toThrow();
      expect(() => retained.custom("scene-a", "late", null)).toThrow();
      expect(() => retained.removeScene("scene-a")).toThrow();
      await session.close();
      expect(() =>
        agent.setScene(session.id, { sceneId: "closed", html: "closed" }),
      ).toThrow();
    },
    {
      async runCustomTurn(ctx) {
        context = ctx;
        ctx.removeScene(ctx.input.sceneId);
        return undefined;
      },
    },
  );
});

test("replacement invalidates a running custom context's old binding", async () => {
  let context: CustomTurnContext | undefined;
  await withSceneFixture(
    async ({ agent, session }) => {
      await install(session);
      await session.custom("scene-a", "slow", null, { turnId: "running" });
      await waitFor(() => context !== undefined);
      agent.setScene(session.id, { sceneId: "scene-b", html: "B" });
      if (context === undefined) throw new Error("custom handler did not run");
      const retained = context;
      expect(() => retained.custom("scene-a", "stale", null)).toThrow();
      expect(() => retained.removeScene("scene-a")).toThrow();
      await session.cancel("running");
      await waitFor(() => ended(session, "running"));
    },
    {
      async runCustomTurn(ctx) {
        context = ctx;
        await new Promise<void>((resolve) =>
          ctx.signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        return undefined;
      },
    },
  );
});

test("prompt scene output helpers expire when their producing turn ends", async () => {
  let context: TurnContext | undefined;
  await withSceneFixture(
    async ({ session }) => {
      await session.promptAndWait("capture");
      if (context === undefined) throw new Error("prompt handler did not run");
      const retained = context;
      expect(() => retained.custom("scene-a", "late", null)).toThrow();
      expect(() => retained.removeScene("scene-a")).toThrow();
      expect(() =>
        retained.setScene({ sceneId: "late", html: "late" }),
      ).toThrow();
    },
    {
      async runTurn(ctx) {
        context = ctx;
        ctx.setScene({ sceneId: "scene-a", html: "A" });
        return undefined;
      },
    },
  );
});

for (const boundary of ["echoCommand", "turnStart"] as const) {
  test(`fork resumes custom work from a prefix ending at ${boundary}`, async () => {
    await withSceneFixture(async ({ client, session }) => {
      await install(session);
      const ack = await session.custom(
        "scene-a",
        "echo",
        { recovered: true },
        { turnId: "resume", commandId: "resume-command" },
      );
      await waitFor(() => ended(session, "resume"));
      const endSequence = ack.sequence + (boundary === "turnStart" ? 1 : 0);
      const prefix = session.log.filter(
        (event) => (event.sequence ?? 0) <= endSequence,
      );
      const fork = await client.createSession(undefined, prefix);
      try {
        await fork.connect();
        await waitFor(() => ended(fork, "resume"));
        expect(fork.id).not.toBe(session.id);
        expect(
          fork.log.filter((event) => event.commandId === "resume-command"),
        ).toHaveLength(1);
        expect(
          fork.log.filter(
            (event) =>
              event.payload.type === "turnStart" &&
              event.payload.turnId === "resume",
          ),
        ).toHaveLength(1);
        expect(await fork.commandStatus("resume-command")).toEqual(ack);
        const output = fork.log.find(
          (event) => event.payload.type === "custom",
        );
        if (output === undefined || output.payload.type !== "custom")
          throw new Error("missing recovered custom output");
        expect(output.payload.data).toEqual({ recovered: true });
      } finally {
        await fork.close();
      }
    });
  });
}

test("checkpoint restoration retains scene identity and forgets covered custom commands", async () => {
  await withSceneFixture(
    async ({ agent, client, session }) => {
      await install(session, "retired");
      agent.removeScene(session.id, "retired");
      await install(session, "current");
      const ack = await session.custom(
        "current",
        "echo",
        { value: 1 },
        { turnId: "done", commandId: "done" },
      );
      await waitFor(() => ended(session, "done"));
      const boundary = session.lastSequence;
      const checkpoint: AgentEvent = {
        sessionId: session.id,
        sequence: boundary + 1,
        payload: {
          type: "checkpoint",
          checkpointId: "scene-checkpoint",
          throughSequence: boundary,
          summary: "Scene state retained",
          data: JSON.stringify(captureEngineCheckpointState(session.log)),
        },
      };
      const log = [...session.log, checkpoint];
      session.dispose();
      agent.dropSessionState(session.id);
      const restored = await client.resumeSession(session.id, log);
      try {
        await restored.connect();
        // The checkpoint covers the custom command, so its ack is gone.
        expect(ack.commandId).toBe("done");
        await expect(restored.commandStatus("done")).rejects.toMatchObject({
          code: "command-expired",
        });
        expect(() =>
          agent.setScene(restored.id, { sceneId: "retired", html: "reused" }),
        ).toThrow();
        await expect(
          restored.custom("retired", "echo", null),
        ).rejects.toMatchObject({ code: "scene-not-active" });
        const afterTurn = newTurnId();
        await restored.custom(
          "current",
          "echo",
          { value: 2 },
          { turnId: afterTurn },
        );
        await waitFor(() => ended(restored, afterTurn));
      } finally {
        await restored.close();
      }
    },
    {
      restoreCheckpoint(checkpoint) {
        const parsed = parseEngineCheckpointState(
          parseJsonText(checkpoint.data ?? "null") ?? null,
          checkpoint.throughSequence,
        );
        if (parsed === undefined) throw new Error("invalid fixture checkpoint");
        return parsed;
      },
    },
  );
});

test("scene conformance is skipped for engines without the capability", async () => {
  await withSceneFixture(
    async ({ baseUrl }) => {
      const report = await runConformance({ baseUrl });
      expect(report.failed).toBe(0);
      const scenes = report.results.find((result) =>
        result.name.startsWith("scenes:"),
      );
      expect(scenes?.status).toBe("skip");
      expect(scenes?.capabilityGated).toBe(true);
    },
    {
      features: [],
      runCustomTurn: undefined,
    },
  );
}, 30000);

test("HTTP command admission rejects malformed or oversized scene inputs before echo", async () => {
  await withSceneFixture(async ({ baseUrl, session }) => {
    await install(session);
    const before = session.lastSequence;
    let deep: JsonValue = null;
    for (let depth = 0; depth < 34; depth++) deep = [deep];
    const payloads: JsonValue[] = [
      { type: "custom", sceneId: "scene-a", turnId: "bad", name: "echo" },
      {
        type: "custom",
        sceneId: "scene-a",
        turnId: "bad",
        name: "",
        data: null,
      },
      {
        type: "custom",
        sceneId: "scene-a",
        turnId: "bad",
        name: "雪".repeat(43),
        data: null,
      },
      {
        type: "custom",
        sceneId: "scene-a",
        turnId: "bad",
        name: "echo",
        data: "x".repeat(65536),
      },
      {
        type: "custom",
        sceneId: "scene-a",
        turnId: "bad",
        name: "echo",
        data: deep,
      },
      { type: "sceneRejected", sceneId: "scene-a", reason: "load-error" },
    ];
    for (const [index, payload] of payloads.entries()) {
      const commandId = `invalid-${index}`;
      const response = await fetch(
        `${baseUrl}/portal.v1/sessions/${session.id}/commands`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ commandId, payload }),
        },
      );
      expect(response.status).toBe(400);
      expect(await session.commandStatus(commandId)).toBeNull();
    }
    expect(session.lastSequence).toBe(before);
  });
});

test("invalid scene output data never appends a durable record", async () => {
  await withSceneFixture(async ({ agent, session }) => {
    await install(session);
    const cyclic: JsonObject = {};
    cyclic.next = cyclic;
    for (const data of [NaN, Infinity, cyclic, "x".repeat(65536)]) {
      expect(() =>
        agent.custom(session.id, "scene-a", "invalid", data),
      ).toThrow();
    }
    expect(() =>
      agent.setScene(session.id, {
        sceneId: "too-large",
        html: "x".repeat(SCENE_HTML_MAX_BYTES + 1),
      }),
    ).toThrow();
    const next = agent.custom(session.id, "scene-a", "valid", null);
    expect(next.sequence).toBe(session.lastSequence + 1);
  });
});

test("rejection callbacks replay with command identity and expire their output helpers", async () => {
  const calls: { commandId: string; replayed: boolean }[] = [];
  let lateRemove: (() => AgentEvent) | undefined;
  await withSceneFixture(
    async ({ agent, client, session }) => {
      await install(session);
      const ack = await session.rejectScene("scene-a", {
        commandId: "decision",
      });
      await waitFor(() => calls.length === 1);
      expect(calls).toEqual([{ commandId: "decision", replayed: false }]);
      expect(
        await session.rejectScene("scene-a", { commandId: "decision" }),
      ).toEqual(ack);
      expect(calls).toHaveLength(1);
      if (lateRemove === undefined)
        throw new Error("missing retained rejection helper");
      expect(lateRemove).toThrow();
      await waitFor(() => session.lastSequence >= ack.sequence);
      const log = [...session.log];
      session.dispose();
      agent.dropSessionState(session.id);
      const restored = await client.resumeSession(session.id, log);
      try {
        await waitFor(() => calls.length === 2);
        expect(calls[1]).toEqual({ commandId: "decision", replayed: true });
        expect(await restored.commandStatus("decision")).toEqual(ack);
      } finally {
        await restored.close();
      }
    },
    {
      onSceneRejected(ctx) {
        calls.push({ commandId: ctx.commandId, replayed: ctx.replayed });
        lateRemove = () => ctx.removeScene(ctx.input.sceneId);
      },
    },
  );
});

test("checkpoint adoption resumes a custom turn opened after its covered boundary", async () => {
  await withSceneFixture(
    async ({ agent, client, session }) => {
      await install(session);
      const boundary = session.lastSequence;
      const state = captureEngineCheckpointState(session.log);
      const ack = await session.custom("scene-a", "slow", null, {
        turnId: "open-custom",
        commandId: "open-custom",
      });
      await waitFor(() =>
        session.log.some(
          (event) =>
            event.payload.type === "turnStart" &&
            event.payload.turnId === "open-custom",
        ),
      );
      expect(() => captureEngineCheckpointState(session.log)).toThrow(
        "settled",
      );
      const checkpoint: AgentEvent = {
        sessionId: session.id,
        sequence: session.lastSequence + 1,
        payload: {
          type: "checkpoint",
          checkpointId: "before-custom",
          throughSequence: boundary,
          summary: "Scene installed before custom work",
          data: JSON.stringify(state),
        },
      };
      const log = [...session.log, checkpoint];
      session.dispose();
      agent.dropSessionState(session.id);
      const restored = await client.resumeSession(session.id, log);
      try {
        await restored.connect();
        expect(await restored.commandStatus("open-custom")).toEqual(ack);
        await restored.cancel("open-custom");
        await waitFor(() => ended(restored, "open-custom"));
        expect(
          restored.log.filter(
            (event) =>
              event.payload.type === "turnStart" &&
              event.payload.turnId === "open-custom",
          ),
        ).toHaveLength(1);
        expect(
          restored.log.filter((event) => event.commandId === "open-custom"),
        ).toHaveLength(1);
        const terminal = restored.log.findLast(
          (event) => event.payload.type === "turnEnd",
        );
        if (terminal === undefined || terminal.payload.type !== "turnEnd")
          throw new Error("missing resumed turn end");
        expect(terminal.payload.stopReason).toBe("cancelled");
      } finally {
        await restored.close();
      }
    },
    {
      restoreCheckpoint(checkpoint) {
        const parsed = parseEngineCheckpointState(
          parseJsonText(checkpoint.data ?? "null") ?? null,
          checkpoint.throughSequence,
        );
        if (parsed === undefined) throw new Error("invalid fixture checkpoint");
        return parsed;
      },
    },
  );
});

test("scene output snapshots inputs, returned objects, and handler history before replay", async () => {
  await withSceneFixture(
    async ({ agent, client, session }) => {
      const initialState = { board: { moves: ["e4"] } };
      const installation = agent.setScene(session.id, {
        sceneId: "immutable",
        html: "<!doctype html><p>Original</p>",
        initialState,
      });
      const data = { board: { moves: ["e4", "e5"] } };
      const output = agent.custom(session.id, "immutable", "position", data);
      initialState.board.moves.push("mutated-input");
      data.board.moves.push("mutated-input");
      if (
        installation.payload.type !== "setScene" ||
        output.payload.type !== "custom"
      )
        throw new Error("missing scene output");
      installation.payload.html = "mutated-return";
      installation.payload.initialState = { corrupt: true };
      output.payload.data = { corrupt: true };
      await session.custom(
        "immutable",
        "mutate-history",
        { original: true },
        { turnId: "snapshot" },
      );
      await waitFor(() => ended(session, "snapshot"));
      const reader = await client.resumeSession(session.id);
      try {
        await reader.connect();
        await waitFor(() => reader.lastSequence === 5);
        expect(reader.log.slice(0, 2).map((event) => event.payload)).toEqual([
          {
            type: "setScene",
            sceneId: "immutable",
            html: "<!doctype html><p>Original</p>",
            initialState: { board: { moves: ["e4"] } },
          },
          {
            type: "custom",
            sceneId: "immutable",
            name: "position",
            data: { board: { moves: ["e4", "e5"] } },
          },
        ]);
        const accepted = reader.log[2];
        if (accepted === undefined) throw new Error("custom echo is missing");
        expect(commandFromEventPayload(accepted.payload)).toEqual({
          type: "custom",
          turnId: "snapshot",
          sceneId: "immutable",
          name: "mutate-history",
          data: { original: true },
        });
      } finally {
        reader.dispose();
      }
    },
    {
      async runCustomTurn(ctx) {
        ctx.input.data = { corrupt: true };
        for (const event of ctx.history) {
          if (event.payload.type === "setScene") {
            event.payload.html = "mutated-history";
            event.payload.initialState = { corrupt: true };
          }
          if (event.payload.type === "custom")
            event.payload.data = { corrupt: true };
        }
        return undefined;
      },
    },
  );
});

test("view changes target the current installation, in a turn or idle, and never start a turn", async () => {
  await withSceneFixture(async ({ agent, session }) => {
    const installed = agent.setScene(session.id, {
      sceneId: "form",
      html: "<!doctype html><form></form>",
      view: "chat",
    });
    if (installed.payload.type !== "setScene")
      throw new Error("expected setScene");
    expect(installed.payload.view).toBe("chat");

    await session.custom("form", "view", "scene", { turnId: "show" });
    await waitFor(() => ended(session, "show"));
    const shown = session.log.find(
      (event) => event.payload.type === "setSceneView",
    );
    expect(shown?.payload).toEqual({
      type: "setSceneView",
      sceneId: "form",
      view: "scene",
      turnId: "show",
    });
    expect(shown?.commandId).toBeUndefined();

    const idle = agent.setSceneView(session.id, "form", "chat");
    await waitFor(() => session.lastSequence === idle.sequence);
    expect(idle.payload).toEqual({
      type: "setSceneView",
      sceneId: "form",
      view: "chat",
    });
    expect(
      session.log.filter((event) => event.payload.type === "turnStart"),
    ).toHaveLength(1);

    agent.setScene(session.id, { sceneId: "next", html: "Next" });
    expect(() => agent.setSceneView(session.id, "form", "scene")).toThrow();
    agent.removeScene(session.id, "next");
    expect(() => agent.setSceneView(session.id, "next", "scene")).toThrow();
  });
});

test("adoption rejects stale scene output, view changes, and removal just like live emission", async () => {
  await withSceneFixture(async ({ agent, client, session }) => {
    agent.setScene(session.id, { sceneId: "old", html: "Old" });
    const replacement = agent.setScene(session.id, {
      sceneId: "current",
      html: "Current",
    });
    await waitFor(() => session.lastSequence === replacement.sequence);
    expect(() => agent.custom(session.id, "old", "stale", null)).toThrow();
    expect(() => agent.removeScene(session.id, "old")).toThrow();
    expect(() => agent.setSceneView(session.id, "old", "chat")).toThrow();
    const payloads: AgentEvent["payload"][] = [
      { type: "custom", sceneId: "old", name: "stale", data: null },
      { type: "setSceneView", sceneId: "old", view: "chat" },
      { type: "removeScene", sceneId: "old" },
    ];
    for (const payload of payloads) {
      const invalid = [
        ...session.log,
        { sessionId: session.id, sequence: 3, payload },
      ];
      await expect(
        client.createSession(undefined, invalid),
      ).rejects.toMatchObject({ code: "hydration-insufficient" });
    }
  });
});

test("a bundle installs through a turn and idle; an invalid bundle never appends", async () => {
  await withSceneFixture(async ({ agent, session }) => {
    await session.promptAndWait("bundle turn-bundle");
    const offered = session.log.find(
      (event) => event.payload.type === "setScene",
    )?.payload;
    expect(offered).toMatchObject({
      sceneId: "turn-bundle",
      entry: "index.html",
      files: { "assets/label.js": { text: expect.any(String) } },
    });
    const idle = agent.setScene(session.id, {
      sceneId: "idle-bundle",
      entry: "index.html",
      files: {
        "index.html": { text: "<p>idle</p>" },
        "app.css": { text: "p{}" },
      },
    });
    await waitFor(() => session.lastSequence === idle.sequence);
    expect(idle.payload).toEqual({
      type: "setScene",
      sceneId: "idle-bundle",
      entry: "index.html",
      files: {
        "index.html": { text: "<p>idle</p>" },
        "app.css": { text: "p{}" },
      },
    });
    expect(() =>
      agent.setScene(session.id, {
        sceneId: "bad-bundle",
        entry: "index.html",
        files: { "index.html": { text: "" }, "../x.js": { text: "" } },
      }),
    ).toThrow("invalid scene output");
    expect(() =>
      agent.setScene(session.id, {
        sceneId: "no-entry",
        entry: "missing.html",
        files: { "index.html": { text: "" } },
      }),
    ).toThrow("invalid scene output");
    const next = agent.custom(session.id, "idle-bundle", "valid", null);
    expect(next.sequence).toBe((idle.sequence ?? 0) + 1);
  });
});

test("a host that cannot serve a bundle rejects it with bundle-unsupported", async () => {
  const reasons: string[] = [];
  await withSceneFixture(
    async ({ session }) => {
      await session.promptAndWait("bundle b1");
      const ack = await session.sendCommand({
        type: "sceneRejected",
        sceneId: "b1",
        reason: "bundle-unsupported",
      });
      expect(ack.sequence).toBeGreaterThan(0);
      await waitFor(() => reasons.length === 1);
      expect(reasons).toEqual(["bundle-unsupported"]);
    },
    {
      onSceneRejected(ctx) {
        reasons.push(ctx.input.reason);
      },
    },
  );
});

test("the event stream is gzipped only when the hook is set and the client accepts it", async () => {
  const { gzipEventStream } = await import("./node.ts");
  for (const compressEvents of [undefined, gzipEventStream]) {
    const agent = createFixtureAgent(
      compressEvents === undefined ? {} : { compressEvents },
    );
    const server = Bun.serve({ port: 0, fetch: agent.fetch });
    try {
      const baseUrl = `http://localhost:${server.port}`;
      const session = await new AgentClient({ baseUrl }).createSession();
      const url = `${baseUrl}/portal.v1/sessions/${session.id}/events`;
      const controller = new AbortController();
      const response = await fetch(url, {
        headers: { "accept-encoding": "gzip" },
        signal: controller.signal,
        decompress: false,
      });
      expect(response.headers.get("cache-control")).toContain("no-transform");
      expect(response.headers.get("content-encoding")).toBe(
        compressEvents === undefined ? null : "gzip",
      );
      controller.abort();
    } finally {
      server.stop(true);
    }
  }
});

// Scene calls (plans/2026-11-03-scenes-poc.md): code handles them at once,
// even during a turn, and they open no turn.
const sceneCalls = (ran: string[]): AgentServerOptions["sceneCalls"] => ({
  handles: (input) => input.name === "save",
  run: (ctx) => {
    ran.push(ctx.commandId);
    ctx.custom(ctx.input.sceneId, "saved", ctx.input.data);
  },
});

test("a scene call runs during a turn, outside it, and opens no turn", async () => {
  const ran: string[] = [];
  await withSceneFixture(
    async ({ session }) => {
      await install(session);
      await session.custom("scene-a", "slow", null, { turnId: "active" });
      await waitFor(() =>
        session.log.some(
          (event) =>
            event.payload.type === "turnStart" &&
            event.payload.turnId === "active",
        ),
      );
      await session.custom("scene-a", "save", "note", {
        turnId: "call",
        commandId: "call",
      });
      await waitFor(() =>
        session.log.some(
          (event) =>
            event.payload.type === "custom" && event.payload.name === "saved",
        ),
      );
      expect(ran).toEqual(["call"]);
      expect(ended(session, "active")).toBe(false);
      const saved = session.log.find(
        (event) =>
          event.payload.type === "custom" && event.payload.name === "saved",
      );
      expect(saved?.payload).toMatchObject({ data: "note" });
      expect(saved?.payload).not.toHaveProperty("turnId");
      expect(
        session.log.some(
          (event) =>
            (event.payload.type === "turnStart" ||
              event.payload.type === "turnEnd") &&
            event.payload.turnId === "call",
        ),
      ).toBe(false);
      await session.cancel("active");
      await waitFor(() => ended(session, "active"));
    },
    { sceneCalls: sceneCalls(ran) },
  );
});

test("adoption resumes the open turn, then the input that waited for it, and skips scene calls", async () => {
  const ran: string[] = [];
  let log: AgentEvent[] = [];
  let sessionId = "";
  await withSceneFixture(
    async ({ session }) => {
      sessionId = session.id;
      await install(session);
      await session.custom("scene-a", "slow", null, { turnId: "active" });
      await waitFor(() =>
        session.log.some(
          (event) =>
            event.payload.type === "turnStart" &&
            event.payload.turnId === "active",
        ),
      );
      await session.custom("scene-a", "save", "note", { turnId: "call" });
      await session.custom("scene-a", "echo", "later", {
        turnId: "waiting",
        commandId: "waiting",
      });
      await waitFor(
        () =>
          session.log.some(
            (event) =>
              event.payload.type === "custom" && event.payload.name === "saved",
          ) && session.log.some((event) => event.commandId === "waiting"),
      );
      // The process "crashes" with the active turn open.
      log = session.log.filter((event) => event.sequence !== undefined);
    },
    { sceneCalls: sceneCalls(ran) },
  );
  expect(ran).toHaveLength(1);

  const rerun: string[] = [];
  const agent = createFixtureAgent({ sceneCalls: sceneCalls(rerun) });
  const server = Bun.serve({ port: 0, fetch: agent.fetch });
  try {
    const client = new AgentClient({
      baseUrl: `http://localhost:${server.port}`,
    });
    const session = await client.resumeSession(sessionId, log);
    await session.connect();
    // The resumed turn is the open one; the waiting input runs after it.
    expect(ended(session, "waiting")).toBe(false);
    await session.cancel("active");
    await waitFor(() => ended(session, "waiting"));
    expect(rerun).toEqual([]);
    expect(
      session.log.some(
        (event) =>
          event.payload.type === "turnStart" && event.payload.turnId === "call",
      ),
    ).toBe(false);
    await session.close();
  } finally {
    server.stop(true);
  }
});

test("an idle scene call is a short turn of its own", async () => {
  const ran: string[] = [];
  await withSceneFixture(
    async ({ session }) => {
      await install(session);
      await session.custom("scene-a", "save", "note", { turnId: "idle-call" });
      await waitFor(() => ended(session, "idle-call"));
      expect(ran).toHaveLength(1);
      const saved = session.log.find(
        (event) =>
          event.payload.type === "custom" && event.payload.name === "saved",
      );
      expect(saved?.payload).toMatchObject({ turnId: "idle-call" });
    },
    { sceneCalls: sceneCalls(ran) },
  );
});
