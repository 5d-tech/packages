// A task's runtime call that waits for the owner's approval (Portal.md,
// "Blocks"; RuntimeMCP.md, "Approvals (MRTR)"). A task belongs to the
// session of the event that starts it; there the call is a block of no
// turn, which a `recheck` wakes and `unblocked` closes. Each session has its
// own timers, which fire into it and stop when it closes. The task's budget
// runs out as a turn's does. Served over Portal first, then in `testApp`.

import { afterAll, expect, test } from "bun:test";
import {
  isRecord,
  type RuntimeToolOutcome,
  type RuntimeTools,
} from "@5d-tech/agent-core";
import { openScene, serveFetch } from "@5d-tech/agent-core/testing";
import { type Loop, sceneApp, serveApp } from "@5d-tech/scene-loop";
import { testApp } from "@5d-tech/scene-loop/testing";
import {
  AgentClient,
  type AgentEvent,
  type JsonObject,
} from "@portal-protocol/core/v1";
import { Type } from "typebox";

const closers: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const close of closers) await close();
});

const CARD: JsonObject = { title: "Read the calendar", text: "today" };

/** A fake runtime with one gated tool, `calendar`. It waits for the owner
 * (with `requestState` "ap-1" and the card) until `approve()`; then it
 * answers "3 meetings". `calls` counts every call. */
function gatedRuntime(requestState: string | null = "ap-1") {
  const state = { approved: false, calls: 0 };
  const runtime: RuntimeTools = {
    listTools: async () => [],
    callTool: async () => {
      state.calls += 1;
      if (state.approved)
        return { text: "3 meetings", isError: false, awaitingApproval: false };
      const outcome: RuntimeToolOutcome = {
        text: "",
        isError: false,
        awaitingApproval: true,
        card: structuredClone(CARD),
      };
      if (requestState !== null) outcome.requestState = requestState;
      return outcome;
    },
    redeem: () => Promise.reject(new Error("not used")),
    park: () => {},
    isParked: () => false,
  };
  return {
    runtime,
    state,
    approve: () => {
      state.approved = true;
    },
  };
}

/** The calendar app's state: the result of each check, in order, and the
 * session of each check. */
type CalendarState = { results: string[]; checks: string[] };

/** A chat's state: the time of a check it asked for later (its timer). */
type ChatState = { later: number | null };

/** An app whose `check` event starts a task, which calls `calendar` and
 * records the result. `later` sets a timer in the chat's own state, which
 * raises `check` in that chat. The app names no session. */
const calendarApp = () =>
  sceneApp({
    title: "Calendar",
    html: "<!doctype html><title>Calendar</title>",
    state: {
      app: {
        load: (): CalendarState => ({ results: [], checks: [] }),
      },
      session: (): ChatState => ({ later: null }),
    },
    views: { results: { of: ({ app }) => app.results } },
    timers: {
      check: ({ session }) =>
        session === undefined || session.later === null
          ? []
          : [{ at: session.later }],
    },
    events: (on) => ({
      check: on({
        run: ({ app, session, sessionId }, loop) => {
          if (session) session.later = null;
          app.checks.push(sessionId ?? "none");
          loop.task("Checking the calendar", async (task) => {
            const result = await task.runtime?.use("calendar", {});
            await task.emit("record", {
              text: `${result?.isError ? "error" : "ok"}: ${result?.text}`,
            });
          });
        },
      }),
      later: on({
        args: Type.Object({ at: Type.Number() }),
        run: ({ args, session }) => {
          if (session) session.later = args.at;
        },
      }),
      record: on({
        internal: true,
        args: Type.Object({ text: Type.String() }),
        run: ({ args, app }) => {
          app.results.push(args.text);
        },
      }),
    }),
    turns: { model: "default", system: "You keep a calendar." },
  });

/** Waits until `ready` is true, or fails after 10 s. */
async function until(ready: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error(`no ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const blockEvents = (log: readonly AgentEvent[]) =>
  log.flatMap((event) =>
    event.payload.type === "blocked" || event.payload.type === "unblocked"
      ? [event.payload]
      : [],
  );

test("served: a task's gated call logs blocked, a recheck wakes it, then unblocked", async () => {
  const gated = gatedRuntime();
  const agent = await serveApp(calendarApp(), {
    runtime: gated.runtime,
    // A slow poll, so only the recheck can wake the wait in this test; a
    // budget far above it.
    approvalWait: { pollMs: 60_000, budgetMs: 600_000 },
  });
  const served = await serveFetch(agent.fetch);
  closers.push(served.close);
  expect(
    (await new AgentClient({ baseUrl: served.url }).card()).agent.features,
  ).toEqual(["scene.v1", "blocks"]);
  const scene = await openScene(served.url);
  await scene.call("check");
  await scene.waitFor(
    () => blockEvents(scene.session.log).length === 1,
    "the blocked event",
  );
  expect(blockEvents(scene.session.log)).toEqual([
    {
      type: "blocked",
      blockId: "ap-1",
      kind: "approval",
      payload: { approvalId: "ap-1", card: CARD },
    },
  ]);
  const blocked = scene.session.log.find(
    (event) => event.payload.type === "blocked",
  );
  expect(blocked?.sender).toEqual({ kind: "agent" });
  expect(agent.server.openBlocks(scene.session.id)).toHaveLength(1);
  // The task shows the wait in the scene.
  await scene.waitFor(() => {
    const tasks = scene.slot("loop.tasks");
    return (
      Array.isArray(tasks) &&
      tasks.some((task) => isRecord(task) && task.status === "waiting")
    );
  }, "the waiting task");

  // The owner approves; the host sends recheck. Count the calls before the
  // command, so a retry that is quick cannot slip past the count.
  gated.approve();
  const before = gated.state.calls;
  await scene.session.recheck("ap-1");
  await scene.waitFor(
    () => blockEvents(scene.session.log).length === 2,
    "the unblocked event",
  );
  expect(gated.state.calls).toBe(before + 1);
  expect(blockEvents(scene.session.log)[1]).toEqual({
    type: "unblocked",
    blockId: "ap-1",
    kind: "approval",
    outcome: "completed",
    result: {
      content: [{ type: "text", text: "3 meetings" }],
      isError: false,
    },
  });
  await scene.waitFor(() => {
    const results = scene.slot("results");
    return Array.isArray(results) && results.length === 1;
  }, "the task's result");
  expect(scene.slot("results")).toEqual(["ok: 3 meetings"]);
  // No turn ran, and the block changed no turn's end.
  expect(
    scene.session.log.filter(
      (event) =>
        event.payload.type === "turnEnd" &&
        event.payload.stopReason === "blocked",
    ),
  ).toEqual([]);
  expect(agent.server.openBlocks(scene.session.id)).toEqual([]);
  await scene.close();
});

test("served: an adopted log's open block that no task waits on is closed as expired", async () => {
  const agent = await serveApp(calendarApp(), {
    runtime: gatedRuntime().runtime,
  });
  const served = await serveFetch(agent.fetch);
  closers.push(served.close);
  const client = new AgentClient({ baseUrl: served.url });
  const log: AgentEvent[] = [
    {
      sessionId: "s-adopted",
      sequence: 1,
      createdAt: new Date().toISOString(),
      sender: { kind: "agent" },
      payload: {
        type: "blocked",
        blockId: "ap-old",
        kind: "approval",
        payload: { approvalId: "ap-old" },
      },
    },
  ];
  const session = await client.resumeSession("s-adopted", log);
  expect(agent.server.openBlocks(session.id)).toEqual([]);
  await session.connect();
  await until(
    () => session.log.some((event) => event.payload.type === "unblocked"),
    "unblocked event",
  );
  const closed = session.log.find(
    (event) => event.payload.type === "unblocked",
  );
  expect(closed?.payload).toEqual({
    type: "unblocked",
    blockId: "ap-old",
    kind: "approval",
    outcome: "expired",
  });
  session.dispose();
});

test("testApp: a task's gated call blocks its chat, and a recheck wakes it", async () => {
  const gated = gatedRuntime();
  const t = await testApp(calendarApp(), {
    runtime: gated.runtime,
    approvalWait: { pollMs: 60_000, budgetMs: 600_000 },
  });
  void t.engine.dispatch("check", null, "scene", "s1");
  await until(() => t.blocks().length > 0, "block");
  expect(t.blocks()).toEqual([
    {
      type: "blocked",
      session: "s1",
      blockId: "ap-1",
      kind: "approval",
      payload: { approvalId: "ap-1", card: CARD },
    },
  ]);
  gated.approve();
  expect(t.recheck("ap-1")).toBe(true);
  await t.idle();
  expect(t.blocks()[1]).toMatchObject({
    type: "unblocked",
    blockId: "ap-1",
    outcome: "completed",
  });
  expect(t.view("results")).toEqual(["ok: 3 meetings"]);
  expect(t.recheck("ap-1")).toBe(false);
});

test("testApp: a task takes the session of its event, and its call blocks there only", async () => {
  const gated = gatedRuntime();
  const t = await testApp(calendarApp(), {
    sessions: ["s1", "s2"],
    runtime: gated.runtime,
    approvalWait: { pollMs: 60_000, budgetMs: 600_000 },
  });
  void t.engine.dispatch("check", null, "scene", "s2");
  await until(() => t.blocks("s2").length > 0, "block");
  expect(t.blocks("s1")).toEqual([]);
  expect(t.blocks("s2")[0]).toMatchObject({ type: "blocked", blockId: "ap-1" });
  // The waiting task shows in its own chat's scene only.
  const tasks = (session: string) => {
    const slot = t.view("loop.tasks", session);
    return Array.isArray(slot) ? slot : [];
  };
  await until(() => tasks("s2").length === 1, "task in s2");
  expect(tasks("s1")).toEqual([]);
  gated.approve();
  expect(t.recheck("ap-1", "s1")).toBe(false);
  expect(t.recheck("ap-1", "s2")).toBe(true);
  await t.idle();
  expect(t.blocks("s2")[1]).toMatchObject({
    type: "unblocked",
    outcome: "completed",
  });
  expect(t.blocks("s1")).toEqual([]);
});

test("testApp: each session has its own timers, which fire into it", async () => {
  const gated = gatedRuntime();
  gated.approve();
  const t = await testApp(calendarApp(), {
    sessions: ["s1", "s2"],
    now: "2026-11-11T09:00:00Z",
    runtime: gated.runtime,
  });
  await t.send("later", { at: Date.parse("2026-11-11T09:30:00Z") }, "s1");
  await t.send("later", { at: Date.parse("2026-11-11T09:45:00Z") }, "s2");
  await t.clock.advance("30m");
  expect(t.app.checks).toEqual(["s1"]);
  await t.clock.advance("15m");
  expect(t.app.checks).toEqual(["s1", "s2"]);
  expect(t.app.results).toEqual(["ok: 3 meetings", "ok: 3 meetings"]);
});

test("testApp: a closed session's timer does not fire", async () => {
  const gated = gatedRuntime();
  gated.approve();
  const t = await testApp(calendarApp(), {
    sessions: ["s1", "s2"],
    now: "2026-11-11T09:00:00Z",
    runtime: gated.runtime,
  });
  const at = Date.parse("2026-11-11T09:30:00Z");
  await t.send("later", { at }, "s1");
  await t.send("later", { at }, "s2");
  await t.close("s1");
  await t.clock.advance("1h");
  expect(t.app.checks).toEqual(["s2"]);
});

test("an event of no session cannot start a task", async () => {
  const t = await testApp(calendarApp(), { runtime: gatedRuntime().runtime });
  await expect(
    t.engine.dispatch("check", null, "scene", undefined),
  ).rejects.toThrow("cannot start a task");
  await t.idle();
  expect(t.blocks()).toEqual([]);
});

test("an app does not name a task's session", () => {
  /** Never called: only the type check reads it. */
  const startInAChat = (loop: Loop<unknown, unknown>) =>
    // @ts-expect-error: the loop sets the task's session, not the app.
    loop.task("Checking", async () => {}, { session: "s1" });
  expect(startInAChat).toBeInstanceOf(Function);
});

test("testApp: when the task's budget runs out, the call is an error and the block expires", async () => {
  const gated = gatedRuntime();
  const t = await testApp(calendarApp(), {
    runtime: gated.runtime,
    // The budget only has to run out: a slow runner makes it run out
    // sooner, never later.
    approvalWait: { pollMs: 5, budgetMs: 50 },
  });
  await t.send("check");
  expect(t.view("results")).toEqual([
    "error: The call to calendar is still waiting for the owner's approval; nothing ran.",
  ]);
  expect(t.blocks().map((event) => event.type)).toEqual([
    "blocked",
    "unblocked",
  ]);
  expect(t.blocks()[1]).toMatchObject({
    outcome: "expired",
    result: { isError: true },
  });
});

test("testApp: a call with no requestState stops without a retry", async () => {
  const gated = gatedRuntime(null);
  const t = await testApp(calendarApp(), {
    runtime: gated.runtime,
    approvalWait: { pollMs: 2, budgetMs: 50 },
  });
  await t.send("check");
  expect(gated.state.calls).toBe(1);
  expect(t.blocks()).toEqual([]);
  expect(t.view("results")).toEqual([expect.stringContaining("cannot resume")]);
});
