// A scene kit: one scene the agent installs in each session, its contract,
// and the code that answers it. A proof of concept
// (plans/2026-11-03-scenes-poc.md); what goes over the wire is in
// src/scene/wire.ts. This core needs no Pi: `createSceneKit` wires into the
// SDK's `createAgentServer`, and `sceneApp` in `@5d-tech/agent-core/pi` makes
// it a module of a Pi agent.
//
// Each input the scene sends is one of two kinds:
//   - a call: code answers it at once, even while the model is working, and
//     the model does not see it. The scene gets the return value. A call can
//     leave the model a note for its next turn, push to the scene, set keyed
//     state, patch the page, play a cue, and start background work that does
//     the same later;
//   - an ask: the model's input, a turn that waits for the current one if
//     there is one.
//
// The agent can also ask the scene to do something and wait for its answer
// (`kit.request`, answered by `kit.handle` in the scene), once the scene
// is mounted and live.
//
// Everything the kit sends is a durable event, so a session rebuilt from its
// log rebuilds the kit too: the notes the model has not read, the newest
// value of each slot, background work a restart stopped (reported as
// interrupted), and calls the agent accepted but never answered (run again,
// so a handler must be idempotent by `commandId`).
//
// The contract (each call's argument and result schemas, each ask's data,
// the pushes, slots and cues) is checked on both sides, gives the scene its
// types (`sceneKitTypes`), and tells the model what the scene does.

import { createHash } from "node:crypto";
import {
  type AgentEvent,
  type ContentBlock,
  type CustomCommand,
  formatFileReference,
  type JsonObject,
  type JsonValue,
  newSceneId,
  parseJsonText,
  type SceneBundleFile,
  type SceneCalls,
  type SceneDefinition,
  type SceneOutput,
  type SceneRejectedContext,
  type SceneSource,
  type TurnOutputContext,
  textBlock,
  validSceneBundlePath,
} from "@portal-protocol/core/v1";
import type { Static, TSchema } from "typebox";
import { isRecord, readNumber, readString } from "./json.ts";
import type { KitContract } from "./scene/kit.ts";
import { SCENE_KIT_SOURCE } from "./scene/scene-kit-source.ts";
import { type Schema, schemaError, schemaType } from "./scene/schema.ts";
import {
  CHUNK_AT_BYTES,
  type JobStatus,
  KIT,
  Parts,
  type PatchOp,
  splitUtf8,
  utf8Bytes,
} from "./scene/wire.ts";

/** What code can do to the scene and the model, in a call, in background
 * work, or in a tool. */
export type SceneKit = {
  readonly sessionId: string;
  /** Sends a named update to the scene now. */
  push(name: string, data: JsonValue): void;
  /** Tells the model, before its next input, what happened. */
  note(text: string): void;
  /** Sets a keyed slot; the scene re-renders that slot only. */
  set(slot: string, value: JsonValue): void;
  /** A slot's value now. */
  get(slot: string): JsonValue | undefined;
  /** Changes elements of the page by id. */
  patch(ops: readonly PatchOp[]): void;
  /** Plays an effect once in the scene: never again on replay. */
  cue(name: string, data?: JsonValue): void;
  /** Asks the scene to do something (`kit.handle(name, fn)` there) and
   * returns its answer. It waits for the scene to be mounted and live (an
   * approval included), then for the answer. Never replayed. */
  request(
    name: string,
    data: JsonValue,
    options?: RequestOptions,
  ): Promise<JsonValue>;
  /** Publishes bytes as a session file, once per session and path, and
   * returns its `files:` reference. The scene reads it at
   * `files/<path>` under a declared `fileAccess` prefix. */
  file(path: string, bytes: Uint8Array, mimeType?: string): Promise<string>;
};

export type RequestOptions = {
  signal?: AbortSignal;
  /** Default `REQUEST_TIMEOUT_MS`, after the scene is ready. */
  timeoutMs?: number;
  /** The error when the scene does not answer in time. */
  timeoutMessage?: string;
};

/** Background work a call started: it outlives the call. */
export type SceneBackgroundKit = SceneKit & {
  /** The work's id, as the scene's `kit.jobs()` shows it. */
  readonly id: string;
  /** Aborted when the scene cancels the work, the session closes, or after
   * `BACKGROUND_TIMEOUT_MS`. */
  readonly signal: AbortSignal;
};

/** The longest background work may run. */
export const BACKGROUND_TIMEOUT_MS = 10 * 60_000;

/** What a call handler gets besides its arguments. */
export type SceneCallTools = SceneKit & {
  /** The command that carried the call: a call run again after a restart
   * has the same one, so side effects keyed by it happen once. */
  readonly commandId: string;
  /** Starts work that runs after the call returns, and returns its id. The
   * scene sees it as a job; a failure also leaves the model a note. */
  background(
    label: string,
    work: (kit: SceneBackgroundKit) => Promise<void>,
  ): string;
};

/** An untyped call: its arguments in, the value the scene gets back out. */
export type SceneCall = (
  args: JsonValue,
  kit: SceneCallTools,
) => JsonValue | undefined | Promise<JsonValue | undefined>;

/** A typed call (`defineCall`). */
export type SceneCallDef<
  A extends TSchema = TSchema,
  R extends TSchema = TSchema,
> = {
  /** What the call does, for the model and the scene's types. */
  description?: string;
  /** The arguments' schema; a call with others is refused. */
  args?: A;
  /** The result's schema; a result that does not match is an error. */
  result?: R;
  /** Also a tool for the model (named with `_` for `.`), so the model can
   * do the same in the chat when the scene is not shown. */
  tool?: boolean;
  run(args: Static<A>, kit: SceneCallTools): Static<R> | Promise<Static<R>>;
};

/** A typed call as the app holds it: `run` checks its arguments and its
 * result against the schemas. */
export type AnyCallDef = {
  description?: string;
  args?: TSchema;
  result?: TSchema;
  tool?: boolean;
  run(args: JsonValue, kit: SceneCallTools): Promise<JsonValue>;
};

/** Declares a typed call: `args` and `result` are checked, and `run` gets
 * the arguments as their schema's type. */
export function defineCall<A extends TSchema, R extends TSchema>(
  def: SceneCallDef<A, R>,
): AnyCallDef {
  const args = jsonSchema(def.args);
  const result = jsonSchema(def.result);
  const call: AnyCallDef = {
    run: async (input, kit) => {
      const wrong = schemaError(args, input);
      if (wrong) throw new Error(wrong);
      // SAFETY: `input` matched the call's argument schema just above.
      const value = toJson(await def.run(input as Static<A>, kit));
      const bad = schemaError(result, value);
      if (bad) {
        console.error(
          `@5d-tech/agent-core: a call returned a result not as agreed: ${bad}`,
        );
        throw new Error("the call returned a result not as agreed");
      }
      return value;
    },
  };
  if (def.description !== undefined) call.description = def.description;
  if (def.args !== undefined) call.args = def.args;
  if (def.result !== undefined) call.result = def.result;
  if (def.tool !== undefined) call.tool = def.tool;
  return call;
}

/** Input for the model that the scene sends. */
export type SceneAsk = {
  /** What it means, for the model. */
  description: string;
  data?: TSchema;
  /** What the model reads; default: the description and the data. */
  text?(data: JsonValue): string;
};

/** Something the agent sends the scene: a push, a slot, or a cue. */
export type SceneMessage = { description?: string; data?: TSchema };

export type SceneKitOptions = {
  /** The scene's title. */
  title: string;
  /** The scene's HTML document; the kit's script is added to it. */
  html: string;
  /** Files the document loads by relative URL, by their path in the scene
   * (`three.min.js`, `models/frog.glb`). With any, the scene is a bundle:
   * its entry is `index.html`, and each asset is a session file under
   * `scene/` that the kit publishes before it installs the scene, pinned by
   * its SHA-256 (Portal.md, "Scene bundles"). A host that keeps session
   * files serves them from its own copy, so the scene loads them without
   * waiting for the agent. */
  assets?: Record<string, Uint8Array>;
  /** The calls by name. */
  calls?: Record<string, SceneCall | AnyCallDef>;
  /** The scene's input for the model, by name. Input of another name still
   * reaches the model. */
  asks?: Record<string, SceneAsk>;
  /** The pushes, slots and cues the agent sends; each is checked when
   * sent. A name ending in `*` declares every name it starts (`note:*`). */
  pushes?: Record<string, SceneMessage>;
  slots?: Record<string, SceneMessage>;
  cues?: Record<string, SceneMessage>;
  /** The rest of the scene's definition, read at each install: its
   * declared egress and file access. */
  scene?(): Pick<SceneDefinition, "csp" | "fileAccess">;
  /** Sets the scene's state from the agent's: runs when the kit installs
   * the scene, and when a session is loaded from its log. */
  sync?(kit: SceneKit): void | Promise<void>;
  /** Installs the scene again when the session's scene has another
   * definition (HTML, title, egress or file access): an agent update
   * reaches open sessions. Default true. A scene the person declined is
   * left alone. */
  reinstall?: boolean;
};

/** A message's declaration by name; a name ending in `*` declares every
 * name it starts. */
function declared(
  record: Record<string, SceneMessage> | undefined,
  name: string,
): SceneMessage | undefined {
  if (!record) return undefined;
  if (Object.hasOwn(record, name)) return record[name];
  return Object.entries(record).find(
    ([key]) => key.endsWith("*") && name.startsWith(key.slice(0, -1)),
  )?.[1];
}

/** A typed call, or undefined for a plain function. */
const defOf = (call: SceneCall | AnyCallDef) =>
  "run" in call ? call : undefined;

type CallSchemas = NonNullable<KitContract["calls"]>[string];

/** The scene's half of the contract: what `createKit` checks. */
export function sceneKitContract(options: SceneKitOptions): KitContract {
  const calls: NonNullable<KitContract["calls"]> = {};
  for (const [name, call] of Object.entries(options.calls ?? {})) {
    const def = defOf(call);
    const entry: CallSchemas = {};
    const args = jsonSchema(def?.args);
    const result = jsonSchema(def?.result);
    if (args) entry.args = args;
    if (result) entry.result = result;
    calls[name] = entry;
  }
  const asks: NonNullable<KitContract["asks"]> = {};
  for (const [name, ask] of Object.entries(options.asks ?? {})) {
    const data = jsonSchema(ask.data);
    asks[name] = data ? { data } : {};
  }
  return { calls, asks };
}

/** The scene's HTML with the contract and the kit's script first in its
 * head. */
export function sceneKitHtml(html: string, contract: KitContract = {}): string {
  // `<` escaped, so no string in the contract can close the script.
  const json = JSON.stringify(contract).replaceAll("<", "\\u003c");
  const script = `<script>window.__sceneKitContract=${json};${SCENE_KIT_SOURCE}</script>`;
  const head = /<head[^>]*>/iu.exec(html);
  if (!head) return `${script}${html}`;
  const at = head.index + head[0].length;
  return `${html.slice(0, at)}${script}${html.slice(at)}`;
}

/** TypeScript declarations for the scene: `window.kit` typed by the
 * contract. Write them next to the scene (`// @ts-check` in a script, or an
 * import in a bundled scene). */
export function sceneKitTypes(options: SceneKitOptions): string {
  const entries = <T>(
    record: Record<string, T> | undefined,
    line: (name: string, value: T) => string,
  ) =>
    Object.entries(record ?? {})
      .map(([name, value]) => line(name, value))
      .join("\n");
  const doc = (text: string | undefined) =>
    text ? `  /** ${text.replaceAll("*/", "* /")} */\n` : "";
  const calls = entries(options.calls, (name, call) => {
    const def = defOf(call);
    return `${doc(def?.description)}  ${JSON.stringify(name)}: {\n    args: ${schemaType(jsonSchema(def?.args), "    ")};\n    result: ${schemaType(jsonSchema(def?.result), "    ")};\n  };`;
  });
  const messages = (record?: Record<string, SceneMessage | SceneAsk>) =>
    entries(
      record,
      (name, message) =>
        `${doc(message.description)}  ${keyType(name)}: ${schemaType(jsonSchema(message.data), "  ")};`,
    );
  return `// Generated by sceneKitTypes from the agent's scene contract. Do not edit.

export interface SceneCalls {
${calls}
}
export interface SceneAsks {
${messages(options.asks)}
}
export interface ScenePushes {
${messages(options.pushes)}
}
export interface SceneSlots {
${messages(options.slots)}
}
export interface SceneCues {
${messages(options.cues)}
}

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JobStatus = "running" | "done" | "failed" | "cancelled" | "interrupted";
export type Job = { id: string; label: string; status: JobStatus; error?: string };
export type SendOptions = { latest?: boolean | string };

export interface Kit {
  call<K extends keyof SceneCalls>(name: K, args: SceneCalls[K]["args"], options?: SendOptions): Promise<SceneCalls[K]["result"]>;
  ask<K extends keyof SceneAsks>(name: K, data: SceneAsks[K], options?: SendOptions): Promise<void>;
  cancel(job: string): Promise<void>;
  on<K extends keyof ScenePushes>(name: K, fn: (data: ScenePushes[K], replay: boolean) => void): () => void;
  onEvent(fn: (event: { sequence?: number; payload: { type: string; [field: string]: Json } }, replay: boolean) => void, options?: { transient?: boolean }): () => void;
  slot<K extends keyof SceneSlots>(name: K, fn: (value: SceneSlots[K], replay: boolean) => void): () => void;
  get<K extends keyof SceneSlots>(name: K): SceneSlots[K] | undefined;
  onSlot(fn: (name: string, value: Json, replay: boolean) => void): () => void;
  slots(): ReadonlyMap<string, Json>;
  onJob(fn: (job: Job, replay: boolean) => void): () => void;
  jobs(): ReadonlyMap<string, Job>;
  onCue<K extends keyof SceneCues>(name: K, fn: (data: SceneCues[K]) => void): () => void;
  onBusy(fn: (busy: boolean) => void, delayMs?: number): () => void;
  handle(name: string, fn: (data: Json) => Json | undefined | Promise<Json | undefined>): () => void;
  status(): { mode: "replay" | "readOnly" | "live"; busy: boolean; visible?: boolean };
}

declare global {
  interface Window {
    kit: Kit;
  }
}
`;
}

/** A declared name as a TypeScript key: `note:*` matches every name it
 * starts. */
const keyType = (name: string) =>
  name.endsWith("*")
    ? `[name: \`${name.slice(0, -1).replaceAll("`", "\\`")}\${string}\`]`
    : JSON.stringify(name);

/** What the model reads about the scene: one section of the system
 * prompt, the same every turn. */
export function sceneModelText(options: SceneKitOptions): string {
  const lines = [`# The scene: ${options.title}`];
  const asks = Object.entries(options.asks ?? {});
  if (asks.length > 0) {
    lines.push(
      "The person works in a scene. What it sends you arrives as your input:",
    );
    for (const [name, ask] of asks)
      lines.push(
        `- \`${name}\`: ${ask.description}${ask.data ? ` Data: ${compact(schemaType(jsonSchema(ask.data)))}` : ""}`,
      );
  }
  const calls = Object.entries(options.calls ?? {});
  if (calls.length > 0) {
    lines.push(
      "The scene does these itself, without you. You hear of them before your next input, under 'Since your last turn':",
    );
    for (const [name, call] of calls) {
      const def = defOf(call);
      lines.push(
        `- \`${name}\`${def?.description ? `: ${def.description}` : ""}`,
      );
    }
  }
  const tools = calls.filter(([, call]) => defOf(call)?.tool);
  if (tools.length > 0)
    lines.push(
      `When the scene is not shown (the person declined it, or works in the chat), do the same with your tools: ${tools.map(([name]) => `\`${toolName(name)}\``).join(", ")}. While it is shown, leave these to the scene unless the person asks you.`,
    );
  return lines.join("\n");
}

const compact = (type: string) => type.replace(/\s+/gu, " ");
const toolName = (call: string) => call.replace(/[^A-Za-z0-9_-]/gu, "_");

/** Whether a scene event is one this kit installed. */
const isKitScene = (html: string | undefined) =>
  html?.includes("window.__sceneKitContract=") === true;

/** The call's id and arguments, when the input is a call from the kit. */
function callOf(
  input: CustomCommand,
): { id: string; args: JsonValue } | undefined {
  const data = input.data;
  const id = isRecord(data) ? readString(data.id) : undefined;
  if (!isRecord(data) || id === undefined) return undefined;
  return { id, args: data.args ?? null };
}

/** One session as the kit keeps it. Rebuilt from the log when a process
 * meets a session it does not hold. */
type Held = {
  sceneId: string | undefined;
  /** The definition of the newest scene this kit installed, as a key. */
  installed: string | undefined;
  /** The person declined the current scene. */
  declined: boolean;
  /** The installation that told the kit it is mounted and live. */
  readyScene: string | undefined;
  slots: Map<string, { seq: number; value: JsonValue }>;
  jobs: Map<string, AbortController>;
  /** The reply to each call answered, by call id: a call sent again gets
   * it again rather than running twice. */
  replies: Map<string, JsonValue>;
  /** Session files this session has: the SHA-256 of each path's current
   * version. */
  files: Map<string, string>;
  parts: Parts;
  closed: boolean;
};

/** Sends one custom event to the current scene. */
type Emit = (name: string, data: JsonValue) => void;

/** What the kit needs of the Portal server, outside turns: the SDK's
 * `AgentServer`, or Pi's `PiAgentServer` (which cannot install a scene or
 * publish a file outside a turn). */
export type SceneServer = {
  custom(
    sessionId: string,
    sceneId: string,
    name: string,
    data: JsonValue,
  ): AgentEvent;
  setScene?(sessionId: string, scene: SceneDefinition): AgentEvent;
  publishFile?(
    sessionId: string,
    path: string,
    bytes: Uint8Array,
    mimeType?: string,
  ): Promise<AgentEvent>;
};

/** A scene kit, ready to wire into a Portal server (see the file
 * comment). The Pi module `sceneApp` wires it for you. */
export type SceneKitCore = {
  /** The server's `sceneCalls`. */
  sceneCalls: SceneCalls;
  /** Installs the scene: in the opening turn, or in a turn of a session
   * whose scene was declined or removed. */
  install(ctx: TurnOutputContext): Promise<void>;
  /** Run before each turn: installs the scene again when its definition
   * changed. */
  beforeTurn(ctx: TurnOutputContext): Promise<void>;
  /** The notes the model reads before a turn's input (Pi's `inputNotes`). */
  inputNotes(
    history: readonly AgentEvent[],
    turnId: string,
  ): string | undefined;
  /** What the model reads for an ask (Pi's `customInput`). */
  askText(input: CustomCommand): ContentBlock[];
  /** The server's `onSessionLoaded`. */
  sessionLoaded(sessionId: string, history: readonly AgentEvent[]): void;
  /** The server's `onSessionClosed`. */
  sessionClosed(sessionId: string): void;
  /** The server's `onSceneRejected`, or a part of yours. */
  sceneRejected(ctx: SceneRejectedContext): void;
  /** Gives the kit the server, for output outside turns. */
  attach(server: SceneServer): void;
  /** The sessions with a scene of this kit, as this process knows them. */
  sessions(): string[];
  /** The kit of one session, outside any call: for background work and for
   * changes made elsewhere (another chat, a timer). */
  kit(sessionId: string): SceneKit;
  /** Installs the scene again outside a turn when its definition changed,
   * as when the API origins it needs grow. Needs a server with
   * `setScene`. */
  refresh(sessionId: string): Promise<void>;
  /** Runs a call as a model tool (the calls with `tool: true`). */
  runTool(sessionId: string, name: string, args: JsonValue): Promise<JsonValue>;
  /** The scene's HTML with the kit added. */
  readonly html: string;
};

/** How long `request` waits for the scene, by default. */
export const REQUEST_TIMEOUT_MS = 30_000;

/** How long `request` waits for a scene the person still has to approve. */
export const READY_TIMEOUT_MS = 120_000;

/** A scene kit's core (see the file comment). */
export function createSceneKit(options: SceneKitOptions): SceneKitCore {
  const calls = options.calls ?? {};
  const contract = sceneKitContract(options);
  const html = sceneKitHtml(options.html, contract);
  const held = new Map<string, Held>();
  const requests = new Map<
    string,
    {
      sessionId: string;
      resolve(value: JsonValue): void;
      reject(error: Error): void;
    }
  >();
  const readyWaiters = new Set<{ sessionId: string; check(): void }>();
  let server: SceneServer | undefined;

  /** The scene this kit installs now. */
  const assets = sceneAssets(options.assets);
  const source: SceneSource =
    assets.length === 0
      ? { html }
      : {
          entry: SCENE_ENTRY,
          files: {
            [SCENE_ENTRY]: { text: html },
            ...Object.fromEntries(
              assets.map((asset) => [
                asset.path,
                { file: formatFileReference(asset.sessionPath, asset.sha256) },
              ]),
            ),
          },
        };
  const definition = (sceneId: string): SceneDefinition => {
    const scene: SceneDefinition = {
      sceneId,
      ...source,
      title: options.title,
    };
    const extra = options.scene?.();
    if (extra?.csp) scene.csp = extra.csp;
    if (extra?.fileAccess) scene.fileAccess = extra.fileAccess;
    return scene;
  };

  const handles = (input: CustomCommand) =>
    (input.name === KIT.part ||
      input.name === KIT.cancel ||
      input.name === KIT.ready ||
      input.name === KIT.respond ||
      Object.hasOwn(calls, input.name)) &&
    callOf(input) !== undefined;

  /** The session's kit state, rebuilt from `history` when not held. */
  const stateOf = (sessionId: string, history?: readonly AgentEvent[]) => {
    const known = held.get(sessionId);
    if (known) return known;
    const state: Held = {
      sceneId: undefined,
      installed: undefined,
      declined: false,
      readyScene: undefined,
      slots: new Map(),
      jobs: new Map(),
      replies: new Map(),
      files: new Map(),
      parts: new Parts(),
      closed: false,
    };
    for (const event of history ?? []) scan(state, event);
    held.set(sessionId, state);
    return state;
  };

  /** Wakes whoever waits for this session's scene. */
  const wake = (sessionId: string) => {
    for (const waiter of readyWaiters)
      if (waiter.sessionId === sessionId) waiter.check();
  };

  /** Sends to the current scene through `out`, in parts when too large. */
  const emitter =
    (
      sessionId: string,
      out: (sceneId: string, name: string, data: JsonValue) => void,
    ): Emit =>
    (name, data) => {
      const sceneId = stateOf(sessionId).sceneId;
      if (sceneId === undefined)
        throw new Error(`there is no scene to send ${name} to`);
      const json = JSON.stringify({ name, data });
      if (utf8Bytes(json) <= CHUNK_AT_BYTES) return out(sceneId, name, data);
      const key = `${sessionId}:${crypto.randomUUID()}`;
      const parts = splitUtf8(json);
      for (const [index, part] of parts.entries())
        out(sceneId, KIT.chunk, { key, index, count: parts.length, part });
    };

  /** Sends outside any turn. A failure (the scene was replaced, the session
   * closed) is logged. */
  const idleEmit = (sessionId: string): Emit => {
    const emit = emitter(sessionId, (sceneId, name, data) => {
      if (!server) throw new Error("the kit has no server; call attach");
      server.custom(sessionId, sceneId, name, data);
    });
    return (name, data) => {
      try {
        emit(name, data);
      } catch (error) {
        console.error(
          `@5d-tech/agent-core: session ${sessionId}: ${name} did not reach the scene: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    };
  };

  /** Checks a message against its schema; a mismatch is the agent's bug. */
  const checked = (
    kind: string,
    record: Record<string, SceneMessage> | undefined,
    name: string,
    data: JsonValue,
  ) => {
    const wrong = schemaError(jsonSchema(declared(record, name)?.data), data);
    if (wrong)
      throw new Error(`the ${kind} ${name} is not as agreed: ${wrong}`);
  };

  /** Waits until the session's current scene is mounted and live. */
  const whenReady = (sessionId: string, signal?: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(
        () =>
          finish(
            new Error(
              "The scene is not open. Open it (and approve it if asked), then try again.",
            ),
          ),
        READY_TIMEOUT_MS,
      );
      const waiter = {
        sessionId,
        check: () => {
          const state = stateOf(sessionId);
          if (state.closed) finish(new Error("the session closed"));
          else if (state.declined)
            finish(new Error("The person declined the scene."));
          else if (state.sceneId && state.readyScene === state.sceneId)
            finish();
        },
      };
      const abort = () =>
        finish(
          signal?.reason instanceof Error
            ? signal.reason
            : new Error("cancelled"),
        );
      const finish = (error?: Error) => {
        clearTimeout(deadline);
        readyWaiters.delete(waiter);
        signal?.removeEventListener("abort", abort);
        if (error) reject(error);
        else resolve();
      };
      readyWaiters.add(waiter);
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      else waiter.check();
    });

  /** Sends a request to the scene and waits for its answer. */
  const request = async (
    sessionId: string,
    emit: Emit,
    name: string,
    data: JsonValue,
    requestOptions: RequestOptions = {},
  ): Promise<JsonValue> => {
    const signal = requestOptions.signal;
    await whenReady(sessionId, signal);
    const id = crypto.randomUUID();
    return new Promise<JsonValue>((resolve, reject) => {
      const timer = setTimeout(
        () =>
          finish(
            new Error(
              requestOptions.timeoutMessage ??
                `the scene did not answer ${name}`,
            ),
          ),
        requestOptions.timeoutMs ?? REQUEST_TIMEOUT_MS,
      );
      const abort = () =>
        finish(
          signal?.reason instanceof Error
            ? signal.reason
            : new Error("cancelled"),
        );
      const finish = (error?: Error, value: JsonValue = null) => {
        clearTimeout(timer);
        requests.delete(id);
        signal?.removeEventListener("abort", abort);
        if (error) reject(error);
        else resolve(value);
      };
      requests.set(id, {
        sessionId,
        resolve: (value) => finish(undefined, value),
        reject: (error) => finish(error),
      });
      signal?.addEventListener("abort", abort, { once: true });
      try {
        emit(KIT.request, { id, name, data });
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    });
  };

  /** Publishes a session file once, and returns its `files:` reference. */
  const file = async (
    sessionId: string,
    path: string,
    bytes: Uint8Array,
    mimeType?: string,
  ): Promise<string> => {
    const state = stateOf(sessionId);
    if (!state.files.has(path)) {
      if (!server?.publishFile)
        throw new Error("this agent's server cannot publish files");
      const event = await server.publishFile(sessionId, path, bytes, mimeType);
      state.files.set(path, publishedSha(event));
    }
    return `files:${path}`;
  };

  /** The kit over one emitter. `notes` false: the model did it itself. */
  const kitFor = (sessionId: string, emit: Emit, notes = true): SceneKit => ({
    sessionId,
    push: (name, data) => {
      checked("push", options.pushes, name, data);
      emit(name, data);
    },
    note: (text) => {
      if (notes) emit(KIT.note, { text });
    },
    set: (slot, value) => {
      checked("slot", options.slots, slot, value);
      const state = stateOf(sessionId);
      const seq = (state.slots.get(slot)?.seq ?? 0) + 1;
      state.slots.set(slot, { seq, value });
      emit(KIT.slot, { slot, seq, value });
    },
    get: (slot) => stateOf(sessionId).slots.get(slot)?.value,
    patch: (ops) => emit(KIT.patch, { ops: ops.map((op) => ({ ...op })) }),
    cue: (name, data = null) => {
      checked("cue", options.cues, name, data);
      emit(KIT.cue, { id: crypto.randomUUID(), name, data });
    },
    // A request waits for the scene and its answer, so it always goes
    // outside any turn.
    request: (name, data, requestOptions) =>
      request(sessionId, idleEmit(sessionId), name, data, requestOptions),
    file: (path, bytes, mimeType) => file(sessionId, path, bytes, mimeType),
  });

  /** Starts background work for a session. */
  const startJob = (
    sessionId: string,
    label: string,
    work: (kit: SceneBackgroundKit) => Promise<void>,
  ): string => {
    const id = crypto.randomUUID();
    const controller = new AbortController();
    const state = stateOf(sessionId);
    state.jobs.set(id, controller);
    const emit = idleEmit(sessionId);
    const kit: SceneBackgroundKit = {
      ...kitFor(sessionId, emit),
      id,
      signal: AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(BACKGROUND_TIMEOUT_MS),
      ]),
    };
    const report = (status: JobStatus, error?: string) => {
      const data: JsonObject = { id, label, status };
      if (error !== undefined) data.error = error;
      emit(KIT.job, data);
    };
    report("running");
    // After the reply: the call returns first.
    queueMicrotask(() => {
      work(kit)
        .then(
          () => report("done"),
          (error) => {
            if (controller.signal.aborted) {
              report("cancelled");
              return;
            }
            const text = error instanceof Error ? error.message : String(error);
            console.error(
              `@5d-tech/agent-core: session ${sessionId}: ${label} failed: ${text}`,
            );
            report("failed", text);
            kit.note(`Background work "${label}" failed: ${text}`);
          },
        )
        .finally(() => state.jobs.delete(id));
    });
    return id;
  };

  /** The kit's own calls: cancel, ready and respond. Undefined for any
   * other name. */
  const builtIn = (
    name: string,
    args: JsonValue,
    sessionId: string,
    sceneId: string,
  ): { value: JsonValue } | undefined => {
    const state = stateOf(sessionId);
    if (name === KIT.cancel) {
      const job = isRecord(args) ? readString(args.job) : undefined;
      const controller = job ? state.jobs.get(job) : undefined;
      controller?.abort(new Error("cancelled"));
      return {
        value: { job: job ?? null, cancelled: controller !== undefined },
      };
    }
    if (name === KIT.ready) {
      state.readyScene = sceneId;
      wake(sessionId);
      return { value: null };
    }
    if (name === KIT.respond) {
      const id = isRecord(args) ? readString(args.id) : undefined;
      const waiting = id === undefined ? undefined : requests.get(id);
      if (!isRecord(args) || !waiting || waiting.sessionId !== sessionId)
        return { value: null };
      if (args.ok === true) waiting.resolve(args.value ?? null);
      else
        waiting.reject(
          new Error(readString(args.error) ?? "the scene could not do it"),
        );
      return { value: null };
    }
    return undefined;
  };

  /** Runs a call's handler with its arguments checked, and checks its
   * result. */
  const invoke = async (
    name: string,
    args: JsonValue,
    kit: SceneCallTools,
  ): Promise<JsonValue> => {
    const call = calls[name];
    if (!call) throw new Error(`there is no call ${name}`);
    if (!("run" in call)) return toJson(await call(args, kit));
    try {
      return await call.run(args, kit);
    } catch (error) {
      throw new Error(
        `${name}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  /** Handles one scene call: a part, or a whole call. */
  const handle = async (
    sessionId: string,
    sceneId: string,
    commandId: string,
    input: CustomCommand,
    emit: Emit,
  ) => {
    const call = callOf(input);
    if (!call) return;
    if (input.name !== KIT.part)
      return runCall(sessionId, sceneId, commandId, input.name, call, emit);
    const whole = wholeCall(stateOf(sessionId), call.args);
    if (whole)
      await runCall(
        sessionId,
        sceneId,
        commandId,
        whole.name,
        whole.call,
        emit,
      );
  };

  /** Answers one whole call, or repeats the answer to a call sent again. */
  const runCall = async (
    sessionId: string,
    sceneId: string,
    commandId: string,
    name: string,
    call: { id: string; args: JsonValue },
    emit: Emit,
  ) => {
    const state = stateOf(sessionId);
    const earlier = state.replies.get(call.id);
    if (earlier !== undefined) {
      emit(KIT.reply, earlier);
      return;
    }
    const kit: SceneCallTools = {
      ...kitFor(sessionId, emit),
      commandId,
      background: (label, work) => startJob(sessionId, label, work),
    };
    let reply: JsonValue;
    try {
      const own = builtIn(name, call.args, sessionId, sceneId);
      const value = own ? own.value : await invoke(name, call.args, kit);
      reply = { id: call.id, ok: true, value };
    } catch (error) {
      reply = {
        id: call.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    state.replies.set(call.id, reply);
    emit(KIT.reply, reply);
  };

  /** Runs `sync` over an emitter. A failure is logged. */
  const sync = async (sessionId: string, emit: Emit) => {
    try {
      await options.sync?.(kitFor(sessionId, emit));
    } catch (error) {
      console.error(
        `@5d-tech/agent-core: session ${sessionId}: sync failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  /** Publishes each asset whose version the session does not have, so the
   * scene's pinned references resolve at its `setScene`. A turn publishes
   * through its own context; elsewhere the kit uses the server. */
  const publishAssets = async (sessionId: string, output: InstallOutput) => {
    const state = stateOf(sessionId);
    for (const asset of assets) {
      if (state.files.get(asset.sessionPath) === asset.sha256) continue;
      let event: AgentEvent;
      if (output.publishFile)
        event = await output.publishFile(asset.sessionPath, asset.bytes);
      else if (server?.publishFile)
        event = await server.publishFile(
          sessionId,
          asset.sessionPath,
          asset.bytes,
        );
      else
        throw new Error(
          "this agent's server cannot publish the scene's assets",
        );
      state.files.set(asset.sessionPath, publishedSha(event));
    }
  };

  /** Installs the scene through `output` and syncs it. */
  const installWith = async (sessionId: string, output: InstallOutput) => {
    const state = stateOf(sessionId);
    await publishAssets(sessionId, output);
    const scene = definition(output.newSceneId());
    output.setScene(scene);
    state.sceneId = scene.sceneId;
    state.installed = definitionKey(scene);
    state.declined = false;
    await sync(
      sessionId,
      emitter(sessionId, (sceneId, name, data) =>
        output.custom(sceneId, name, data),
      ),
    );
  };

  /** Whether the session's scene is this kit's, with another definition. */
  const stale = (state: Held) =>
    options.reinstall !== false &&
    state.installed !== undefined &&
    state.sceneId !== undefined &&
    !state.declined &&
    state.installed !== definitionKey(definition(state.sceneId));

  /** Notes for the model: those since its last turn, from the log. */
  const inputNotes = (history: readonly AgentEvent[], turnId: string) => {
    const callTurns = new Set<string>();
    for (const event of history) {
      const p = event.payload;
      if (
        p.type === "echoCommand" &&
        p.command.type === "custom" &&
        handles(p.command)
      )
        callTurns.add(p.command.turnId);
    }
    let end = history.findIndex(
      (event) =>
        event.payload.type === "turnStart" && event.payload.turnId === turnId,
    );
    if (end < 0) end = history.length;
    let start = 0;
    for (let index = end - 1; index >= 0; index -= 1) {
      const p = history[index]?.payload;
      if (p?.type === "turnStart" && !callTurns.has(p.turnId)) {
        start = index + 1;
        break;
      }
    }
    const notes = history.slice(start, end).flatMap((event) => {
      const p = event.payload;
      if (p.type !== "custom" || p.name !== KIT.note || !isRecord(p.data))
        return [];
      const text = readString(p.data.text);
      return text ? [`- ${text}`] : [];
    });
    if (notes.length === 0) return undefined;
    return [
      "Since your last turn, the scene did this without you:",
      ...notes,
    ].join("\n");
  };

  /** After a restart: report work that stopped, run calls never answered,
   * and sync the scene. */
  const sessionLoaded = (sessionId: string, history: readonly AgentEvent[]) => {
    held.delete(sessionId);
    const state = stateOf(sessionId, history);
    const emit = idleEmit(sessionId);
    for (const job of openJobs(history)) {
      emit(KIT.job, { id: job.id, label: job.label, status: "interrupted" });
      emit(KIT.note, {
        text: `Background work "${job.label}" stopped when the agent restarted; it did not finish.`,
      });
    }
    const parts = { parts: new Parts() };
    for (const event of history) {
      const p = event.payload;
      if (p.type !== "echoCommand" || p.command.type !== "custom") continue;
      const command = p.command;
      if (!handles(command)) continue;
      const sent = callOf(command);
      const whole =
        command.name === KIT.part && sent
          ? wholeCall(parts, sent.args)
          : sent && { name: command.name, call: sent };
      // A request or a readiness from before the restart means nothing now.
      if (
        !whole ||
        whole.name === KIT.respond ||
        whole.name === KIT.ready ||
        state.replies.has(whole.call.id)
      )
        continue;
      void runCall(
        sessionId,
        command.sceneId,
        event.commandId ?? "",
        whole.name,
        whole.call,
        emit,
      ).catch((error) =>
        console.error(
          `@5d-tech/agent-core: session ${sessionId}: ${whole.name} was not run again: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
    }
    if (state.sceneId !== undefined && !state.declined)
      queueMicrotask(() => {
        if (stale(state) && server?.setScene) void core.refresh(sessionId);
        else void sync(sessionId, emit);
      });
  };

  const core: SceneKitCore = {
    html,
    sceneCalls: {
      handles,
      run: async (ctx) => {
        const state = stateOf(ctx.sessionId, ctx.history);
        state.sceneId = ctx.currentSceneId;
        await handle(
          ctx.sessionId,
          ctx.input.sceneId,
          ctx.commandId,
          ctx.input,
          emitter(ctx.sessionId, (sceneId, name, data) =>
            ctx.custom(sceneId, name, data),
          ),
        );
        if (stale(state)) await installWith(ctx.sessionId, ctx);
      },
    },
    install: async (ctx) => {
      stateOf(ctx.sessionId, ctx.history);
      await installWith(ctx.sessionId, ctx);
    },
    beforeTurn: async (ctx) => {
      const state = stateOf(ctx.sessionId, ctx.history);
      if (stale(state)) await installWith(ctx.sessionId, ctx);
    },
    inputNotes,
    askText: (input) => {
      const ask = options.asks?.[input.name];
      if (!ask)
        return [
          textBlock(
            `The scene sent \`${input.name}\`:\n${JSON.stringify(input.data)}`,
          ),
        ];
      const text = ask.text
        ? ask.text(input.data)
        : `The scene sent \`${input.name}\` (${ask.description}):\n${JSON.stringify(input.data)}`;
      return [textBlock(text)];
    },
    sessionLoaded,
    sessionClosed: (sessionId) => {
      const state = held.get(sessionId);
      for (const controller of state?.jobs.values() ?? [])
        controller.abort(new Error("the session closed"));
      if (state) state.closed = true;
      wake(sessionId);
      held.delete(sessionId);
    },
    sceneRejected: (ctx) => {
      const state = stateOf(ctx.sessionId);
      if (state.sceneId === ctx.input.sceneId) state.declined = true;
      wake(ctx.sessionId);
    },
    attach: (given) => {
      server = given;
    },
    sessions: () =>
      [...held.entries()]
        .filter(
          ([, state]) =>
            state.sceneId !== undefined &&
            state.installed !== undefined &&
            !state.declined &&
            !state.closed,
        )
        .map(([sessionId]) => sessionId),
    kit: (sessionId) => kitFor(sessionId, idleEmit(sessionId)),
    refresh: async (sessionId) => {
      const state = stateOf(sessionId);
      const install = server?.setScene;
      if (!stale(state) || !server || !install) return;
      const target = server;
      await installWith(sessionId, {
        newSceneId: () => newSceneId(),
        setScene: (scene) => install.call(target, sessionId, scene),
        custom: (sceneId, name, data) =>
          target.custom(sessionId, sceneId, name, data),
      });
    },
    runTool: (sessionId, name, args) =>
      invoke(name, args, {
        ...kitFor(sessionId, idleEmit(sessionId), false),
        commandId: crypto.randomUUID(),
        background: (label, work) => startJob(sessionId, label, work),
      }),
  };
  return core;
}

/** Where an installation's output goes: a turn, a scene call, or the
 * server outside both. A turn publishes the scene's assets itself. */
type InstallOutput = Pick<SceneOutput, "setScene" | "custom" | "newSceneId"> & {
  publishFile?(path: string, bytes: Uint8Array): Promise<AgentEvent>;
};

/** A bundle's entry, when the scene has assets. */
const SCENE_ENTRY = "index.html";

/** The session folder of a scene's assets. */
const SCENE_ASSET_FOLDER = "scene/";

/** One asset of the scene: its path in the scene and in the session. */
type SceneAsset = {
  path: string;
  sessionPath: string;
  bytes: Uint8Array;
  sha256: string;
};

/** The options' assets, checked and hashed once. */
function sceneAssets(
  given: Record<string, Uint8Array> | undefined,
): SceneAsset[] {
  return Object.entries(given ?? {}).map(([path, bytes]) => {
    if (!validSceneBundlePath(path) || path.toLowerCase().endsWith(".html"))
      throw new TypeError(
        `scene asset "${path}" is not a bundle path with a known extension other than .html (Portal.md, "Scene bundles")`,
      );
    return {
      path,
      sessionPath: `${SCENE_ASSET_FOLDER}${path}`,
      bytes,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  });
}

/** The SHA-256 of the version that a `publishFile` announced. */
function publishedSha(event: AgentEvent): string {
  const p = event.payload;
  return p.type === "fileAdded" ? p.sha256 : "";
}

/** A scene's document: its `html`, or its bundle entry's text. */
function sceneHtml(scene: {
  html?: string;
  entry?: string;
  files?: Record<string, SceneBundleFile>;
}): string | undefined {
  if (scene.html !== undefined) return scene.html;
  const entry =
    scene.entry === undefined ? undefined : scene.files?.[scene.entry];
  return entry?.text;
}

/** A scene definition without its id, to compare installations. */
function definitionKey(scene: {
  html?: string;
  files?: Record<string, SceneBundleFile>;
  title?: string;
  csp?: SceneDefinition["csp"];
  fileAccess?: string[];
}): string {
  return JSON.stringify([
    scene.html ?? null,
    scene.files ?? null,
    scene.title ?? null,
    scene.csp ?? null,
    scene.fileAccess ?? null,
  ]);
}

/** A schema as JSON, for the checker. */
export function jsonSchema(schema: TSchema | undefined): Schema | undefined {
  const json = schema === undefined ? undefined : toJson(schema);
  return isRecord(json) ? json : undefined;
}

/** A value as JSON: what the wire would carry. */
export function toJson<T>(value: T): JsonValue {
  if (value === undefined) return null;
  return parseJsonText(JSON.stringify(value)) ?? null;
}

/** Records one logged event in the kit's state. */
function scan(state: Held, event: AgentEvent): void {
  const p = event.payload;
  if (p.type === "setScene") {
    state.sceneId = p.sceneId;
    state.declined = false;
    state.installed = isKitScene(sceneHtml(p)) ? definitionKey(p) : undefined;
  } else if (p.type === "removeScene" && p.sceneId === state.sceneId)
    state.sceneId = undefined;
  else if (
    p.type === "echoCommand" &&
    p.command.type === "sceneRejected" &&
    p.command.sceneId === state.sceneId &&
    p.command.reason === "user-declined"
  )
    state.declined = true;
  else if (p.type === "fileAdded") state.files.set(p.path, p.sha256);
  else if (p.type === "fileRemoved") state.files.delete(p.path);
  else if (p.type === "custom") {
    if (p.name === KIT.chunk && isRecord(p.data)) {
      const whole = state.parts.add(
        String(p.data.key),
        Number(p.data.index),
        Number(p.data.count),
        String(p.data.part),
      );
      const parsed = whole === undefined ? undefined : parseJsonText(whole);
      const name = isRecord(parsed) ? readString(parsed.name) : undefined;
      if (isRecord(parsed) && name !== undefined)
        record(state, name, parsed.data ?? null);
    } else record(state, p.name, p.data);
  }
}

/** Records one whole kit event. */
function record(state: Held, name: string, data: JsonValue): void {
  if (!isRecord(data)) return;
  if (name === KIT.reply) {
    const id = readString(data.id);
    if (id) state.replies.set(id, data);
  } else if (name === KIT.slot) {
    const slot = readString(data.slot);
    const seq = readNumber(data.seq) ?? 0;
    const now = slot ? state.slots.get(slot) : undefined;
    if (slot && (!now || now.seq < seq))
      state.slots.set(slot, { seq, value: data.value ?? null });
  }
}

/** The whole call once its last part is in. */
function wholeCall(
  state: Pick<Held, "parts">,
  args: JsonValue,
): { name: string; call: { id: string; args: JsonValue } } | undefined {
  if (!isRecord(args)) return undefined;
  const whole = state.parts.add(
    String(args.key),
    Number(args.index),
    Number(args.count),
    String(args.part),
  );
  if (whole === undefined) return undefined;
  const parsed = parseJsonText(whole);
  const name = isRecord(parsed) ? readString(parsed.name) : undefined;
  if (!isRecord(parsed) || name === undefined) return undefined;
  const data = parsed.data;
  const id = isRecord(data) ? readString(data.id) : undefined;
  if (!isRecord(data) || !id) return undefined;
  return {
    name,
    call: { id, args: data.args ?? null },
  };
}

/** Background work the log shows running and never finished. */
function openJobs(history: readonly AgentEvent[]) {
  const jobs = new Map<string, { id: string; label: string }>();
  for (const event of history) {
    const p = event.payload;
    if (p.type !== "custom" || p.name !== KIT.job || !isRecord(p.data))
      continue;
    const id = readString(p.data.id);
    if (!id) continue;
    if (p.data.status === "running")
      jobs.set(id, { id, label: readString(p.data.label) ?? "" });
    else jobs.delete(id);
  }
  return [...jobs.values()];
}
