// Testing an app without a server or a browser: send events as the scene
// would, type into the chat, move the clock, and read the views, the notes,
// the cues and what the model was asked.
//
//   const t = await testApp(app, { models: { complete: () => "Hi." } });
//   await t.send("todo.add", { text: "milk" });
//   expect(t.view("todos")).toEqual([{ text: "milk", done: false }]);
//   expect(t.turns()).toEqual([]);

import type {
  ApprovalWaitPolicy,
  ChatMessage,
  RuntimeTools,
} from "@5d-tech/agent-core";
import type {
  AgentEvent,
  BlockResult,
  JsonObject,
  JsonValue,
  ToolCallHandle,
} from "@portal-protocol/core/v1";
import type { App } from "./app.ts";
import { explain } from "./explain.ts";
import { type Clock, LoopEngine, SCENE_CHANGED } from "./loop.ts";
import type { Models, RawAnswer } from "./models.ts";
import type { ModelReply, Questions, ReasoningEffort } from "./types.ts";

/** A scripted model reply: its text, or tool calls to make. */
/** Whether the model is at the first step of a turn: the last message is
 * the person's (or the loop's) input, not a tool result or a note of what
 * changed in the scene. A scripted model branches on it. */
export function firstStep(
  messages: readonly { role: string; content?: unknown }[],
): boolean {
  const last = messages.at(-1);
  return (
    last?.role === "user" && !String(last.content).startsWith(SCENE_CHANGED)
  );
}

export type FakeReply =
  | string
  | { text?: string; calls: { name: string; args?: JsonObject }[] };

/** A scripted decision: the option chosen, the score, P(yes), or an
 * option with its probability (to test an unsure decision). */
export type FakeDecision =
  | string
  | number
  | { choice: string; probability: number };

/** Scripted decisions, by question name. */
export type FakeDecisions = Record<string, FakeDecision>;

/** A family view's members, by key. */
export type ViewFamily = ReadonlyMap<string, JsonValue>;

export type FakeModels = {
  /** Default: "OK." `tools` are the tool names the model was offered. */
  complete?(
    alias: string,
    messages: ChatMessage[],
    tools: string[],
  ): FakeReply | Promise<FakeReply>;
  /** By question name. */
  decide?(alias: string, state: JsonValue, questions: Questions): FakeDecisions;
};

export type Completion = {
  alias: string;
  messages: ChatMessage[];
  tools: string[];
  /** `turns.reasoningEffort` and `turns.maxTokens`, on a turn's calls. */
  reasoningEffort: ReasoningEffort | undefined;
  maxTokens: number | undefined;
};

/** A clock that moves only when the test moves it. */
class TestClock implements Clock {
  #now: number;
  #timers: { at: number; fn: () => void; id: number }[] = [];
  #next = 0;
  constructor(now: number) {
    this.#now = now;
  }
  now() {
    return this.#now;
  }
  after(ms: number, fn: () => void) {
    const id = this.#next++;
    this.#timers.push({ at: this.#now + ms, fn, id });
    return () => {
      this.#timers = this.#timers.filter((timer) => timer.id !== id);
    };
  }
  /** The earliest timer due by `until`, taken off the list. */
  takeDue(until: number) {
    const due = this.#timers
      .filter((timer) => timer.at <= until)
      .sort((a, b) => a.at - b.at || a.id - b.id)[0];
    if (!due) return undefined;
    this.#timers = this.#timers.filter((timer) => timer !== due);
    this.#now = Math.max(this.#now, due.at);
    return due;
  }
  set(now: number) {
    this.#now = now;
  }
}

/** "30m", "2h", "10s", "1d", or milliseconds. */
function duration(span: string | number): number {
  const ms = Number(span);
  if (!Number.isNaN(ms)) return ms;
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/u.exec(String(span));
  if (!match) throw new Error(`not a duration: ${span}`);
  const unit = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[
    match[2] ?? "ms"
  ];
  return Number(match[1]) * (unit ?? 1);
}

/** A tool call card that records nothing. */
const quietCard = (): ToolCallHandle => ({
  toolCallId: crypto.randomUUID(),
  inProgress: () => {},
  complete: () => {},
  fail: () => {},
  block: () => {},
});

/** The loop's models over a script; each call is added to `completions`. */
export function fakeModels(
  fake: FakeModels,
  completions: Completion[] = [],
): Models {
  return {
    complete: async (alias, request): Promise<ModelReply> => {
      const tools = (request.tools ?? []).flatMap((tool) => {
        const fn = tool.function;
        return fn instanceof Object && !Array.isArray(fn) && "name" in fn
          ? [String(fn.name)]
          : [];
      });
      completions.push({
        alias,
        messages: structuredClone(request.messages),
        tools,
        reasoningEffort: request.reasoningEffort,
        maxTokens: request.maxTokens,
      });
      const reply =
        (await fake.complete?.(alias, request.messages, tools)) ?? "OK.";
      if (!(reply instanceof Object))
        return {
          text: reply,
          calls: [],
          echo: { role: "assistant", content: reply },
        };
      const calls = reply.calls.map((call) => ({
        callId: crypto.randomUUID(),
        name: call.name,
        args: call.args ?? {},
      }));
      return {
        text: reply.text ?? "",
        calls,
        echo: {
          role: "assistant",
          content: reply.text ?? null,
          tool_calls: calls.map((call) => ({
            id: call.callId,
            type: "function",
            function: { name: call.name, arguments: JSON.stringify(call.args) },
          })),
        },
      };
    },
    decide: async (alias, request) => {
      if (!fake.decide)
        throw new Error(`no decision is scripted for "${alias}"`);
      const given = fake.decide(alias, request.state, request.questions);
      const answers: Record<string, RawAnswer> = {};
      for (const [name, question] of Object.entries(request.questions)) {
        const value = given[name];
        if (value === undefined) continue;
        if (question.type === "noul") answers[name] = { noul: Number(value) };
        else if (question.type === "score")
          answers[name] = {
            score: Number(value),
            probabilities: {},
            confidence: 1,
          };
        else {
          const choice = value instanceof Object ? value.choice : String(value);
          const p = value instanceof Object ? value.probability : 1;
          answers[name] = {
            choice,
            probabilities: { [choice]: p },
            confidence: p,
          };
        }
      }
      return answers;
    },
  };
}

export type TestAppOptions = {
  models?: FakeModels;
  /** The open sessions; default one, "s1". */
  sessions?: string[];
  /** The clock's start: an ISO time or milliseconds. Default now. */
  now?: string | number;
  /** Lets the model's `bash` tools run real commands (`turns.shell`). */
  shell?: boolean;
  /** The runtime's tools, for `turns.runtime` and `task.runtime`; a fake. */
  runtime?: RuntimeTools;
  /** How turns and tasks wait for the owner's approval. Pass a short
   * `pollMs`; keep `budgetMs` far above the polls a test needs. */
  approvalWait?: ApprovalWaitPolicy;
};

/** A block event of a task (Portal.md, "Blocks"), as `testApp` records
 * it. */
export type TestBlockEvent =
  | {
      type: "blocked";
      session: string;
      blockId: string;
      kind: string;
      payload: JsonObject;
    }
  | {
      type: "unblocked";
      session: string;
      blockId: string;
      outcome: string;
      result: BlockResult | undefined;
    };

/** Runs `app` in memory (see the file comment). */
export async function testApp<A, S>(
  app: App<A, S>,
  options: TestAppOptions = {},
) {
  // A copy: `close` takes a session out.
  const sessions = [...(options.sessions ?? ["s1"])];
  const first = sessions[0] ?? "s1";
  const clock = new TestClock(
    options.now === undefined ? Date.now() : new Date(options.now).getTime(),
  );
  const completions: Completion[] = [];
  const slots = new Map<string, Map<string, JsonValue>>(
    sessions.map((id) => [id, new Map()]),
  );
  const notes = new Map<string, string[]>(sessions.map((id) => [id, []]));
  const pendingNotes = new Map<string, string[]>(
    sessions.map((id) => [id, []]),
  );
  const history = new Map<string, ChatMessage[]>(
    sessions.map((id) => [id, []]),
  );
  const said: { session: string; text: string }[] = [];
  const cues: { session: string; name: string; data: JsonValue }[] = [];
  const toolCalls: { session: string; name: string; args: JsonObject }[] = [];
  const handlers = new Map<
    string,
    (data: JsonValue) => JsonValue | Promise<JsonValue>
  >();
  const busy = new Set<string>();
  /** Files published, by "session:path". */
  const files = new Map<string, Uint8Array>();
  const engine = new LoopEngine(
    app,
    fakeModels(options.models ?? {}, completions),
    {
      clock,
      shell: options.shell ? { cwd: undefined } : undefined,
      runtime: options.runtime,
      approvalWait: options.approvalWait,
    },
  );
  /** The block events of tasks, in order, and the waits for a recheck. */
  const blockEvents: TestBlockEvent[] = [];
  const usedBlocks = new Set<string>();
  const openBlocks = new Set<string>();
  const recheckWaits = new Map<string, Set<() => void>>();

  /** Runs one turn as a host does: the person's prompt or the loop's. */
  const runTurn = async (session: string, turnId: string, text: string) => {
    busy.add(session);
    const before = [...(history.get(session) ?? [])];
    const notesNow = pendingNotes.get(session)?.splice(0) ?? [];
    history.get(session)?.push({ role: "user", content: text });
    try {
      await engine.onTurn({
        sessionId: session,
        turnId,
        text,
        history: before,
        notes: notesNow,
        voice: {
          signal: AbortSignal.timeout(60_000),
          say: (line) => {
            said.push({ session, text: line });
            history.get(session)?.push({ role: "assistant", content: line });
          },
          toolCall: (name, args) => {
            toolCalls.push({ session, name, args });
            return quietCard();
          },
          takeSteering: () => [],
          unblock: (blockId, outcome): AgentEvent => ({
            sessionId: session,
            payload: { type: "unblocked", blockId, kind: "approval", outcome },
          }),
          waitForRecheck: (_blockId, ms) =>
            new Promise((resolve) => setTimeout(() => resolve(false), ms)),
        },
      });
    } finally {
      busy.delete(session);
    }
  };

  await engine.start({
    sessions: () => sessions,
    slot: (session, name, value) => slots.get(session)?.set(name, value),
    note: (session, text) => {
      notes.get(session)?.push(text);
      pendingNotes.get(session)?.push(text);
    },
    cue: (session, name, data) => cues.push({ session, name, data }),
    request: async (_session, name, data) => {
      const handler = handlers.get(name);
      if (!handler) throw new Error(`the scene does not handle ${name}`);
      return handler(data);
    },
    file: async (session, path, bytes) => {
      files.set(`${session}:${path}`, bytes);
      return `files:${path}`;
    },
    startTurn: (session, text) => {
      if (busy.has(session)) return undefined;
      const turnId = crypto.randomUUID();
      void runTurn(session, turnId, text);
      return turnId;
    },
    block: (session, blockId, kind, payload) => {
      const key = `${session} ${blockId}`;
      if (usedBlocks.has(key)) return false;
      usedBlocks.add(key);
      openBlocks.add(key);
      blockEvents.push({ type: "blocked", session, blockId, kind, payload });
      return true;
    },
    unblock: (session, blockId, outcome, result) => {
      if (!openBlocks.delete(`${session} ${blockId}`)) return;
      blockEvents.push({
        type: "unblocked",
        session,
        blockId,
        outcome,
        result,
      });
    },
    waitForRecheck: (session, blockId, ms, signal) =>
      new Promise((resolve) => {
        const key = `${session} ${blockId}`;
        const waits = recheckWaits.get(key) ?? new Set();
        recheckWaits.set(key, waits);
        const finish = (rechecked: boolean) => {
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          waits.delete(wake);
          resolve(rechecked);
        };
        const wake = () => finish(true);
        const onAbort = () => finish(false);
        const timer = setTimeout(() => finish(false), ms);
        waits.add(wake);
        signal.addEventListener("abort", onAbort, { once: true });
      }),
  });
  for (const session of sessions)
    engine.sync(session, (name, value) => slots.get(session)?.set(name, value));

  const t = {
    engine,
    /** The app state now. */
    get app(): A {
      return engine.app;
    },
    /** Sends an event as the scene does, and waits for everything it
     * started (turns and tasks included) to finish. */
    async send(
      name: string,
      args: JsonValue = null,
      session = first,
    ): Promise<JsonValue> {
      const reply = await engine.dispatch(name, args, "scene", session);
      await engine.settled();
      return reply;
    },
    /** Types into the chat box, and waits for the turn and what it
     * started. */
    async prompt(text: string, session = first): Promise<void> {
      if (busy.has(session)) throw new Error("a turn is already active");
      await runTurn(session, crypto.randomUUID(), text);
      await engine.settled();
    },
    /** Delivers a scheduled resume, as the runtime does when it is due: a
     * prompt of sender `{ kind: "trigger", handle: "resume" }`. A long
     * timer's resume runs its event and is "skipped" (no model turn);
     * another resume is an ordinary "turn". */
    async resume(text: string, session = first): Promise<"skipped" | "turn"> {
      if (await engine.resumed(session, text)) {
        await engine.settled();
        return "skipped";
      }
      await t.prompt(text, session);
      return "turn";
    },
    /** A view's value in a session's scene. */
    view(name: string, session = first): JsonValue | undefined {
      return slots.get(session)?.get(name);
    },
    /** A family's members, by key (members set to null left out). */
    family(name: string, session = first): ViewFamily {
      const members = new Map<string, JsonValue>();
      for (const [slot, value] of slots.get(session) ?? [])
        if (slot.startsWith(`${name}:`) && value !== null)
          members.set(slot.slice(name.length + 1), value);
      return members;
    },
    notes: (session = first) => [...(notes.get(session) ?? [])],
    /** What the agent said in the chat, code and model alike. */
    said: (session = first) =>
      said.filter((line) => line.session === session).map((line) => line.text),
    cues: (name: string, session = first) =>
      cues
        .filter((cue) => cue.name === name && cue.session === session)
        .map((cue) => cue.data),
    toolCalls: (session = first) =>
      toolCalls.filter((call) => call.session === session),
    /** Every model call: turns, workers and task completions. */
    completions: () => [...completions],
    /** The input of each conversation turn the model ran. */
    turns: () =>
      completions
        .filter(
          (call) =>
            call.messages[0]?.content?.startsWith(app.def.turns.system) &&
            firstStep(call.messages),
        )
        .map((call) => {
          const last = call.messages.at(-1);
          let text = last && "content" in last ? String(last.content) : "";
          // The input without the notes and the scene before it.
          for (const prefix of ["Since your last turn:", "The scene shows:"])
            if (text.startsWith(prefix))
              text = text.slice(text.indexOf("\n\n") + 2);
          return text;
        }),
    /** Answers the agent's `request`s of this name, as the scene would. */
    handle(
      name: string,
      fn: (data: JsonValue) => JsonValue | Promise<JsonValue>,
    ) {
      handlers.set(name, fn);
    },
    clock: {
      now: () => clock.now(),
      /** Sets the time without firing timers. */
      set: (time: string | number) => clock.set(new Date(time).getTime()),
      /** Moves time on, firing each timer due on the way, in order. */
      async advance(span: string | number) {
        const until = clock.now() + duration(span);
        for (;;) {
          const due = clock.takeDue(until);
          if (!due) break;
          due.fn();
          await engine.settled();
        }
        clock.set(until);
        await engine.settled();
      },
    },
    /** The block events of tasks' runtime calls that waited for an
     * approval, in order. */
    blocks: (session = first) =>
      blockEvents.filter((event) => event.session === session),
    /** Sends `recheck` for an open block, as the host does once the owner
     * decided: the task's next retry runs at once. False, as the server's
     * `unknown-block`, when the block is not open. */
    recheck(blockId: string, session = first): boolean {
      const key = `${session} ${blockId}`;
      if (!openBlocks.has(key)) return false;
      for (const wake of [...(recheckWaits.get(key) ?? [])]) wake();
      return true;
    },
    /** Closes a chat, as the host does: its turns, tasks and timers stop,
     * and the modules' `close` hooks run. */
    async close(session: string): Promise<void> {
      const index = sessions.indexOf(session);
      if (index === -1) throw new Error(`there is no open session ${session}`);
      sessions.splice(index, 1);
      engine.closeSession(session);
      await engine.settled();
    },
    /** Waits for running events, turns and tasks. */
    idle: () => engine.settled(),
    /** The app's event table, with what each event did in this test. */
    explain: () => explain(app, engine.observed),
  };
  return t;
}
