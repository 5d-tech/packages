// The types of a scene app written as an event loop (a spike). Five nouns:
//
//   state   the app's data, owned by agent code: one object for the app,
//           and optionally one per session (chat);
//   views   pure functions from state to what the scene draws; the loop
//           runs them after every event and sends what changed;
//   events  every input (the scene, the model's tools, timers, tasks); each
//           has one handler, which is code;
//   turns   the conversation model, a per-session resource: a handler
//           schedules a turn and never waits for one;
//   tasks   background work; it never changes state, it emits events.

import type {
  ChatMessage,
  PendingToolCall,
  RuntimeImage,
} from "@5d-tech/agent-core";
import type { JsonObject, JsonValue } from "@portal-protocol/core/v1";
import type { Static, TSchema } from "typebox";
import type { SceneModule } from "./module.ts";

/** Where an event came from. */
export type Origin =
  | "scene"
  | "prompt"
  | "tool"
  | "timer"
  | "task"
  | "emit"
  | "turn"
  | "shell"
  /** A module's hooks: the agent started, or a chat closed. */
  | "resume"
  | "close";

/** The state a handler, a view or the turn's context reads. */
export type Scope<A, S> = {
  readonly app: A;
  /** This session's state; undefined for an event with no session (a
   * module's `resume`). */
  readonly session: S | undefined;
  readonly sessionId: string | undefined;
};

/** What a handler gets besides the loop. */
export type EventContext<T, A, S> = Scope<A, S> & {
  readonly args: T;
  readonly origin: Origin;
};

/** What a handler returns: the reply to whoever raised the event. A string
 * from the `prompt` handler is the agent's message in the chat. */
export type Reply = JsonValue | undefined;

export type EventDef<T extends TSchema, A, S> = {
  /** What it does: the model reads it when the event is one of its tools. */
  description?: string;
  /** The arguments' schema; other arguments are refused. */
  args?: T;
  /** Raised only by code (timers, tasks, other handlers): the scene cannot
   * send it and the model cannot call it. */
  internal?: boolean;
  run(
    ctx: EventContext<Static<T>, A, S>,
    loop: Loop<A, S>,
  ): Reply | Promise<Reply>;
};

/** One view: what the scene draws from state. */
/** Whether the model reads a view, and how: `true` for its JSON, or a
 * function that puts it in a few words. */
export type ForModel = true | ((value: JsonValue) => string);

export type ViewDef<A, S> =
  | {
      description?: string;
      /** The model reads it at the start of each turn, and what changed
       * before each later step of the turn. */
      model?: ForModel;
      family?: false;
      of(scope: Scope<A, S>): JsonValue;
    }
  | {
      description?: string;
      /** As above, for each member. */
      model?: ForModel;
      /** A view per key: the scene gets one slot per key (`name:key`), and
       * a key that goes away is set to null. */
      family: true;
      of(scope: Scope<A, S>): Record<string, JsonValue>;
    };

/** When a timer event is due. Every open session has its own timers: the
 * loop works out an app's timers for each session (its `scope` has that
 * session's state and `sessionId`), fires each one into its session, and
 * stops a session's timers when the session closes. So a task that a timer
 * event starts, and an approval that task waits for, stay in that chat.
 * An `at` or `daily` timer two minutes or more away is also a scheduled
 * resume in the runtime, so it fires while the sandbox sleeps (see
 * resumes.ts). */
export type TimerSpec =
  | { at: string | number; args?: JsonValue }
  | { every: number; args?: JsonValue }
  /** Local time, "HH:MM". */
  | { daily: string; args?: JsonValue };

/** A question for a decision model (Jev). */
export type Question =
  | { type: "noul"; instructions: string }
  | {
      type: "choice";
      instructions: string;
      /** Option name → what it means. */
      criteria: Readonly<Record<string, string>>;
    }
  | {
      type: "score";
      instructions: string;
      /** The rubric's levels, lowest first. */
      criteria: readonly string[];
    };

export type Questions = Readonly<Record<string, Question>>;

/** One answer, typed by its question. */
export type Answer<Q> = Q extends {
  type: "choice";
  criteria: infer C;
}
  ? {
      choice: keyof C & string;
      probabilities: Record<string, number>;
      confidence: number | undefined;
    }
  : Q extends { type: "score" }
    ? {
        /** The probability-weighted level, 0 = the first. */
        score: number;
        probabilities: Record<string, number>;
        confidence: number | undefined;
      }
    : { /** P(yes). */ noul: number };

export type Answers<Q extends Questions> = { [K in keyof Q]: Answer<Q[K]> };

/** Who hears a note or a cue: a session id, or every open session. */
export type Target = string;

export type TurnOptions = {
  /** What happens when the model is busy in this session:
   *  - queue (default): runs after the running turn;
   *  - steer: joins the running turn between tool steps; starts one if idle;
   *  - replace: replaces a queued turn with the same `key`;
   *  - interrupt: cancels the running turn, then runs first. */
  mode?: "queue" | "steer" | "replace" | "interrupt";
  key?: string;
  /** An llm alias for this turn only. */
  model?: string;
  /** Added to this turn's context. */
  context?: string;
  /** The session, for an event that has none (a module's `resume`). */
  session?: string;
};

/** What a handler can do. Everything returns at once except `decide`
 * (a short typed call), `request` and `emit`. */
export type Loop<A, S> = {
  /** The event's id: the same when a call is run again after a restart. */
  readonly id: string;
  readonly sessionId: string | undefined;
  /** The model reads it at its next turn. No turn starts. Default: this
   * session, or every session for an event with none. "all" for every. */
  note(text: string, options?: { to?: Target }): void;
  /** Schedules a model turn and returns its id; never the answer. The
   * answer is the agent's message in the chat, and a `turn.end` event. */
  turn(input: string, options?: TurnOptions): string;
  /** Starts background work and returns its id. The task belongs to the
   * session of the event that starts it; the loop sets it, and the app
   * does not name it. Its scene shows it, it stops when the chat closes,
   * and a runtime call that waits for the owner's approval waits in that
   * chat. An event of no session (a module's `resume`) cannot start a
   * task. With a `key`, a task of that key that still runs is returned
   * instead of a new one. */
  task(
    label: string,
    work: (task: Task<A, S>) => Promise<void>,
    options?: { key?: string },
  ): string;
  /** Runs another event's handler now, inside this one, and returns its
   * reply. */
  emit(name: string, args?: JsonValue): Promise<JsonValue>;
  /** A typed decision from a `systemone` alias (Jev): the one model call a
   * handler may wait for. */
  decide<Q extends Questions>(
    model: string,
    state: JsonValue,
    questions: Q,
  ): Promise<Answers<Q>>;
  /** An effect the scene plays once, never on replay. */
  cue(name: string, data?: JsonValue, options?: { to?: Target }): void;
  /** Asks this session's scene to do something (`kit.handle` there) and
   * waits. Prefer it in a task: a handler that waits holds the loop. */
  request(name: string, data: JsonValue): Promise<JsonValue>;
  /** Publishes a file to this chat once, and returns its `files:`
   * reference (for an `<img>`, say). The same path is published once. */
  file(path: string, bytes: Uint8Array, mimeType?: string): Promise<string>;
  /** The open sessions. */
  sessions(): string[];
};

/** What a task can do. It never changes state: it emits events. */
export type Task<A, S> = {
  readonly id: string;
  /** The chat the task belongs to: the session of the event that started
   * it. */
  readonly sessionId: string;
  /** Aborted when the task is cancelled or its session closes. */
  readonly signal: AbortSignal;
  /** A line the scene shows while the task runs. */
  progress(text: string): void;
  /** A copy of the state now. */
  state(): { app: A; session: S | undefined };
  /** Raises an event; it runs in the loop, in order, like any other. */
  emit(name: string, args?: JsonValue): Promise<JsonValue>;
  /** Runs a worker (one model call) and returns its result. */
  run<R>(worker: Worker<R>, input: JsonValue): Promise<R>;
  /** One completion on any llm alias. */
  complete(model: string, messages: ChatMessage[]): Promise<ModelReply>;
  decide<Q extends Questions>(
    model: string,
    state: JsonValue,
    questions: Q,
  ): Promise<Answers<Q>>;
  request(name: string, data: JsonValue): Promise<JsonValue>;
  /** Publishes a file to this chat once, and returns its `files:`
   * reference (for an `<img>`, say). The same path is published once. */
  file(path: string, bytes: Uint8Array, mimeType?: string): Promise<string>;
  /** The runtime's tools, or undefined outside a sandbox. A call that needs
   * the owner's approval shows the task as waiting until they decide, and
   * is a block in the task's chat while it waits. */
  readonly runtime: TaskRuntime | undefined;
};

export type TaskRuntime = {
  tools(): Promise<{ name: string; description: string }[]>;
  use(name: string, args: JsonObject): Promise<RuntimeResult>;
};

/** What one runtime tool call gave a task. */
export type RuntimeResult = {
  text: string;
  isError: boolean;
  structured?: JsonObject;
  /** The images the tool returned, base64 (an image `web_fetch` read). */
  images?: RuntimeImage[];
};

/** One model call with a fixed role, run by a task. */
export type Worker<R> = {
  readonly model: string;
  readonly system: string;
  /** Reads the model's text into the result; throws when it does not fit. */
  parse(text: string): R;
  /** Said to the model after the system prompt: how to answer. */
  readonly format: string | undefined;
};

/** A model's reply, as the loop reads it. */
export type ModelReply = {
  text: string;
  calls: PendingToolCall[];
  /** The model's message, to give back with the tool results. */
  echo: ChatMessage | undefined;
};

/** A turn written by the app (`turns.run`). */
export type TurnRun = {
  readonly sessionId: string;
  readonly input: string;
  /** System, context, the conversation, notes and the input. */
  readonly messages: ChatMessage[];
  /** The tools the model gets (events and the runtime's). */
  readonly tools: JsonObject[];
  readonly signal: AbortSignal;
  readonly model: string;
  complete(messages: ChatMessage[]): Promise<ModelReply>;
  /** Answers one tool call: the result message to add. */
  answer(call: PendingToolCall): Promise<ChatMessage>;
  /** Input that arrived for this turn while it ran (steering). */
  steering(): string[];
  say(text: string): void;
};

/** How much a model reasons before it answers (the broker's
 * `reasoning_effort`). */
export type ReasoningEffort =
  | "none"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh";

/** The conversation. */
export type TurnsDef<A, S> = {
  /** An llm alias in agent.json. */
  model: string;
  system: string;
  /** Observe the assembled request immediately before each turn-model call. */
  onRequest?(
    request: Pick<TurnRun, "sessionId" | "model" | "messages" | "tools">,
  ): void;
  /** Read at the start of every turn, from the state as it is then. */
  context?(scope: Scope<A, S>): string;
  /** Events the model may raise, as tools. */
  tools?: readonly string[];
  /** Also the runtime's tools (show_tools and use_tool). */
  runtime?: boolean;
  /** Also `bash` and `bash_background`, when the host allows a shell (in
   * a sandbox). A command raises one of `tools` by printing
   * `__EVENT={"event":"add","args":{...}}`. */
  shell?: boolean;
  maxRounds?: number;
  /** How much the model reasons in each call of a turn. Set a low effort
   * when the person waits for a short answer: a model left to its own
   * default can reason for minutes. Default: the model's own. */
  reasoningEffort?: ReasoningEffort;
  /** The most output tokens of each model call of a turn, reasoning
   * included. An answer that reaches it is cut off, so leave room. Default:
   * the model's own. */
  maxTokens?: number;
  /** A turn of your own; default: a tool loop. */
  run?(turn: TurnRun): Promise<void>;
};

export type StateDef<A, S> = {
  /** Loaded once when the agent starts. */
  app: { load(): A | Promise<A>; save?(app: A): void | Promise<void> };
  /** A new session's state. Kept in memory: a restart starts it again. */
  session?(): S;
};

/** Wraps one event so its `args` schema types its handler. */
export type On<A, S> = <T extends TSchema>(
  def: EventDef<T, A, S>,
) => EventDef<T, A, S>;

/** An event as the app holds it. */
export type AnyEventDef<A, S> = EventDef<TSchema, A, S>;

/** A whole app. */
export type AppDef<A, S> = {
  title: string;
  /** Observe tool invocations as they start, including MCP calls inside tasks. */
  onToolCall?(
    source: "model" | "shell" | "mcp",
    name: string,
    args: JsonValue,
  ): void;
  description?: string;
  /** The scene's HTML document. */
  html: string;
  /** Files the document loads by relative URL, by their path in the scene
   * (`three.min.js`): a big library, a model, a font. The scene becomes a
   * bundle and the host serves them, so the scene loads them as soon as it
   * opens, without a round trip to the agent (@5d-tech/agent-core's `assets`). */
  assets?: Record<string, Uint8Array>;
  state: StateDef<A, S>;
  views?: Record<string, ViewDef<A, S>>;
  /** Every event, each wrapped in `on` so its arguments are typed:
   *   events: (on) => ({ "todo.add": on({ args, run }) }) */
  events(on: On<A, S>): Record<string, AnyEventDef<A, S>>;
  /** Timer events, derived from state like views: worked out again after
   * every event. */
  timers?: Record<string, (scope: Scope<A, S>) => readonly TimerSpec[]>;
  /** The chat box. A string reply is the agent's message, with no model
   * call; a `loop.turn` here runs the model in this same turn. Without it,
   * every prompt is a turn. */
  prompt?(
    ctx: Scope<A, S> & { text: string },
    loop: Loop<A, S>,
  ): string | undefined | Promise<string | undefined>;
  turns: TurnsDef<A, S>;
  /** Reusable parts, each with its own state (see module.ts). Their views
   * reach the model in this order, after the app's own. */
  modules?: readonly SceneModule[];
};
