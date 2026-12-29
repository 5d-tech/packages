// The event loop. One queue for the whole app: events run one at a time, so
// handlers change state without locks. After each event the loop saves the
// app state, runs the views for every open session and sends what changed,
// works out the timers again, and starts the turns handlers asked for.
//
// The loop does not know Portal: a host (serve.ts, or testing.ts) gives it
// the open sessions, slots, notes, cues and requests, and starts turns.

import {
  type ApprovalWaitPolicy,
  approvalBlockBody,
  type ChatMessage,
  clip,
  createRuntimeRound,
  DEFAULT_APPROVAL_WAIT,
  isRecord,
  type PendingToolCall,
  type RuntimeRound,
  type RuntimeToolOutcome,
  type RuntimeTools,
  readNumber,
  readString,
  resumableOutcome,
  runtimeToolDefinitions,
  type TurnVoice,
} from "@5d-tech/agent-core";
import type {
  BlockResult,
  JsonObject,
  JsonValue,
  ToolCallHandle,
} from "@portal-protocol/core/v1";
import { parseJsonText, textBlock } from "@portal-protocol/core/v1";
import { type TSchema, Type } from "typebox";
import { type App, BUILT_IN, mismatch, schemaJson } from "./app.ts";
import type { Models, RawAnswer } from "./models.ts";
import {
  LONG_TIMER_MS,
  MAX_RESUME_ATTEMPTS,
  RESUME_TOOLS,
  readTimerMark,
  resumePrompt,
} from "./resumes.ts";
import { interpreters, markedEvent, markerHelp, runShell } from "./shell.ts";
import type {
  Answers,
  AnyEventDef,
  AppDef,
  EventContext,
  ForModel,
  Loop,
  Origin,
  Questions,
  Reply,
  RuntimeResult,
  Scope,
  Task,
  TaskRuntime,
  TimerSpec,
  TurnOptions,
  TurnRun,
} from "./types.ts";

/** What the loop needs from wherever the app is served. */
export type Host = {
  /** The sessions whose scene is open. */
  sessions(): string[];
  slot(sessionId: string, name: string, value: JsonValue): void;
  note(sessionId: string, text: string): void;
  cue(sessionId: string, name: string, data: JsonValue): void;
  request(
    sessionId: string,
    name: string,
    data: JsonValue,
    signal: AbortSignal | undefined,
  ): Promise<JsonValue>;
  /** Publishes a session file; returns its `files:` reference. */
  file(
    sessionId: string,
    path: string,
    bytes: Uint8Array,
    mimeType: string | undefined,
  ): Promise<string>;
  /** Starts a turn whose input is `text`, and returns its id; undefined
   * while the session is busy. The host then calls `onTurn`. */
  startTurn(sessionId: string, text: string): string | undefined;
  /** Opens a block of no turn in a session (Portal.md, "Blocks"), for a
   * task's call that waits for the owner's approval. False when the
   * session cannot take it: the ID was used before, or the session is
   * gone. */
  block(
    sessionId: string,
    blockId: string,
    kind: string,
    payload: JsonObject,
  ): boolean;
  /** Closes a block that `block` opened. A session that is gone is not an
   * error. */
  unblock(
    sessionId: string,
    blockId: string,
    outcome: string,
    result?: BlockResult,
  ): void;
  /** Waits for a `recheck` of the block, at most `ms`: true on a recheck,
   * false when `ms` passes or `signal` aborts. */
  waitForRecheck(
    sessionId: string,
    blockId: string,
    ms: number,
    signal: AbortSignal,
  ): Promise<boolean>;
};

/** Time, for timers; tests pass one they move by hand. */
export type Clock = {
  now(): number;
  /** Runs `fn` after `ms`; returns a cancel. */
  after(ms: number, fn: () => void): () => void;
};

export const systemClock: Clock = {
  now: () => Date.now(),
  after: (ms, fn) => {
    const handle = setTimeout(fn, ms);
    return () => clearTimeout(handle);
  },
};

/** The part of a host's turn the model's turn uses. */
export type Voice = {
  signal: AbortSignal;
  say(text: string): void;
  toolCall(toolName: string, input: JsonObject, title?: string): ToolCallHandle;
  /** Input the person sent to steer the running turn. */
  takeSteering(): string[];
} & Pick<TurnVoice, "unblock" | "waitForRecheck">;

/** A turn the host started, for `onTurn`. */
export type TurnInput = {
  sessionId: string;
  turnId: string;
  /** The prompt's text. */
  text: string;
  voice: Voice;
  /** The conversation before this turn. */
  history: ChatMessage[];
  /** Notes left since the model's last turn. */
  notes: string[];
};

type TurnRequest = {
  id: string;
  input: string;
  model: string | undefined;
  context: string | undefined;
  key: string | undefined;
};

/** The turn a prompt handler asked for, to run in the prompt's own turn. */
type PromptTurn = { inline: TurnRequest | undefined };

/** Every slot a session's scene should have, and the views that threw. */
type ViewSlots = { slots: Map<string, JsonValue>; failed: string[] };

type ActiveTurn = { id: string; abort: AbortController; steer: string[] };

type SessionTurns = {
  queue: TurnRequest[];
  active: ActiveTurn | undefined;
  /** Set while the prompt handler runs: its first `turn` runs in the
   * prompt's own turn. */
  inPrompt: PromptTurn | undefined;
  retrying: boolean;
};

type TaskStatus = "running" | "waiting" | "done" | "failed" | "cancelled";

type TaskRecord = {
  id: string;
  label: string;
  /** Every task belongs to one chat. */
  sessionId: string;
  key: string | undefined;
  status: TaskStatus;
  progress: string | undefined;
  error: string | undefined;
  controller: AbortController;
  /** What is left of the task's approval wait budget, shared by every
   * runtime call the task makes, as a turn's is. */
  approvalMs: number;
};

/** A timer occurrence stored in the runtime as a scheduled resume. */
type RemoteTimer = {
  session: string;
  /** When it is due (ms since the epoch). */
  at: number;
  /** The runtime's id, once `schedule_resume` stored it. */
  id: string | undefined;
  /** Aborts the registration (and its wait for the owner's approval) when
   * the timer goes away first. */
  controller: AbortController;
};

/** One wanted timer, as `#schedule` works it out. */
type WantedTimer = {
  event: string;
  args: JsonValue;
  at: number | undefined;
  every: number | undefined;
  daily: string | undefined;
  session: string;
};

/** A wanted timer with a time: an `at` or `daily` one. */
type TimedTimer = WantedTimer & { at: number };

/** The key of one timer: `at 1700000000000` for one occurrence, or `every
 * 5000`. The same timer of two sessions is two timers. */
function timerKey(
  event: string,
  when: string,
  args: JsonValue,
  session: string,
): string {
  return `${event} ${when} ${JSON.stringify(args)} in ${JSON.stringify(session)}`;
}

/** An event as the loop runs it: arguments checked before `run`. */
type AnyEvent<A, S> = {
  description?: string;
  args?: TSchema;
  internal?: boolean;
  run(
    ctx: EventContext<JsonValue, A, S>,
    loop: Loop<A, S>,
  ): Reply | Promise<Reply>;
};

/** How long to wait before starting a turn again in a busy session. */
const RETRY_MS = 100;
/** A task's call result, as the block's `unblocked` shows it. */
const BLOCK_RESULT_MAX_CHARS = 4_000;
/** setTimeout's longest delay. */
const MAX_DELAY_MS = 2_147_483_647;
/** Finished tasks a scene still sees. */
const KEEP_FINISHED = 20;
const MAX_ROUNDS = 8;
/** A foreground command's limit, unless the model asks for another. */
const BASH_TIMEOUT_MS = 30_000;
/** How the message that tells the model what changed mid-turn starts. */
export const SCENE_CHANGED = "Since your last step, the scene changed:";
/** The model's tool that reads the scene's views. */
const VIEW_SCENE = "view_scene";
const BASH_OUTPUT_KEEP = 8_000;

/** Where shell commands run, if the host allows them. */
export type ShellAccess = { readonly cwd: string | undefined };

/** A value as JSON: what a handler or a view returned. */
export function toJson(value: Reply): JsonValue {
  if (value === undefined) return null;
  return parseJsonText(JSON.stringify(value)) ?? null;
}

/** What went wrong, as text. */
function message<T>(error: T): string {
  return error instanceof Error ? error.message : String(error);
}

/** Event names become tool names: `todo.add` is `todo_add`. */
export const toolName = (event: string) => event.replaceAll(".", "_");

/** The next local `HH:MM` after `now`. */
function nextDaily(time: string, now: number): number | undefined {
  const match = /^(\d{1,2}):(\d{2})$/u.exec(time);
  if (!match) return undefined;
  const next = new Date(now);
  next.setHours(Number(match[1]), Number(match[2]), 0, 0);
  if (next.getTime() <= now) next.setDate(next.getDate() + 1);
  return next.getTime();
}

/** Waits `ms`, or rejects when `signal` aborts. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
  });
}

/** The outcome of a call whose approval wait ran out: an error that says
 * the call still waits, and that nothing ran. */
function stillWaiting(
  outcome: RuntimeToolOutcome,
  name: string,
): RuntimeToolOutcome {
  return {
    ...outcome,
    text: `The call to ${name} is still waiting for the owner's approval; nothing ran.`,
    isError: true,
  };
}

/** The default turn: ask, answer tool calls, ask again. */
async function toolLoop(run: TurnRun, maxRounds: number): Promise<void> {
  for (let round = 0; round < maxRounds; round += 1) {
    for (const text of run.steering())
      run.messages.push({ role: "user", content: text });
    const reply = await run.complete(run.messages);
    if (reply.calls.length === 0 || !reply.echo) {
      run.say(reply.text.trim() || "(The model gave no answer.)");
      return;
    }
    if (reply.text.trim()) run.say(reply.text.trim());
    run.messages.push(reply.echo);
    for (const call of reply.calls) run.messages.push(await run.answer(call));
  }
  run.say("I ran out of steps. Ask me again in smaller parts.");
}

export class LoopEngine<A, S> {
  readonly #def: AppDef<A, S>;
  readonly #events: Readonly<Record<string, AnyEventDef<A, S>>>;
  /** Raised once started, and when a chat closes (modules' hooks). */
  readonly #starts: readonly string[];
  readonly #closes: readonly string[];
  readonly #models: Models;
  readonly #runtime: RuntimeTools | undefined;
  readonly #approvalWait: ApprovalWaitPolicy;
  readonly #clock: Clock;
  readonly #shell: ShellAccess | undefined;
  /** The interpreters the shell has, found at start. */
  #interpreters: string[] = [];
  #host: Host | undefined;
  /** The app state, once loaded. Boxed: an app may keep no state. */
  #app: { state: A } | undefined;
  readonly #sessionStates = new Map<string, S | undefined>();
  #chain: Promise<void> = Promise.resolve();
  /** The JSON of each slot last sent, by session. */
  readonly #sent = new Map<string, Map<string, string>>();
  readonly #turns = new Map<string, SessionTurns>();
  /** The request whose turn the host is starting now, by session. */
  readonly #starting = new Map<string, TurnRequest>();
  /** Requests whose turn started but did not reach `onTurn` yet. */
  readonly #started = new Map<string, TurnRequest>();
  readonly #tasks = new Map<string, TaskRecord>();
  readonly #timers = new Map<string, () => void>();
  readonly #fired = new Set<string>();
  /** Long timers stored in the runtime as scheduled resumes, by timer
   * key. The local clock fires them too; the first one fires the event. */
  readonly #remote = new Map<string, RemoteTimer>();
  /** Adopting the pending resumes, then storing new ones, one at a time:
   * the owner is asked for `schedule:resume` once, not once per timer.
   * Cancels do not wait here. */
  #resumeChain: Promise<void> = Promise.resolve();
  /** The runtime's tool names, listed once per start: a tool for resumes
   * is listed whether it is granted or requestable. */
  #runtimeNames: Promise<Set<string>> | undefined;
  /** No resumes are stored until the next start: the runtime has no resume
   * tools, or the pending ones could not be read, so a new one could be a
   * duplicate. Long timers stay on the local clock. */
  #resumesOff = false;
  /** Sessions where the owner did not approve `schedule_resume`: their
   * long timers stay on the local clock, and the owner is not asked
   * again. */
  readonly #resumesRefused = new Set<string>();
  /** Failed calls to store a timer's resume, by timer key: a failure is
   * tried again at the next schedule, up to `MAX_RESUME_ATTEMPTS`. */
  readonly #resumeAttempts = new Map<string, number>();
  /** Work still running: events, turns, tasks and retries. */
  readonly #running = new Set<Promise<void>>();
  /** What each event did so far, for `explain`. */
  readonly observed = new Map<string, Set<string>>();

  constructor(
    app: App<A, S>,
    models: Models,
    options: {
      runtime?: RuntimeTools | undefined;
      /** How turns and tasks wait for the owner to approve a runtime call.
       * Defaults to @5d-tech/agent-core's `DEFAULT_APPROVAL_WAIT`; tests pass a short
       * one. */
      approvalWait?: ApprovalWaitPolicy | undefined;
      clock?: Clock;
      /** Lets the model run shell commands, when the app asks for them
       * (`turns.shell`). Give it only inside a sandbox. */
      shell?: ShellAccess | undefined;
    } = {},
  ) {
    this.#def = app.def;
    this.#events = app.events;
    this.#starts = app.starts;
    this.#closes = app.closes;
    this.#models = models;
    const runtime = options.runtime;
    const observe = app.def.onToolCall;
    this.#runtime =
      runtime && observe
        ? {
            listTools: (signal) => {
              observe("mcp", "tools/list", {});
              return runtime.listTools(signal);
            },
            callTool: (name, args, signal) => {
              observe("mcp", name, args);
              return runtime.callTool(name, args, signal);
            },
            redeem: (name, args, state, signal) => {
              observe("mcp", name, args);
              return runtime.redeem(name, args, state, signal);
            },
            park: (name, args, state) => runtime.park(name, args, state),
            isParked: (name, args) => runtime.isParked(name, args),
          }
        : runtime;
    this.#approvalWait = options.approvalWait ?? DEFAULT_APPROVAL_WAIT;
    this.#clock = options.clock ?? systemClock;
    this.#shell = app.def.turns.shell ? options.shell : undefined;
  }

  /** Loads the app state and starts the timers. */
  async start(host: Host): Promise<void> {
    this.#host = host;
    this.#app = { state: await this.#def.state.app.load() };
    if (this.#shell) this.#interpreters = await interpreters(this.#shell);
    // The resumes stored before a restart (a sandbox that slept), so that
    // a long timer is not stored twice and a stale one is cancelled.
    if (this.#runtime) this.#adoptResumes(this.#runtime);
    this.#schedule();
    // Modules pick up what a restart interrupted. A failure is logged; the
    // agent still starts.
    for (const event of this.#starts)
      await this.dispatch(event, null, "resume", undefined).catch(
        (error: Error) =>
          console.error(`scene-loop: ${event} failed: ${message(error)}`),
      );
  }

  /** The app state now (tests read it). */
  get app(): A {
    if (this.#app === undefined) throw new Error("the loop has not started");
    return this.#app.state;
  }

  get #out(): Host {
    if (!this.#host) throw new Error("the loop has not started");
    return this.#host;
  }

  // ── Events ──────────────────────────────────────────────────────────

  /** Raises an event; it runs after the events before it. */
  dispatch(
    name: string,
    args: JsonValue,
    origin: Origin,
    sessionId: string | undefined,
  ): Promise<JsonValue> {
    const id = crypto.randomUUID();
    return this.#enqueue(() =>
      this.#runEvent(name, args, origin, sessionId, id),
    );
  }

  /** Runs `fn` in its turn in the queue, then does the after-event work. */
  #enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#chain.then(async () => {
      try {
        return await fn();
      } finally {
        await this.#afterEvent();
      }
    });
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.#chain = settled;
    this.#track(settled);
    return run;
  }

  async #afterEvent(): Promise<void> {
    try {
      await this.#def.state.app.save?.(this.app);
    } catch (error) {
      console.error(`scene-loop: saving the state failed: ${message(error)}`);
    }
    this.renderAll();
    this.#schedule();
    for (const sessionId of this.#turns.keys()) this.#pump(sessionId);
  }

  #eventDef(name: string): AnyEvent<A, S> | undefined {
    if (name === BUILT_IN.cancel)
      return {
        args: Type.Object({ id: Type.String() }),
        run: ({ args }) => {
          const id = isRecord(args) ? readString(args.id) : undefined;
          const task = id === undefined ? undefined : this.#tasks.get(id);
          task?.controller.abort(new Error("cancelled"));
          return { cancelled: task !== undefined };
        },
      };
    if (!Object.hasOwn(this.#events, name)) return undefined;
    const def = this.#events[name];
    // SAFETY: every caller checks the arguments against the event's schema
    // before `run`, so `run` gets the type its schema gives.
    return def as AnyEvent<A, S> | undefined;
  }

  async #runEvent(
    name: string,
    args: JsonValue,
    origin: Origin,
    sessionId: string | undefined,
    id: string,
  ): Promise<JsonValue> {
    const def = this.#eventDef(name);
    if (!def) throw new Error(`there is no event ${name}`);
    if (
      def.internal &&
      (origin === "scene" || origin === "tool" || origin === "shell")
    )
      throw new Error(`${name} is raised only by the agent's code`);
    const wrong = mismatch(def.args, args);
    if (wrong) throw new Error(`${name}: ${wrong}`);
    this.observed.set(name, this.observed.get(name) ?? new Set());
    const value = await def.run(
      { ...this.#scope(sessionId), args, origin },
      this.#loopFor(name, sessionId, id),
    );
    return toJson(value);
  }

  #loopFor(
    event: string,
    sessionId: string | undefined,
    id: string,
  ): Loop<A, S> {
    const mark = (effect: string) => {
      const seen = this.observed.get(event) ?? new Set<string>();
      seen.add(effect);
      this.observed.set(event, seen);
    };
    return {
      id,
      sessionId,
      note: (text, options) => {
        mark("note");
        for (const target of this.#targets(options?.to, sessionId))
          this.#out.note(target, text);
      },
      turn: (input, options) => {
        mark("turn");
        return this.#turn(options?.session ?? sessionId, input, options);
      },
      task: (label, work, options) => {
        mark("task");
        // The task belongs to this event's session: the app never names
        // one.
        if (sessionId === undefined)
          throw new Error(
            "this event has no session, so it cannot start a task",
          );
        return this.#task(label, work, sessionId, options?.key);
      },
      emit: (name, args) => {
        mark(`emit ${name}`);
        return this.#runEvent(name, args ?? null, "emit", sessionId, id);
      },
      decide: (model, state, questions) => {
        mark("decide");
        return this.#decide(model, state, questions, undefined);
      },
      cue: (name, data, options) => {
        mark("cue");
        for (const target of this.#targets(options?.to, sessionId))
          this.#out.cue(target, name, data ?? null);
      },
      request: (name, data) => {
        mark("request");
        if (sessionId === undefined)
          return Promise.reject(new Error("this event has no session"));
        return this.#out.request(sessionId, name, data, undefined);
      },
      file: (path, bytes, mimeType) => {
        mark("file");
        if (sessionId === undefined)
          return Promise.reject(new Error("this event has no session"));
        return this.#out.file(sessionId, path, bytes, mimeType);
      },
      sessions: () => this.#out.sessions(),
    };
  }

  /** Who hears a note or a cue. */
  #targets(to: string | undefined, sessionId: string | undefined): string[] {
    if (to === "all") return this.#out.sessions();
    if (to !== undefined) return [to];
    return sessionId === undefined ? this.#out.sessions() : [sessionId];
  }

  async #decide<Q extends Questions>(
    model: string,
    state: JsonValue,
    questions: Q,
    signal: AbortSignal | undefined,
  ): Promise<Answers<Q>> {
    const raw = await this.#models.decide(model, {
      state,
      questions,
      signal: signal ?? AbortSignal.timeout(60_000),
    });
    const answers: Record<string, RawAnswer> = {};
    for (const [name, question] of Object.entries(questions)) {
      const answer = raw[name];
      const fits =
        answer !== undefined &&
        (question.type === "choice"
          ? "choice" in answer
          : question.type === "score"
            ? "score" in answer
            : "noul" in answer);
      if (!answer || !fits)
        throw new Error(
          `the decision model gave no ${question.type} answer to ${name}`,
        );
      answers[name] = answer;
    }
    // SAFETY: each answer was checked above to be of its question's type,
    // which is what `Answers<Q>` maps each name to.
    return answers as Answers<Q>;
  }

  // ── State and views ─────────────────────────────────────────────────

  #session(sessionId: string): S | undefined {
    if (!this.#sessionStates.has(sessionId))
      this.#sessionStates.set(sessionId, this.#def.state.session?.());
    return this.#sessionStates.get(sessionId);
  }

  #scope(sessionId: string | undefined): Scope<A, S> {
    return {
      app: this.app,
      session: sessionId === undefined ? undefined : this.#session(sessionId),
      sessionId,
    };
  }

  /** Every slot this session's scene should have now. Views that threw
   * are in `failed`, and keep what they had. */
  /** The views the model reads (`model` on a view), as text by slot. */
  #modelViews(sessionId: string): Map<string, string> {
    const scope = this.#scope(sessionId);
    const out = new Map<string, string>();
    const text = (model: ForModel, value: JsonValue) =>
      model === true ? JSON.stringify(value) : model(value);
    for (const [name, view] of Object.entries(this.#def.views ?? {})) {
      if (!view.model) continue;
      try {
        if (view.family)
          for (const [key, value] of Object.entries(view.of(scope)))
            out.set(`${name}:${key}`, text(view.model, toJson(value)));
        else out.set(name, text(view.model, toJson(view.of(scope))));
      } catch (error) {
        console.error(
          `scene-loop: the view ${name} failed for the model: ${message(error)}`,
        );
      }
    }
    return out;
  }

  #slots(sessionId: string): ViewSlots {
    const slots = new Map<string, JsonValue>();
    const failed: string[] = [];
    const scope = this.#scope(sessionId);
    for (const [name, view] of Object.entries(this.#def.views ?? {})) {
      try {
        if (view.family)
          for (const [key, value] of Object.entries(view.of(scope)))
            slots.set(`${name}:${key}`, toJson(value));
        else slots.set(name, toJson(view.of(scope)));
      } catch (error) {
        failed.push(name);
        console.error(`scene-loop: the view ${name} failed: ${message(error)}`);
      }
    }
    slots.set(
      BUILT_IN.tasks,
      [...this.#tasks.values()]
        .filter((task) => task.sessionId === sessionId)
        .map((task) => ({
          id: task.id,
          label: task.label,
          status: task.status,
          progress: task.progress ?? null,
          error: task.error ?? null,
        })),
    );
    const turns = this.#turns.get(sessionId);
    slots.set(BUILT_IN.turn, {
      active: turns?.active !== undefined,
      queued: turns?.queue.length ?? 0,
    });
    return { slots, failed };
  }

  /** Sends this session's slots that changed. */
  #render(
    sessionId: string,
    send: (name: string, value: JsonValue) => void,
  ): void {
    const sent = this.#sent.get(sessionId) ?? new Map<string, string>();
    const { slots, failed } = this.#slots(sessionId);
    for (const [name, value] of slots) {
      const json = JSON.stringify(value);
      if (sent.get(name) === json) continue;
      send(name, value);
      sent.set(name, json);
    }
    // A family member that went away is set to null.
    for (const name of [...sent.keys()]) {
      if (slots.has(name) || !name.includes(":")) continue;
      if (failed.some((view) => name.startsWith(`${view}:`))) continue;
      send(name, null);
      sent.delete(name);
    }
    this.#sent.set(sessionId, sent);
  }

  /** Sends every open session what changed. */
  renderAll(): void {
    for (const sessionId of this.#out.sessions()) {
      try {
        this.#render(sessionId, (name, value) =>
          this.#out.slot(sessionId, name, value),
        );
      } catch (error) {
        console.error(
          `scene-loop: session ${sessionId}: the views did not reach the scene: ${message(error)}`,
        );
      }
    }
  }

  /** Sends a newly installed or reloaded scene every slot, and arms the
   * session's timers. */
  sync(sessionId: string, send: (name: string, value: JsonValue) => void) {
    this.#sent.delete(sessionId);
    this.#render(sessionId, send);
    this.#schedule();
  }

  /** Forgets a closed session: its turns stop, its tasks are cancelled,
   * and its timers stop. The host has taken it out of `sessions()`. */
  closeSession(sessionId: string): void {
    const turns = this.#turns.get(sessionId);
    turns?.active?.abort.abort(new Error("the session closed"));
    for (const task of this.#tasks.values())
      if (task.sessionId === sessionId)
        task.controller.abort(new Error("the session closed"));
    this.#turns.delete(sessionId);
    this.#sent.delete(sessionId);
    for (const [key, remote] of this.#remote)
      if (remote.session === sessionId) this.#unregister(key);
    this.#schedule();
    // Modules stop their work for the chat; its state goes after them.
    const closed = this.#closes.map((event) =>
      this.dispatch(event, null, "close", sessionId).catch((error: Error) =>
        console.error(`scene-loop: ${event} failed: ${message(error)}`),
      ),
    );
    this.#track(
      Promise.all(closed).then(() => {
        this.#sessionStates.delete(sessionId);
      }),
    );
  }

  // ── Timers ──────────────────────────────────────────────────────────

  /** Runs `fn` at `at`, past setTimeout's longest delay too. */
  #at(at: number, fn: () => void): () => void {
    let cancel = () => {};
    const arm = () => {
      const wait = at - this.#clock.now();
      if (wait > MAX_DELAY_MS) cancel = this.#clock.after(MAX_DELAY_MS, arm);
      else cancel = this.#clock.after(Math.max(0, wait), fn);
    };
    arm();
    return () => cancel();
  }

  /** Fires a timer's event; the promise settles when the event ran and
   * the state was saved. */
  #fire(
    key: string,
    event: string,
    args: JsonValue,
    session: string,
  ): Promise<void> {
    this.#timers.get(key)?.();
    this.#timers.delete(key);
    this.#fired.add(key);
    // It fired here first: the runtime's resume is not needed any more.
    this.#unregister(key);
    return this.dispatch(event, args, "timer", session).then(
      () => undefined,
      (error) =>
        console.error(
          `scene-loop: the timer ${event} failed: ${message(error)}`,
        ),
    );
  }

  /** The specs of one timer event in one session, or none when they
   * throw. */
  #specs(event: string, session: string): readonly TimerSpec[] {
    const specsOf = this.#def.timers?.[event];
    if (!specsOf) return [];
    try {
      return specsOf(this.#scope(session));
    } catch (error) {
      console.error(
        `scene-loop: the timers of ${event} in ${session} failed: ${message(error)}`,
      );
      return [];
    }
  }

  /** Works out the timers from state again, for each open session: keeps
   * those still wanted, cancels the rest (a closed session's too), and arms
   * new ones. Each timer fires its event into its own session. A timer two
   * minutes or more away is also stored in the runtime as a scheduled
   * resume, so that it fires when the sandbox sleeps. */
  #schedule(): void {
    if (!this.#host || !this.#app) return;
    const now = this.#clock.now();
    const wanted = new Map<string, WantedTimer>();
    const sessions = this.#out.sessions();
    for (const session of sessions) {
      for (const event of Object.keys(this.#def.timers ?? {})) {
        for (const spec of this.#specs(event, session)) {
          const args = toJson(spec.args ?? null);
          if ("every" in spec) {
            wanted.set(timerKey(event, `every ${spec.every}`, args, session), {
              event,
              args,
              at: undefined,
              every: Math.max(1, spec.every),
              daily: undefined,
              session,
            });
            continue;
          }
          const daily = "daily" in spec ? spec.daily : undefined;
          const at =
            "at" in spec
              ? new Date(spec.at).getTime()
              : nextDaily(daily ?? "", now);
          if (at === undefined || Number.isNaN(at)) {
            console.error(`scene-loop: a timer of ${event} has no valid time`);
            continue;
          }
          const key = timerKey(event, `at ${at}`, args, session);
          if (!this.#fired.has(key))
            wanted.set(key, {
              event,
              args,
              at,
              every: undefined,
              daily,
              session,
            });
        }
      }
    }
    for (const [key, cancel] of this.#timers)
      if (!wanted.has(key)) {
        cancel();
        this.#timers.delete(key);
      }
    // A resume of an open chat whose timer went away is cancelled. One that
    // is due now is left to arrive: the loop may have restarted just before
    // it, and the timer is worked out again when it does.
    for (const [key, remote] of this.#remote)
      if (
        !wanted.has(key) &&
        sessions.includes(remote.session) &&
        remote.at > now
      )
        this.#unregister(key);
    for (const [key, timer] of wanted) {
      const { at: due } = timer;
      if (
        this.#runtime &&
        due !== undefined &&
        due - now >= LONG_TIMER_MS &&
        !this.#remote.has(key) &&
        !this.#resumesOff &&
        !this.#resumesRefused.has(timer.session)
      )
        this.#register(key, { ...timer, at: due }, this.#runtime);
      if (this.#timers.has(key)) continue;
      const { event, args, at, every, session } = timer;
      if (every !== undefined) {
        let cancel = () => {};
        const arm = () => {
          cancel = this.#clock.after(every, () => {
            arm();
            this.dispatch(event, args, "timer", session).catch((error) =>
              console.error(
                `scene-loop: the timer ${event} failed: ${message(error)}`,
              ),
            );
          });
        };
        arm();
        this.#timers.set(key, () => cancel());
      } else if (at !== undefined)
        this.#timers.set(
          key,
          this.#at(at, () => void this.#fire(key, event, args, session)),
        );
    }
  }

  // ── Scheduled resumes (see resumes.ts) ──────────────────────────────

  /** Queues work on the resume chain. A failure is logged, except one
   * whose `signal` aborted: its timer went away, which is not a failure. */
  #resumeWork(
    work: () => Promise<void>,
    signal: AbortSignal | undefined = undefined,
  ): void {
    const run = this.#resumeChain.then(work).catch((error) => {
      if (signal?.aborted) return;
      console.error(`scene-loop: a scheduled resume failed: ${message(error)}`);
    });
    this.#resumeChain = run;
    this.#track(run);
  }

  /** The runtime's tool names, listed once per start. */
  #names(runtime: RuntimeTools): Promise<Set<string>> {
    this.#runtimeNames ??= runtime
      .listTools(AbortSignal.timeout(60_000))
      .then((tools) => new Set(tools.map((tool) => tool.name)));
    return this.#runtimeNames;
  }

  /** Stops storing resumes until the next start, and says why. */
  #resumesOffBecause(reason: string): void {
    if (!this.#resumesOff)
      console.error(
        `scene-loop: ${reason}, so long timers fire only while the agent runs`,
      );
    this.#resumesOff = true;
  }

  /** Stores one long timer occurrence in the runtime. Without the
   * `schedule:resume` grant, the call asks the owner in the timer's chat,
   * as a task's gated call does. When the runtime has no such tool, or the
   * owner does not approve, the timer stays on the local clock. */
  #register(key: string, timer: TimedTimer, runtime: RuntimeTools): void {
    const remote: RemoteTimer = {
      session: timer.session,
      at: timer.at,
      id: undefined,
      controller: new AbortController(),
    };
    this.#remote.set(key, remote);
    const { signal } = remote.controller;
    // A runtime that failed (not the owner's no) is asked again at the
    // next schedule, a few times at most.
    const retryLater = () => {
      const attempts = (this.#resumeAttempts.get(key) ?? 0) + 1;
      this.#resumeAttempts.set(key, attempts);
      if (attempts < MAX_RESUME_ATTEMPTS && this.#remote.get(key) === remote)
        this.#remote.delete(key);
    };
    this.#resumeWork(async () => {
      // Gone already, adopted from before a restart, or the owner declined
      // while this one waited its turn.
      if (
        signal.aborted ||
        remote.id !== undefined ||
        this.#resumesOff ||
        this.#resumesRefused.has(timer.session)
      )
        return;
      const prompt = resumePrompt(timer);
      if (prompt === undefined) {
        console.error(
          `scene-loop: the timer ${timer.event} has arguments too large for a scheduled resume; it fires only while the agent runs`,
        );
        return;
      }
      const record: TaskRecord = {
        id: crypto.randomUUID(),
        label: `Schedule ${timer.event}`,
        sessionId: timer.session,
        key: undefined,
        status: "running",
        progress: undefined,
        error: undefined,
        controller: remote.controller,
        approvalMs: this.#approvalWait.budgetMs,
      };
      // Not in `#tasks`: the scene does not list it. A wait for the
      // owner's approval is a block in the chat.
      let outcome: RuntimeToolOutcome;
      try {
        outcome = await this.#useWithApproval(
          record,
          runtime,
          RESUME_TOOLS.schedule,
          { prompt, at: new Date(timer.at).toISOString() },
        );
      } catch (error) {
        if (!signal.aborted) retryLater();
        throw error;
      }
      const id = readString(outcome.structured?.id);
      if (outcome.isError || outcome.awaitingApproval || id === undefined) {
        // The owner was asked and said no. Not when the wait ran out (the
        // next timer asks again), nor when the approval came after the
        // timer's time, which the runtime refuses as past.
        const asked = record.approvalMs < this.#approvalWait.budgetMs;
        if (asked && !outcome.awaitingApproval && timer.at > this.#clock.now())
          this.#resumesRefused.add(timer.session);
        else if (!asked) retryLater();
        console.error(
          `scene-loop: the timer ${timer.event} was not scheduled in the runtime, so it fires only while the agent runs: ${outcome.text}`,
        );
        return;
      }
      remote.id = id;
      this.#resumeAttempts.delete(key);
      // It went away while the call ran.
      if (this.#remote.get(key) !== remote)
        await this.#cancelResume(runtime, id);
    }, signal);
  }

  /** Forgets one long timer occurrence, and cancels its resume in the
   * runtime at once: a cancel does not wait behind an approval. A resume
   * still being stored is cancelled when its call returns. */
  #unregister(key: string): void {
    const remote = this.#remote.get(key);
    if (!remote) return;
    this.#remote.delete(key);
    remote.controller.abort(new Error("the timer went away"));
    const runtime = this.#runtime;
    if (!runtime || remote.id === undefined) return;
    this.#track(
      this.#cancelResume(runtime, remote.id).catch((error) =>
        console.error(
          `scene-loop: cancelling a scheduled resume failed: ${message(error)}`,
        ),
      ),
    );
  }

  async #cancelResume(runtime: RuntimeTools, id: string): Promise<void> {
    await runtime.callTool(
      RESUME_TOOLS.cancel,
      { id },
      AbortSignal.timeout(60_000),
    );
  }

  /** Reads the chat's pending resumes, as stored before a restart: each
   * one of this loop's timers is known again by its key, and the next
   * `#schedule` cancels those whose timer went away. When they cannot be
   * read, no resume is stored until the next start: a new one could be a
   * duplicate. Runs first on the resume chain, before any registration. */
  #adoptResumes(runtime: RuntimeTools): void {
    this.#resumeWork(async () => {
      let resumes: JsonValue | undefined;
      try {
        const names = await this.#names(runtime);
        if (
          !names.has(RESUME_TOOLS.schedule) ||
          !names.has(RESUME_TOOLS.list)
        ) {
          this.#resumesOffBecause(
            `the runtime has no ${RESUME_TOOLS.schedule}`,
          );
          return;
        }
        const outcome = await runtime.callTool(
          RESUME_TOOLS.list,
          {},
          AbortSignal.timeout(60_000),
        );
        if (!outcome.isError && !outcome.awaitingApproval)
          resumes = outcome.structured?.resumes;
      } catch (error) {
        this.#resumesOffBecause(
          `the pending resumes could not be read (${message(error)})`,
        );
        return;
      }
      if (!Array.isArray(resumes)) {
        this.#resumesOffBecause("the pending resumes could not be read");
        return;
      }
      for (const entry of resumes) {
        if (!isRecord(entry)) continue;
        const id = readString(entry.id);
        const mark = readTimerMark(readString(entry.prompt) ?? "");
        if (id === undefined || !mark) continue;
        const key = timerKey(
          mark.event,
          `at ${mark.at}`,
          mark.args,
          mark.session,
        );
        const known = this.#remote.get(key);
        if (known) {
          known.id ??= id;
          continue;
        }
        this.#remote.set(key, {
          session: mark.session,
          at: mark.at,
          id,
          controller: new AbortController(),
        });
      }
      this.#schedule();
    });
  }

  /**
   * A scheduled resume arrived (a prompt of sender `{ kind: "trigger",
   * handle: "resume" }`). When its text is one of this loop's timers, the
   * timer's event runs in this session, as if the local clock fired it,
   * and the answer is true: the host's turn has nothing more to do. It
   * runs once: not when the local clock fired it first, nor when its timer
   * went away while the agent slept. False for a resume the loop did not
   * store (one the model asked for): that is an ordinary turn. The
   * promise settles once the event ran and the state was saved, so the
   * host's turn ends after the timer's work.
   */
  async resumed(sessionId: string, text: string): Promise<boolean> {
    const mark = readTimerMark(text);
    if (!mark || !this.#app) return false;
    const key = timerKey(mark.event, `at ${mark.at}`, mark.args, sessionId);
    // Consumed: there is nothing to cancel.
    this.#remote.delete(key);
    if (this.#fired.has(key)) return true;
    // Its chat closed while the resume was on its way.
    if (!this.#out.sessions().includes(sessionId)) {
      this.#fired.add(key);
      return true;
    }
    const json = JSON.stringify(mark.args);
    const wanted = this.#specs(mark.event, sessionId).some(
      (spec) =>
        JSON.stringify(toJson(spec.args ?? null)) === json &&
        (("at" in spec && new Date(spec.at).getTime() === mark.at) ||
          ("daily" in spec && spec.daily === mark.daily)),
    );
    if (wanted) await this.#fire(key, mark.event, mark.args, sessionId);
    else this.#fired.add(key);
    return true;
  }

  // ── Tasks ───────────────────────────────────────────────────────────

  #task(
    label: string,
    work: (task: Task<A, S>) => Promise<void>,
    sessionId: string,
    key: string | undefined,
  ): string {
    if (key !== undefined)
      for (const task of this.#tasks.values())
        if (
          task.key === key &&
          (task.status === "running" || task.status === "waiting")
        )
          return task.id;
    const record: TaskRecord = {
      id: crypto.randomUUID(),
      label,
      sessionId,
      key,
      status: "running",
      progress: undefined,
      error: undefined,
      controller: new AbortController(),
      approvalMs: this.#approvalWait.budgetMs,
    };
    this.#tasks.set(record.id, record);
    const api = this.#taskApi(record);
    const done = (async () => {
      // After the handler that started it.
      await Promise.resolve();
      try {
        await work(api);
        record.status = "done";
      } catch (error) {
        if (record.controller.signal.aborted) record.status = "cancelled";
        else {
          record.status = "failed";
          record.error = message(error);
          console.error(
            `scene-loop: the task "${label}" failed: ${record.error}`,
          );
          for (const target of this.#targets(undefined, sessionId))
            this.#out.note(
              target,
              `The task "${label}" failed: ${record.error}`,
            );
        }
      } finally {
        record.progress = undefined;
        this.#prune();
        this.renderAll();
      }
    })();
    this.#track(done);
    return record.id;
  }

  /** Keeps the newest finished tasks only. */
  #prune(): void {
    const finished = [...this.#tasks.values()].filter(
      (task) => task.status !== "running" && task.status !== "waiting",
    );
    for (const task of finished.slice(0, -KEEP_FINISHED))
      this.#tasks.delete(task.id);
  }

  #taskApi(record: TaskRecord): Task<A, S> {
    const { sessionId } = record;
    const signal = record.controller.signal;
    const models = this.#models;
    return {
      id: record.id,
      sessionId,
      signal,
      progress: (text) => {
        record.progress = text;
        this.renderAll();
      },
      state: () =>
        structuredClone({
          app: this.app,
          session: this.#session(sessionId),
        }),
      emit: (name, args) => {
        signal.throwIfAborted();
        return this.dispatch(name, args ?? null, "task", sessionId);
      },
      run: async (worker, input) => {
        const system = worker.format
          ? `${worker.system}\n\n${worker.format}`
          : worker.system;
        const reply = await models.complete(worker.model, {
          signal,
          messages: [
            { role: "system", content: system },
            {
              role: "user",
              content: readString(input) ?? JSON.stringify(input),
            },
          ],
        });
        return worker.parse(reply.text);
      },
      complete: (model, messages) =>
        models.complete(model, { messages, signal }),
      decide: (model, state, questions) =>
        this.#decide(model, state, questions, signal),
      request: (name, data) => this.#out.request(sessionId, name, data, signal),
      file: (path, bytes, mimeType) =>
        this.#out.file(sessionId, path, bytes, mimeType),
      runtime: this.#runtime
        ? this.#taskRuntime(record, this.#runtime)
        : undefined,
    };
  }

  #taskRuntime(record: TaskRecord, runtime: RuntimeTools): TaskRuntime {
    const signal = record.controller.signal;
    return {
      tools: async () =>
        (await runtime.listTools(signal)).map((tool) => ({
          name: tool.name,
          description: tool.description,
        })),
      use: async (name, args) => {
        const outcome = await this.#useWithApproval(
          record,
          runtime,
          name,
          args,
        );
        const result: RuntimeResult = {
          text: outcome.text,
          isError: outcome.isError,
        };
        if (outcome.structured) result.structured = outcome.structured;
        if (outcome.images) result.images = outcome.images;
        return result;
      },
    };
  }

  /**
   * One runtime call of a task, with the wait for the owner's approval that
   * a gated call needs. It paces its retries as a turn's round does
   * (@5d-tech/agent-core's `createRuntimeRound`): one retry in flight, one every
   * `pollMs`, at once on a `recheck`, and the task's budget loses the time
   * that really passed, so a recheck from anyone cannot use up the owner's
   * time to decide.
   *
   * While it waits, the call is a block of no turn in the task's own
   * session (Portal.md, "Blocks"): its `blocked` event carries the
   * runtime's approval card unchanged, a `recheck` wakes the next retry, and
   * its `unblocked` event carries the outcome. Every task belongs to one
   * chat, so the block is in that chat only: an approval belongs to one
   * chat. A call whose approval already had a block only polls. A wait
   * without a request state ends the call immediately.
   *
   * When the budget runs out, the call ends as an error result that says
   * it still waits; nothing ran.
   */
  async #useWithApproval(
    record: TaskRecord,
    runtime: RuntimeTools,
    name: string,
    args: JsonObject,
  ): Promise<RuntimeToolOutcome> {
    const signal = record.controller.signal;
    const wait = this.#approvalWait;
    let outcome = resumableOutcome(await runtime.callTool(name, args, signal));
    if (!outcome.awaitingApproval || record.approvalMs < wait.pollMs)
      return outcome.awaitingApproval ? stillWaiting(outcome, name) : outcome;
    const { sessionId } = record;
    const approvalId =
      runtime.pendingApproval?.(name, args)?.approvalId ?? outcome.requestState;
    const blockId =
      approvalId !== undefined &&
      this.#out.block(
        sessionId,
        approvalId,
        "approval",
        approvalBlockBody(approvalId, outcome.card),
      )
        ? approvalId
        : undefined;
    const close = (closing: string, result?: BlockResult) => {
      if (blockId !== undefined)
        this.#out.unblock(sessionId, blockId, closing, result);
    };
    record.status = "waiting";
    record.progress = `Waiting for your approval to use ${name}`;
    this.renderAll();
    try {
      while (outcome.awaitingApproval && record.approvalMs >= wait.pollMs) {
        const started = Date.now();
        if (blockId !== undefined)
          await this.#out.waitForRecheck(
            sessionId,
            blockId,
            wait.pollMs,
            signal,
          );
        else await sleep(wait.pollMs, signal);
        signal.throwIfAborted();
        record.approvalMs -= Math.max(1, Date.now() - started);
        outcome = resumableOutcome(await runtime.callTool(name, args, signal));
      }
    } catch (error) {
      if (signal.aborted) close("cancelled");
      else
        close("failed", {
          output: { error: clip(message(error), 2_000) },
          isError: true,
        });
      throw error;
    } finally {
      if (record.status === "waiting") {
        record.status = "running";
        record.progress = undefined;
        this.renderAll();
      }
    }
    if (outcome.awaitingApproval) {
      close("expired", {
        output: { error: "still waiting for the owner's approval" },
        isError: true,
      });
      return stillWaiting(outcome, name);
    }
    if (outcome.isError)
      close("failed", {
        output: { error: clip(outcome.text, 2_000) },
        isError: true,
      });
    else
      close("completed", {
        content: [textBlock(clip(outcome.text, BLOCK_RESULT_MAX_CHARS))],
        isError: false,
      });
    return outcome;
  }

  // ── Turns ───────────────────────────────────────────────────────────

  #turnsOf(sessionId: string): SessionTurns {
    const known = this.#turns.get(sessionId);
    if (known) return known;
    const turns: SessionTurns = {
      queue: [],
      active: undefined,
      inPrompt: undefined,
      retrying: false,
    };
    this.#turns.set(sessionId, turns);
    return turns;
  }

  #turn(
    sessionId: string | undefined,
    input: string,
    options: TurnOptions | undefined,
  ): string {
    if (sessionId === undefined)
      throw new Error(
        "this event has no session: pass { session } to loop.turn",
      );
    const turns = this.#turnsOf(sessionId);
    const mode = options?.mode ?? "queue";
    const request: TurnRequest = {
      id: crypto.randomUUID(),
      input,
      model: options?.model,
      context: options?.context,
      key: options?.key,
    };
    if (mode === "steer" && turns.active) {
      turns.active.steer.push(input);
      return turns.active.id;
    }
    if (turns.inPrompt && !turns.inPrompt.inline) {
      turns.inPrompt.inline = request;
      return request.id;
    }
    if (mode === "replace" && request.key !== undefined)
      turns.queue = turns.queue.filter((queued) => queued.key !== request.key);
    if (mode === "interrupt") {
      turns.active?.abort.abort(new Error("interrupted"));
      turns.queue.unshift(request);
    } else turns.queue.push(request);
    return request.id;
  }

  /** Starts the session's next turn, when it has one and is free. */
  #pump(sessionId: string): void {
    const turns = this.#turns.get(sessionId);
    if (!turns || turns.active || turns.retrying) return;
    const request = turns.queue[0];
    if (!request) return;
    this.#starting.set(sessionId, request);
    let turnId: string | undefined;
    try {
      turnId = this.#out.startTurn(sessionId, request.input);
    } catch (error) {
      this.#starting.delete(sessionId);
      turns.queue.shift();
      console.error(`scene-loop: a turn did not start: ${message(error)}`);
      return;
    }
    // `onTurn` may have claimed it already, from inside `startTurn`.
    const unclaimed = this.#starting.get(sessionId) === request;
    this.#starting.delete(sessionId);
    if (turnId === undefined) {
      turns.retrying = true;
      this.#track(
        new Promise<void>((resolve) =>
          setTimeout(() => {
            turns.retrying = false;
            this.#pump(sessionId);
            resolve();
          }, RETRY_MS),
        ),
      );
      return;
    }
    turns.queue = turns.queue.filter((queued) => queued !== request);
    if (unclaimed) this.#started.set(turnId, request);
  }

  #claim(sessionId: string, turnId: string): TurnRequest | undefined {
    const started = this.#started.get(turnId);
    if (started) {
      this.#started.delete(turnId);
      return started;
    }
    const starting = this.#starting.get(sessionId);
    if (starting) this.#starting.delete(sessionId);
    return starting;
  }

  /** Runs a turn the host started: one the loop asked for, or the
   * person's prompt. */
  onTurn(input: TurnInput): Promise<void> {
    const done = this.#onTurn(input);
    this.#track(done);
    return done;
  }

  async #onTurn(input: TurnInput): Promise<void> {
    const { sessionId, turnId } = input;
    try {
      const ours = this.#claim(sessionId, turnId);
      if (ours) return await this.#runModel(ours, input);
      const prompt = this.#def.prompt;
      if (!prompt)
        return await this.#runModel(
          {
            id: turnId,
            input: input.text,
            model: undefined,
            context: undefined,
            key: undefined,
          },
          input,
        );
      // The chat box: the app's handler, then perhaps the model, in this
      // same turn.
      const turns = this.#turnsOf(sessionId);
      const holder: PromptTurn = { inline: undefined };
      let reply: string | undefined;
      try {
        reply = await this.#enqueue(async () => {
          turns.inPrompt = holder;
          this.observed.set("prompt", this.observed.get("prompt") ?? new Set());
          try {
            const said = await prompt(
              { ...this.#scope(sessionId), text: input.text },
              this.#loopFor("prompt", sessionId, turnId),
            );
            return said ?? undefined;
          } finally {
            turns.inPrompt = undefined;
          }
        });
      } catch (error) {
        input.voice.say(`That did not work: ${message(error)}`);
        return;
      }
      if (reply) input.voice.say(reply);
      if (holder.inline) await this.#runModel(holder.inline, input);
    } finally {
      setTimeout(() => this.#pump(sessionId), 0);
    }
  }

  #toolEvents(): Map<string, string> {
    return new Map(
      (this.#def.turns.tools ?? []).map((event) => [toolName(event), event]),
    );
  }

  #toolDefs(): JsonObject[] {
    const tools: JsonObject[] = [];
    for (const event of this.#def.turns.tools ?? []) {
      const def = this.#eventDef(event);
      const parameters = parseJsonText(
        JSON.stringify(
          schemaJson(def?.args) ?? { type: "object", properties: {} },
        ),
      );
      tools.push({
        type: "function",
        function: {
          name: toolName(event),
          description: def?.description ?? event,
          parameters: parameters ?? { type: "object", properties: {} },
        },
      });
    }
    tools.push({
      type: "function",
      function: {
        name: VIEW_SCENE,
        description:
          "What the person's scene shows right now: each view's value, and the background tasks with their status and last output. Look here instead of guessing, or running commands to find out.",
        parameters: { type: "object", properties: {} },
      },
    });
    if (this.#shell) tools.push(...this.#shellToolDefs());
    if (this.#def.turns.runtime)
      tools.push(
        ...runtimeToolDefinitions(
          "List the person's connected services (mail, calendar, and others) and what they can do. Look when the person asks for something this app does not do itself.",
        ),
      );
    return tools;
  }

  async #answerTool(
    sessionId: string,
    call: PendingToolCall,
    voice: Voice,
    round: RuntimeRound | undefined,
  ): Promise<string> {
    this.#def.onToolCall?.("model", call.name, call.args ?? {});
    // One line per tool call, so the agent's log shows what the model did.
    console.log(
      `scene-loop: ${sessionId.slice(0, 8)} ${call.name} ${JSON.stringify(call.args ?? {}).slice(0, 300)}`,
    );
    const event = this.#toolEvents().get(call.name);
    if (event !== undefined) {
      const args = call.args ?? {};
      const card = voice.toolCall(event, args);
      try {
        const value = await this.dispatch(event, args, "tool", sessionId);
        card.complete({ result: value });
        return JSON.stringify(value);
      } catch (error) {
        card.fail({ error: message(error) });
        return `Error: ${message(error)}`;
      }
    }
    if (call.name === VIEW_SCENE) {
      const { slots } = this.#slots(sessionId);
      slots.delete(BUILT_IN.turn);
      return JSON.stringify(Object.fromEntries(slots));
    }
    if (this.#shell && call.name === "bash")
      return this.#bash(sessionId, call, voice, this.#shell);
    if (this.#shell && call.name === "bash_background")
      return this.#bashBackground(sessionId, call, voice, this.#shell);
    const answered = await round?.answer(call);
    return answered ?? `There is no tool ${call.name}.`;
  }

  async #runModel(request: TurnRequest, input: TurnInput): Promise<void> {
    const { sessionId, voice } = input;
    const turns = this.#turnsOf(sessionId);
    const active: ActiveTurn = {
      id: request.id,
      abort: new AbortController(),
      steer: [],
    };
    turns.active = active;
    this.renderAll();
    const def = this.#def.turns;
    const signal = AbortSignal.any([voice.signal, active.abort.signal]);
    const model = request.model ?? def.model;
    const context = def.context?.(this.#scope(sessionId));
    const system = [def.system, this.#shellHint(), context, request.context]
      .filter((part) => part !== undefined && part.trim() !== "")
      .join("\n\n");
    const notes =
      input.notes.length === 0
        ? ""
        : `Since your last turn:\n${input.notes.map((note) => `- ${note}`).join("\n")}\n\n`;
    // The views the model reads: all of them now, what changed later.
    let shown = this.#modelViews(sessionId);
    const scene =
      shown.size === 0
        ? ""
        : `The scene shows:\n${[...shown].map(([name, text]) => `- ${name}: ${text}`).join("\n")}\n\n`;
    const messages: ChatMessage[] = [
      { role: "system", content: system },
      ...input.history,
      { role: "user", content: `${notes}${scene}${request.input}` },
    ];
    const withChanges = (sent: ChatMessage[]) => {
      const now = this.#modelViews(sessionId);
      const changed = [...new Set([...shown.keys(), ...now.keys()])].flatMap(
        (name) => {
          const before = shown.get(name);
          const after = now.get(name);
          return before === after
            ? []
            : [`- ${name}: ${before ?? "(none)"} → ${after ?? "(gone)"}`];
        },
      );
      shown = now;
      if (changed.length > 0)
        sent.push({
          role: "user",
          content: `${SCENE_CHANGED}\n${changed.join("\n")}`,
        });
      return sent;
    };
    const tools = this.#toolDefs();
    const round = def.runtime
      ? createRuntimeRound(
          {
            signal,
            say: voice.say,
            toolCall: voice.toolCall,
            unblock: voice.unblock,
            waitForRecheck: voice.waitForRecheck,
          },
          {
            runtime: this.#runtime,
            approvalWait: this.#approvalWait,
            noRuntimeHint:
              "Say what you could not check, and answer from what you have.",
            resultMaxChars: 20_000,
          },
        )
      : undefined;
    let said = "";
    const run: TurnRun = {
      sessionId,
      input: request.input,
      messages,
      tools,
      signal,
      model,
      complete: (sent) => {
        const messages = withChanges(sent);
        def.onRequest?.({ sessionId, model, messages, tools });
        return this.#models.complete(model, {
          messages,
          tools,
          signal,
          reasoningEffort: def.reasoningEffort,
          maxTokens: def.maxTokens,
        });
      },
      answer: async (call) => ({
        role: "tool",
        tool_call_id: call.callId,
        content: await this.#answerTool(sessionId, call, voice, round),
      }),
      steering: () => [...voice.takeSteering(), ...active.steer.splice(0)],
      say: (text) => {
        said = text;
        voice.say(text);
      },
    };
    let stopReason = "endTurn";
    try {
      if (def.run) await def.run(run);
      else await toolLoop(run, def.maxRounds ?? MAX_ROUNDS);
    } catch (error) {
      stopReason = signal.aborted ? "cancelled" : "failed";
      if (!signal.aborted)
        voice.say(`I could not finish that: ${message(error)}`);
    } finally {
      turns.active = undefined;
      this.renderAll();
      if (Object.hasOwn(this.#events, BUILT_IN.turnEnd))
        this.dispatch(
          BUILT_IN.turnEnd,
          { turnId: request.id, text: said, stopReason },
          "turn",
          sessionId,
        ).catch((error) =>
          console.error(`scene-loop: turn.end failed: ${message(error)}`),
        );
    }
  }

  // ── Shell ───────────────────────────────────────────────────────────

  /** For an app that asks for a shell: what the model is told when it has
   * one, and when the host did not allow it. */
  #shellHint(): string | undefined {
    if (!this.#def.turns.shell) return undefined;
    if (this.#shell)
      return "For anything that repeats, waits or happens later, start one bash_background command that raises the events itself, rather than calling tools again and again. Then end your turn: do not wait for it or check on it.";
    return "There is no shell here, so you cannot wait, repeat or schedule: each tool call happens now. If asked to, say so (the agent needs a sandbox for that) and offer what you can do now.";
  }

  #shellToolDefs(): JsonObject[] {
    const help = `${markerHelp(this.#def.turns.tools ?? [])} Installed: ${this.#interpreters.join(", ") || "bash only"}. Commands have no credentials: they cannot use the person's connected services.`;
    return [
      {
        type: "function",
        function: {
          name: "bash",
          description: `Runs a bash command and waits for it (30 seconds at most, unless timeout_seconds says otherwise). ${help} Returns the exit code, the output and the events it raised.`,
          parameters: {
            type: "object",
            properties: {
              command: { type: "string" },
              timeout_seconds: { type: "number" },
            },
            required: ["command"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "bash_background",
          description: `Starts a bash command that keeps running after your turn: a loop, a schedule, a watcher. The person sees it as a task and can cancel it; its last line of output is the task's progress. ${help} Use this, never \`&\` in bash, for anything that outlives the turn. It stops if the agent restarts.`,
          parameters: {
            type: "object",
            properties: {
              label: {
                type: "string",
                description: "What it does, for the person.",
              },
              command: { type: "string" },
            },
            required: ["label", "command"],
          },
        },
      },
    ];
  }

  /** Raises the event a marker line asks for; returns what to report. */
  async #shellLine(
    line: string,
    sessionId: string | undefined,
  ): Promise<string | undefined> {
    const marked = markedEvent(line);
    if (marked === undefined) return undefined;
    if ("error" in marked) return marked.error;
    if (!(this.#def.turns.tools ?? []).includes(marked.event))
      return `${marked.event} may not be raised from the shell`;
    this.#def.onToolCall?.("shell", marked.event, marked.args);
    try {
      const reply = await this.dispatch(
        marked.event,
        marked.args,
        "shell",
        sessionId,
      );
      return `${marked.event} -> ${JSON.stringify(reply ?? null)}`;
    } catch (error) {
      return `${marked.event} failed: ${message(error)}`;
    }
  }

  async #bash(
    sessionId: string,
    call: PendingToolCall,
    voice: Voice,
    shell: ShellAccess,
  ): Promise<string> {
    const args = call.args ?? {};
    const command = readString(args.command) ?? "";
    const seconds = readNumber(args.timeout_seconds) ?? 0;
    const card = voice.toolCall("bash", { command });
    let output = "";
    const events: string[] = [];
    try {
      const result = await runShell(command, {
        cwd: shell.cwd,
        signal: voice.signal,
        timeoutMs: seconds > 0 ? seconds * 1_000 : BASH_TIMEOUT_MS,
        onLine: async (line) => {
          const raised = await this.#shellLine(line, sessionId);
          if (raised === undefined)
            output = `${output}${line}\n`.slice(-BASH_OUTPUT_KEEP);
          else events.push(raised);
        },
      });
      const value = {
        exitCode: result.code,
        output,
        stderr: result.stderr,
        events,
        timedOut: result.timedOut,
      };
      card.complete({ result: value });
      return JSON.stringify(value);
    } catch (error) {
      card.fail({ error: message(error) });
      return `Error: ${message(error)}`;
    }
  }

  #bashBackground(
    sessionId: string,
    call: PendingToolCall,
    voice: Voice,
    shell: ShellAccess,
  ): string {
    const args = call.args ?? {};
    const command = readString(args.command) ?? "";
    const label = readString(args.label) ?? command.slice(0, 60);
    const card = voice.toolCall("bash_background", { label, command });
    const id = this.#task(
      label,
      async (task) => {
        const result = await runShell(command, {
          cwd: shell.cwd,
          signal: task.signal,
          timeoutMs: undefined,
          onLine: async (line) => {
            const raised = await this.#shellLine(line, sessionId);
            if (raised !== undefined && !raised.includes(" -> "))
              console.error(`scene-loop: "${label}": ${raised}`);
            if (raised === undefined && line.trim()) task.progress(line);
          },
        });
        task.signal.throwIfAborted();
        if (result.code !== 0)
          throw new Error(
            `${result.signal ? `stopped by ${result.signal}, not by the app (another command may have ended it)` : `exit code ${result.code}`}${result.stderr ? `: ${result.stderr.slice(-500)}` : ""}`,
          );
        for (const target of this.#targets(undefined, sessionId))
          this.#out.note(target, `The task "${label}" finished.`);
      },
      sessionId,
      undefined,
    );
    const value = {
      task: id,
      label,
      running:
        "It runs on its own; the person sees it, with a Cancel button. Do not wait for it or check on it now: end your turn by saying what you started. You get a note when it ends.",
    };
    card.complete({ result: value });
    return JSON.stringify(value);
  }

  // ── Waiting, for tests ──────────────────────────────────────────────

  #track(work: Promise<void>): void {
    this.#running.add(work);
    void work.finally(() => this.#running.delete(work));
  }

  /** Resolves once no event, turn, task or retry is running. Timers are
   * not waited for. */
  async settled(): Promise<void> {
    for (let pass = 0; pass < 1_000; pass += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (this.#running.size === 0) return;
      await Promise.all([...this.#running]);
    }
    throw new Error("the loop did not settle");
  }
}
