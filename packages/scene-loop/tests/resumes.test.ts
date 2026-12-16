// Long timers as the runtime's scheduled resumes (RuntimeMCP.md, "Scheduled
// resumes"; Portal.md, "Scheduled turns"). A timer less than two minutes
// away fires on the loop's own clock only. One two minutes or more away is
// also stored with `schedule_resume`, so that it fires when the sandbox
// sleeps: the resume arrives in its chat as a `trigger` prompt, runs the
// timer's event there and skips the turn. The first of the two fires the
// event; a timer that goes away cancels its resume.

import { expect, test } from "bun:test";
import {
  isRecord,
  type RuntimeToolOutcome,
  type RuntimeTools,
} from "@5d-tech/agent-core";
import { conversation, isResumeTrigger, sceneApp } from "@5d-tech/scene-loop";
import { testApp } from "@5d-tech/scene-loop/testing";
import type { AgentEvent, JsonObject } from "@portal-protocol/core/v1";
import { Type } from "typebox";
import { readTimerMark, resumePrompt } from "../src/resumes.ts";

const NOW = "2026-11-11T06:00:00.000Z";
const MINUTE = 60_000;

type Resume = { id: string; at: string; prompt: string };

/** What the fake runtime counts, and the owner's decision on
 * `schedule:resume`. */
type FakeRuntimeState = {
  scheduleCalls: number;
  listCalls: number;
  /** `schedule_resume` waits for the owner (requestable `schedule:resume`)
   * until `decision` is set. */
  gated: boolean;
  decision: "approve" | "deny" | undefined;
};

type FakeRuntimeOptions = {
  gated?: boolean;
  /** False: the runtime offers no resume tools. */
  tools?: boolean;
  pending?: Resume[];
  /** `list_scheduled_resumes` fails. */
  listFails?: boolean;
  /** The first this many `schedule_resume` calls fail (HTTP 503). */
  scheduleFails?: number;
  /** The time the runtime checks `at` against; a past one is refused. */
  now?: () => number;
};

/** A runtime with the three resume tools. */
function resumeRuntime(options: FakeRuntimeOptions = {}) {
  const pending: Resume[] = [...(options.pending ?? [])];
  const cancelled: string[] = [];
  const state: FakeRuntimeState = {
    scheduleCalls: 0,
    listCalls: 0,
    gated: options.gated === true,
    decision: undefined,
  };
  let next = pending.length;
  const runtime: RuntimeTools = {
    listTools: async () => {
      state.listCalls += 1;
      return options.tools === false
        ? []
        : [
            "schedule_resume",
            "list_scheduled_resumes",
            "cancel_scheduled_resume",
          ].map((name) => ({
            name,
            description: name,
            inputSchema: {},
            origin: "host" as const,
            connector: undefined,
            gated: name === "schedule_resume" && state.gated,
          }));
    },
    callTool: async (name, args) => {
      if (name === "schedule_resume") {
        state.scheduleCalls += 1;
        if (state.scheduleCalls <= (options.scheduleFails ?? 0))
          throw new Error("the runtime answered HTTP 503");
        if (state.gated && state.decision === undefined) {
          const waiting: RuntimeToolOutcome = {
            text: "",
            isError: false,
            awaitingApproval: true,
            requestState: "ap-resume",
            card: { title: "Set reminders that start this chat again" },
          };
          return waiting;
        }
        if (state.decision === "deny")
          return {
            text: "The owner declined.",
            isError: true,
            awaitingApproval: false,
          };
        if (options.now && new Date(String(args.at)).getTime() <= options.now())
          return {
            text: "That time has passed.",
            isError: true,
            awaitingApproval: false,
          };
        next += 1;
        const resume = {
          id: `r${next}`,
          at: String(args.at),
          prompt: String(args.prompt),
        };
        pending.push(resume);
        return {
          text: `Scheduled for ${resume.at}`,
          isError: false,
          awaitingApproval: false,
          structured: { id: resume.id, at: resume.at },
        };
      }
      if (name === "list_scheduled_resumes" && options.listFails)
        throw new Error("the runtime answered HTTP 503");
      if (name === "list_scheduled_resumes")
        return {
          text: "",
          isError: false,
          awaitingApproval: false,
          structured: { resumes: pending.map((resume) => ({ ...resume })) },
        };
      if (name === "cancel_scheduled_resume") {
        const index = pending.findIndex((resume) => resume.id === args.id);
        if (index !== -1) pending.splice(index, 1);
        cancelled.push(String(args.id));
        return {
          text: "",
          isError: false,
          awaitingApproval: false,
          structured: { cancelled: index !== -1 },
        };
      }
      throw new Error(`no tool ${name}`);
    },
    redeem: () => Promise.reject(new Error("not used")),
    park: () => {},
    isParked: () => false,
  };
  /** Takes a pending resume off the list, as the host does when it is
   * due. */
  const consume = (resume: Resume | undefined): string => {
    if (!resume) throw new Error("no pending resume");
    pending.splice(pending.indexOf(resume), 1);
    return resume.prompt;
  };
  return { runtime, pending, cancelled, state, consume };
}

type ReminderState = {
  reminders: { id: string; at: string }[];
  /** Each reminder that fired, with its session. */
  fired: string[];
  briefings: number;
};

/** A reminder app: `remind` sets a timer in the app state, `drop` removes
 * it, and a daily briefing fires at 07:30 local time. */
const reminderApp = (options: { daily?: boolean } = {}) =>
  sceneApp({
    title: "Reminders",
    html: "<!doctype html><title>Reminders</title>",
    state: {
      app: {
        load: (): ReminderState => ({
          reminders: [],
          fired: [],
          briefings: 0,
        }),
      },
    },
    timers: {
      due: ({ app }) =>
        app.reminders.map((reminder) => ({
          at: reminder.at,
          args: { id: reminder.id },
        })),
      briefing: () => (options.daily ? [{ daily: "07:30" }] : []),
    },
    events: (on) => ({
      remind: on({
        args: Type.Object({ id: Type.String(), at: Type.String() }),
        run: ({ args, app }) => {
          app.reminders.push(args);
        },
      }),
      drop: on({
        args: Type.Object({ id: Type.String() }),
        run: ({ args, app }) => {
          app.reminders = app.reminders.filter((r) => r.id !== args.id);
        },
      }),
      due: on({
        internal: true,
        args: Type.Object({ id: Type.String() }),
        run: ({ args, app, sessionId }) => {
          app.fired.push(`${args.id} in ${sessionId}`);
          app.reminders = app.reminders.filter((r) => r.id !== args.id);
        },
      }),
      briefing: on({
        internal: true,
        run: ({ app }) => {
          app.briefings += 1;
        },
      }),
    }),
    turns: { model: "default", system: "You keep reminders." },
  });

const inMinutes = (minutes: number) =>
  new Date(new Date(NOW).getTime() + minutes * MINUTE).toISOString();

test("a timer less than two minutes away fires on the local clock only", async () => {
  const rt = resumeRuntime();
  const t = await testApp(reminderApp(), { runtime: rt.runtime, now: NOW });
  await t.send("remind", { id: "tea", at: inMinutes(1) });
  expect(rt.state.scheduleCalls).toBe(0);
  await t.clock.advance("1m");
  expect(t.app.fired).toEqual(["tea in s1"]);
});

test("a long timer is a resume: it runs its event in its chat and skips the turn", async () => {
  const rt = resumeRuntime();
  const t = await testApp(reminderApp(), {
    runtime: rt.runtime,
    now: NOW,
    models: { complete: () => "should not run" },
  });
  await t.send("remind", { id: "call", at: inMinutes(30) });
  expect(rt.pending).toHaveLength(1);
  const [resume] = rt.pending;
  expect(resume?.at).toBe(inMinutes(30));
  expect(readTimerMark(resume?.prompt ?? "")).toEqual({
    event: "due",
    args: { id: "call" },
    at: new Date(inMinutes(30)).getTime(),
    daily: undefined,
    session: "s1",
  });

  // The sandbox slept: the local clock did not fire. The resume wakes it.
  t.clock.set(inMinutes(30));
  expect(await t.resume(rt.consume(resume))).toBe("skipped");
  expect(t.app.fired).toEqual(["call in s1"]);
  expect(t.turns()).toEqual([]);
  // The local clock does not fire it again.
  await t.clock.advance("1m");
  expect(t.app.fired).toEqual(["call in s1"]);
});

test("when the local clock fires first, the resume is cancelled, and a late one does nothing", async () => {
  const rt = resumeRuntime();
  const t = await testApp(reminderApp(), { runtime: rt.runtime, now: NOW });
  await t.send("remind", { id: "call", at: inMinutes(5) });
  const prompt = rt.pending[0]?.prompt ?? "";
  await t.clock.advance("5m");
  expect(t.app.fired).toEqual(["call in s1"]);
  expect(rt.cancelled).toEqual(["r1"]);
  expect(rt.pending).toEqual([]);
  // A resume the host had already started delivering.
  expect(await t.resume(prompt)).toBe("skipped");
  expect(t.app.fired).toEqual(["call in s1"]);
});

test("a timer that goes away cancels its resume, and a stale resume does nothing", async () => {
  const rt = resumeRuntime();
  const t = await testApp(reminderApp(), { runtime: rt.runtime, now: NOW });
  await t.send("remind", { id: "call", at: inMinutes(30) });
  const prompt = rt.pending[0]?.prompt ?? "";
  await t.send("drop", { id: "call" });
  expect(rt.cancelled).toEqual(["r1"]);
  expect(rt.pending).toEqual([]);
  t.clock.set(inMinutes(30));
  expect(await t.resume(prompt)).toBe("skipped");
  expect(t.app.fired).toEqual([]);
});

test("closing the chat cancels its resumes", async () => {
  const rt = resumeRuntime();
  const t = await testApp(reminderApp(), { runtime: rt.runtime, now: NOW });
  await t.send("remind", { id: "call", at: inMinutes(30) });
  await t.close("s1");
  expect(rt.cancelled).toEqual(["r1"]);
  expect(rt.pending).toEqual([]);
});

test("a resume that arrives after its chat closed does nothing", async () => {
  const rt = resumeRuntime();
  const t = await testApp(reminderApp(), { runtime: rt.runtime, now: NOW });
  await t.send("remind", { id: "call", at: inMinutes(30) });
  const prompt = rt.pending[0]?.prompt ?? "";
  await t.close("s1");
  t.clock.set(inMinutes(30));
  expect(await t.resume(prompt, "s1")).toBe("skipped");
  expect(t.app.fired).toEqual([]);
});

test("a resume the runtime failed to store is tried again at the next schedule, a few times at most", async () => {
  const rt = resumeRuntime({ scheduleFails: 1 });
  const t = await testApp(reminderApp(), { runtime: rt.runtime, now: NOW });
  await t.send("remind", { id: "call", at: inMinutes(30) });
  expect(rt.state.scheduleCalls).toBe(1);
  expect(rt.pending).toEqual([]);
  await t.send("remind", { id: "tea", at: inMinutes(60) });
  expect(rt.pending.map((resume) => resume.at).sort()).toEqual([
    inMinutes(30),
    inMinutes(60),
  ]);

  const down = resumeRuntime({ scheduleFails: 100 });
  const u = await testApp(reminderApp(), { runtime: down.runtime, now: NOW });
  await u.send("remind", { id: "call", at: inMinutes(30) });
  for (let i = 0; i < 5; i += 1) await u.send("drop", { id: `nothing-${i}` });
  expect(down.state.scheduleCalls).toBe(3);
});

test("a daily timer wakes a sleeping sandbox, then schedules the next day", async () => {
  const rt = resumeRuntime();
  const t = await testApp(reminderApp({ daily: true }), {
    runtime: rt.runtime,
    now: NOW,
  });
  await t.idle();
  expect(rt.pending).toHaveLength(1);
  const first = rt.pending[0];
  const mark = readTimerMark(first?.prompt ?? "");
  expect(mark?.event).toBe("briefing");
  expect(mark?.daily).toBe("07:30");
  const at = new Date(first?.at ?? "");
  expect([at.getHours(), at.getMinutes()]).toEqual([7, 30]);

  // The host wakes the agent a little late, past 07:30.
  t.clock.set(at.getTime() + MINUTE);
  expect(await t.resume(rt.consume(first))).toBe("skipped");
  expect(t.app.briefings).toBe(1);
  expect(rt.pending).toHaveLength(1);
  expect(new Date(rt.pending[0]?.at ?? "").getTime()).toBe(
    at.getTime() + 24 * 60 * MINUTE,
  );
});

test("after a restart, a pending resume is kept and a stale one is cancelled", async () => {
  const at = new Date(inMinutes(30)).getTime();
  const pending = (id: string, reminder: string): Resume => ({
    id,
    at: new Date(at).toISOString(),
    prompt:
      resumePrompt({
        event: "due",
        args: { id: reminder },
        at,
        daily: undefined,
        session: "s1",
      }) ?? "",
  });
  const rt = resumeRuntime({
    pending: [pending("old-1", "call"), pending("old-2", "gone")],
  });
  const app = reminderApp();
  const original = app.def.state.app.load;
  app.def.state.app.load = async () => ({
    ...(await original()),
    reminders: [{ id: "call", at: new Date(at).toISOString() }],
  });
  const t = await testApp(app, { runtime: rt.runtime, now: NOW });
  await t.idle();
  expect(rt.state.scheduleCalls).toBe(0);
  expect(rt.cancelled).toEqual(["old-2"]);
  expect(rt.pending.map((resume) => resume.id)).toEqual(["old-1"]);
});

test("without the resume tools, a long timer fires on the local clock", async () => {
  const rt = resumeRuntime({ tools: false });
  const t = await testApp(reminderApp(), { runtime: rt.runtime, now: NOW });
  await t.send("remind", { id: "call", at: inMinutes(30) });
  expect(rt.state.scheduleCalls).toBe(0);
  await t.clock.advance("30m");
  expect(t.app.fired).toEqual(["call in s1"]);
});

/** Waits until `ready` is true, or fails after 10 s. */
async function until(ready: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error(`no ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("without the grant, scheduling asks the owner in the timer's chat", async () => {
  const rt = resumeRuntime({ gated: true });
  const t = await testApp(reminderApp(), {
    runtime: rt.runtime,
    now: NOW,
    approvalWait: { pollMs: 60_000, budgetMs: 600_000 },
  });
  void t.send("remind", { id: "call", at: inMinutes(30) });
  await until(() => t.blocks().length === 1, "block");
  expect(t.blocks()[0]).toMatchObject({
    type: "blocked",
    blockId: "ap-resume",
    kind: "approval",
  });
  rt.state.decision = "approve";
  expect(t.recheck("ap-resume")).toBe(true);
  await t.idle();
  expect(t.blocks().at(-1)).toMatchObject({
    type: "unblocked",
    outcome: "completed",
  });
  expect(rt.pending).toHaveLength(1);
  // The scene does not list the registration as a task.
  expect(t.view("loop.tasks")).toEqual([]);
});

test("when the owner declines, long timers stay local and the owner is not asked again", async () => {
  const rt = resumeRuntime({ gated: true });
  const t = await testApp(reminderApp(), {
    runtime: rt.runtime,
    now: NOW,
    approvalWait: { pollMs: 60_000, budgetMs: 600_000 },
  });
  void t.send("remind", { id: "call", at: inMinutes(30) });
  await until(() => t.blocks().length === 1, "block");
  rt.state.decision = "deny";
  t.recheck("ap-resume");
  await t.idle();
  expect(t.blocks().at(-1)).toMatchObject({ outcome: "failed" });
  const calls = rt.state.scheduleCalls;
  await t.send("remind", { id: "later", at: inMinutes(60) });
  expect(rt.state.scheduleCalls).toBe(calls);
  expect(t.blocks()).toHaveLength(2);
  await t.clock.advance("30m");
  expect(t.app.fired).toEqual(["call in s1"]);
});

test("a resume the loop did not store is an ordinary turn", async () => {
  const rt = resumeRuntime();
  const t = await testApp(reminderApp(), {
    runtime: rt.runtime,
    now: NOW,
    models: { complete: () => "Here is your follow-up." },
  });
  expect(await t.resume("Follow up on the report.")).toBe("turn");
  expect(t.turns()).toEqual(["Follow up on the report."]);
});

test("a turn is a resume trigger only when its echo's sender says so", () => {
  const echo = (sender: JsonObject | undefined): AgentEvent => {
    const event: AgentEvent = {
      sessionId: "s1",
      payload: {
        type: "echoCommand",
        command: { type: "prompt", turnId: "t1", content: [] },
      },
    };
    if (isRecord(sender))
      event.sender =
        sender.handle === undefined
          ? { kind: String(sender.kind) }
          : { kind: String(sender.kind), handle: String(sender.handle) };
    return event;
  };
  expect(
    isResumeTrigger([echo({ kind: "trigger", handle: "resume" })], "t1"),
  ).toBe(true);
  expect(
    isResumeTrigger([echo({ kind: "trigger", handle: "cron" })], "t1"),
  ).toBe(false);
  expect(isResumeTrigger([echo({ kind: "user" })], "t1")).toBe(false);
  expect(isResumeTrigger([echo(undefined)], "t1")).toBe(false);
  expect(
    isResumeTrigger([echo({ kind: "trigger", handle: "resume" })], "t2"),
  ).toBe(false);
});

test("when the owner declines, timers already queued do not ask again", async () => {
  const rt = resumeRuntime({ gated: true });
  const t = await testApp(reminderApp(), {
    runtime: rt.runtime,
    now: NOW,
    approvalWait: { pollMs: 60_000, budgetMs: 600_000 },
  });
  for (const [id, minutes] of [
    ["a", 30],
    ["b", 40],
    ["c", 50],
  ] as const)
    void t.engine.dispatch(
      "remind",
      { id, at: inMinutes(minutes) },
      "scene",
      "s1",
    );
  await until(() => t.blocks().length === 1, "block");
  rt.state.decision = "deny";
  t.recheck("ap-resume");
  await t.idle();
  expect(t.blocks().map((event) => event.type)).toEqual([
    "blocked",
    "unblocked",
  ]);
  expect(rt.state.scheduleCalls).toBe(2);
});

test("a cancel does not wait behind an approval", async () => {
  const rt = resumeRuntime();
  const t = await testApp(reminderApp(), {
    runtime: rt.runtime,
    now: NOW,
    approvalWait: { pollMs: 60_000, budgetMs: 600_000 },
  });
  await t.send("remind", { id: "a", at: inMinutes(30) });
  expect(rt.pending.map((resume) => resume.id)).toEqual(["r1"]);
  rt.state.gated = true;
  void t.engine.dispatch(
    "remind",
    { id: "b", at: inMinutes(40) },
    "scene",
    "s1",
  );
  await until(() => t.blocks().length === 1, "block");
  void t.engine.dispatch("drop", { id: "a" }, "scene", "s1");
  await until(() => rt.cancelled.length === 1, "cancel");
  expect(rt.cancelled).toEqual(["r1"]);
  rt.state.decision = "approve";
  t.recheck("ap-resume");
  await t.idle();
  expect(rt.pending).toHaveLength(1);
});

test("an approval that comes after the timer's time is not a refusal", async () => {
  let now = new Date(NOW).getTime();
  const rt = resumeRuntime({ gated: true, now: () => now });
  const t = await testApp(reminderApp(), {
    runtime: rt.runtime,
    now: NOW,
    approvalWait: { pollMs: 60_000, budgetMs: 600_000 },
  });
  void t.engine.dispatch(
    "remind",
    { id: "a", at: inMinutes(3) },
    "scene",
    "s1",
  );
  await until(() => t.blocks().length === 1, "block");
  // The owner approves four minutes later.
  now += 4 * MINUTE;
  t.clock.set(now);
  rt.state.decision = "approve";
  t.recheck("ap-resume");
  await t.idle();
  expect(rt.pending).toEqual([]);
  // The next long timer is stored.
  await t.send("remind", {
    id: "b",
    at: new Date(now + 30 * MINUTE).toISOString(),
  });
  expect(rt.pending).toHaveLength(1);
});

test("an approval wait that runs out is not a refusal: the next timer asks again", async () => {
  const rt = resumeRuntime({ gated: true });
  const t = await testApp(reminderApp(), {
    runtime: rt.runtime,
    now: NOW,
    approvalWait: { pollMs: 5, budgetMs: 10 },
  });
  await t.send("remind", { id: "a", at: inMinutes(30) });
  expect(t.blocks().at(-1)).toMatchObject({ outcome: "expired" });
  const calls = rt.state.scheduleCalls;
  await t.send("remind", { id: "b", at: inMinutes(40) });
  expect(rt.state.scheduleCalls).toBeGreaterThan(calls);
});

test("when the pending resumes cannot be read, no resume is stored until the next start", async () => {
  const rt = resumeRuntime({ listFails: true });
  const t = await testApp(reminderApp(), { runtime: rt.runtime, now: NOW });
  await t.send("remind", { id: "a", at: inMinutes(30) });
  expect(rt.state.scheduleCalls).toBe(0);
  await t.clock.advance("30m");
  expect(t.app.fired).toEqual(["a in s1"]);
});

test("the runtime's tools are listed once per start", async () => {
  const rt = resumeRuntime();
  const t = await testApp(reminderApp(), { runtime: rt.runtime, now: NOW });
  for (const id of ["a", "b", "c"])
    await t.send("remind", { id, at: inMinutes(30) });
  expect(rt.pending).toHaveLength(3);
  expect(rt.state.listCalls).toBe(1);
});

test("the model does not read the timers' resumes in the conversation", () => {
  const prompt = (
    turnId: string,
    text: string,
    sender: AgentEvent["sender"],
  ): AgentEvent => {
    const event: AgentEvent = {
      sessionId: "s1",
      payload: {
        type: "echoCommand",
        command: {
          type: "prompt",
          turnId,
          content: [{ type: "text", text }],
        },
      },
    };
    if (sender) event.sender = sender;
    return event;
  };
  const timer =
    resumePrompt({
      event: "due",
      args: { id: "a" },
      at: new Date(NOW).getTime(),
      daily: undefined,
      session: "s1",
    }) ?? "";
  const resume = { kind: "trigger", handle: "resume" };
  const history = [
    prompt("t1", "Hello", undefined),
    prompt("t2", timer, resume),
    prompt("t3", "Follow up on the report.", resume),
    prompt("t4", "Now", undefined),
  ];
  expect(conversation(history, "t4").messages).toEqual([
    { role: "user", content: "Hello" },
    { role: "user", content: "Follow up on the report." },
  ]);
});
