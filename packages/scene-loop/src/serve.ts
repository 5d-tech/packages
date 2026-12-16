// Serving an app over Portal: the SDK's `createAgentServer`, with the
// scene kit (`@5d-tech/agent-core`) for the wire. Events the scene may send are
// the kit's calls, views are its slots, notes and cues are its own, and a
// turn the loop asks for is a prompt the agent sends itself
// (`promptAsAgent`), so it is an ordinary turn in the chat.
//
// The agent emits blocks (Portal.md, "Blocks"), so its card lists
// `blocks`: a turn's runtime call that waits for the owner's approval blocks
// the call, and a task's blocks the task's own session with a block of no
// turn. Both wake on `recheck`.

import { readFileSync } from "node:fs";
import {
  type ApprovalWaitPolicy,
  agrtPublish,
  aliasModelsFromManifest,
  createRuntimeTools,
  createSceneKit,
  FilesRootStore,
  filesRootFrom,
  isRecord,
  picAccessFrom,
  type RuntimeTools,
  readString,
  runtimeAccessFrom,
  type SceneCall,
  say,
} from "@5d-tech/agent-core";
import { KIT } from "@5d-tech/agent-core/scene";
import {
  type AgentEvent,
  bearerTokenFromEnv,
  type ContentBlock,
  contentText,
  createAgentServer,
  currentFiles,
  type JsonValue,
  MemoryFileStore,
  OPENING_TURN_ID,
  parseFileReference,
  parseJsonText,
  type SceneDefinition,
  type SessionFileStore,
  type TurnContext,
  textBlock,
} from "@portal-protocol/core/v1";
import { type App, BUILT_IN } from "./app.ts";
import { type Clock, LoopEngine, systemClock } from "./loop.ts";
import { type EnvModelsOptions, envModels, type Models } from "./models.ts";
import { readTimerMark } from "./resumes.ts";

export type ServeOptions = {
  env?: Record<string, string | undefined>;
  /** The agent's agent.json, for the models its aliases stand for outside
   * the broker. */
  manifestPath?: string;
  /** Default: from the environment (see models.ts). */
  models?: Models;
  /** Outside the broker, make decisions with this llm alias. */
  decideWith?: string;
  /** Outside the broker, the model an alias stands for, over agent.json's
   * `recommended`: `{ default: "anthropic/claude-haiku-5.5" }`. */
  modelAliases?: Record<string, string>;
  /** Default: the runtime's tools in a sandbox, none elsewhere. */
  runtime?: RuntimeTools;
  /** How turns and tasks wait for the owner to approve a runtime call.
   * Default: @5d-tech/agent-core's `DEFAULT_APPROVAL_WAIT`. */
  approvalWait?: ApprovalWaitPolicy;
  /** Default: in a sandbox with a files folder ($FILES_ROOT), the folder,
   * each file published to the host, which serves it to the scene; else
   * memory, served by this agent. */
  files?: SessionFileStore;
  /** The limits the agent's card advertises and its file routes keep
   * (Portal.md, "Files"). Default: the SDK's, 1 GiB per file and 10 GiB
   * per session. Set them to what the host can hold. */
  fileLimits?: {
    maxFileBytes?: number;
    maxTotalBytes?: number;
    maxPendingUploads?: number;
  };
  clock?: Clock;
  /** More of the scene's definition: its `csp`, and the session folders it
   * may read (`fileAccess`, for images it shows). */
  scene?: Pick<SceneDefinition, "csp" | "fileAccess">;
  /** Lets the model run shell commands when the app asks (`turns.shell`).
   * Default: only in a sandbox, where the harness sets WORKSPACE_ROOT. */
  shell?: boolean;
};

/** What the scene gets besides the kit: the loop's own verbs. */
const SCENE_SHIM = `<script>(() => {
  const kit = window.kit;
  if (!kit) return;
  // The kit is frozen: a new one, with the loop's verbs added.
  window.kit = Object.freeze({
    ...kit,
    // One verb for input, whatever the agent does with it.
    send: (name, args, options) => kit.call(name, args === undefined ? null : args, options),
    // A view; a family's members arrive as (key, value).
    view: (name, fn) => kit.slot(name, fn),
    family: (name, fn) => kit.onSlot((slot, value, replay) => {
      if (slot.startsWith(name + ":")) fn(slot.slice(name.length + 1), value, replay);
    }),
    onTask: (fn) => kit.slot("${BUILT_IN.tasks}", (tasks, replay) => fn(tasks || [], replay)),
    cancelTask: (id) => kit.call("${BUILT_IN.cancel}", { id }),
    onTurn: (fn) => kit.slot("${BUILT_IN.turn}", (turn, replay) => fn(turn || { active: false, queued: 0 }, replay)),
    // The agent's messages in the chat, as text.
    onAnswer: (fn) => kit.onEvent((event, replay) => {
      const p = event.payload;
      if (p.type !== "messageEnd") return;
      fn((p.content || []).map((block) => block.text || "").join(""), replay);
    }),
  });
})();</script>`;

/** The prompt's text, with a line for each session file it attaches
 * (a `resource` block with a `files:` reference), so the model knows the
 * person sent them. */
export function promptWithFiles(
  ctx: Pick<TurnContext, "prompt" | "history">,
): string {
  const text = contentText(ctx.prompt);
  const files = currentFiles(ctx.history);
  const lines = ctx.prompt.flatMap((block) => {
    if (block.type !== "resource") return [];
    const reference = parseFileReference(block.uri);
    if (!reference) return [];
    const file = files.find((entry) => entry.path === reference.path);
    const type = block.mimeType ?? file?.mimeType ?? "of unknown type";
    const size = file ? `, ${sizeText(file.size)}` : "";
    return [`- ${reference.path} (${type}${size})`];
  });
  if (lines.length === 0) return text;
  return `${text}\n\nThe person attached these files:\n${lines.join("\n")}`.trim();
}

/** A size for people: bytes, KB or MB. */
function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** The HTML with the shim first in its head (the kit goes before it). */
function withShim(html: string): string {
  const head = /<head[^>]*>/iu.exec(html);
  if (!head) return `${SCENE_SHIM}${html}`;
  const at = head.index + head[0].length;
  return `${html.slice(0, at)}${SCENE_SHIM}${html.slice(at)}`;
}

const textOf = (content: readonly ContentBlock[]) =>
  content
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("");

/** What the model reads of a session's past. */
export type Conversation = {
  messages: { role: "user" | "assistant"; content: string }[];
  notes: string[];
};

/** The conversation before `turnId`, and the notes since the last prompt
 * before it. A turn's tool calls are left out: the model reads what was
 * said. So are long timers' scheduled resumes, which code answered. */
export function conversation(
  history: readonly AgentEvent[],
  turnId: string,
): Conversation {
  const messages: Conversation["messages"] = [];
  let notes: string[] = [];
  for (const event of history) {
    const p = event.payload;
    if (p.type === "echoCommand" && p.command.type === "prompt") {
      if (p.command.turnId === turnId) break;
      if (isTimerResume(event)) continue;
      const lead =
        notes.length === 0
          ? ""
          : `Since your last turn:\n${notes.map((note) => `- ${note}`).join("\n")}\n\n`;
      messages.push({
        role: "user",
        content: `${lead}${textOf(p.command.content)}`,
      });
      notes = [];
    } else if (p.type === "messageEnd" && p.turnId !== OPENING_TURN_ID)
      messages.push({ role: "assistant", content: textOf(p.content) });
    else if (p.type === "custom" && p.name === KIT.note && isRecord(p.data)) {
      const text = readString(p.data.text);
      if (text) notes.push(text);
    }
  }
  return { messages, notes };
}

/** Whether an event's sender is a scheduled resume: `{ kind: "trigger",
 * handle: "resume" }` (Portal.md, "Scheduled turns"). */
const fromResume = (event: AgentEvent | undefined) =>
  event?.sender?.kind === "trigger" && event.sender.handle === "resume";

/** Whether the turn's prompt is a scheduled resume. */
export function isResumeTrigger(
  history: readonly AgentEvent[],
  turnId: string,
): boolean {
  return fromResume(
    history.find(
      (event) =>
        event.payload.type === "echoCommand" &&
        event.payload.command.type === "prompt" &&
        event.payload.command.turnId === turnId,
    ),
  );
}

/** Whether an echo is a long timer's scheduled resume: the loop ran its
 * event and skipped the turn (`LoopEngine.resumed`). */
function isTimerResume(event: AgentEvent): boolean {
  const p = event.payload;
  return (
    fromResume(event) &&
    p.type === "echoCommand" &&
    p.command.type === "prompt" &&
    readTimerMark(textOf(p.command.content)) !== undefined
  );
}

/** The `agent.json` model aliases, for direct mode. */
function manifestAliases(path: string | undefined) {
  if (path === undefined) return {};
  try {
    return aliasModelsFromManifest(parseJsonText(readFileSync(path, "utf8")));
  } catch (error) {
    console.error(
      `scene-loop: could not read ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return {};
  }
}

/** Serves `app` over Portal. */
export async function serveApp<A, S>(
  app: App<A, S>,
  options: ServeOptions = {},
) {
  const def = app.def;
  const env = options.env ?? process.env;
  const modelOptions: EnvModelsOptions = {
    aliases: {
      ...manifestAliases(options.manifestPath),
      ...options.modelAliases,
    },
  };
  if (options.decideWith !== undefined)
    modelOptions.decideWith = options.decideWith;
  const models = options.models ?? envModels(env, modelOptions);
  const access = runtimeAccessFrom(env);
  const runtime =
    options.runtime ?? (access ? createRuntimeTools(access) : undefined);
  const engine = new LoopEngine(app, models, {
    runtime,
    approvalWait: options.approvalWait,
    clock: options.clock ?? systemClock,
    shell:
      (options.shell ?? env.WORKSPACE_ROOT !== undefined)
        ? { cwd: env.AEX_PROJECT_DIR || env.WORKSPACE_ROOT }
        : undefined,
  });

  // Every event the scene may send, and cancel, are the kit's calls.
  const calls: Record<string, SceneCall> = {};
  for (const [name, event] of Object.entries(app.events))
    if (!event.internal)
      calls[name] = (args, kit) =>
        engine.dispatch(name, args, "scene", kit.sessionId);
  calls[BUILT_IN.cancel] = (args, kit) =>
    engine.dispatch(BUILT_IN.cancel, args, "scene", kit.sessionId);

  const kit = createSceneKit({
    title: def.title,
    html: withShim(def.html),
    assets: def.assets,
    calls,
    scene: () => options.scene ?? {},
    sync: (scene) =>
      engine.sync(scene.sessionId, (name, value) => scene.set(name, value)),
  });

  const server = createAgentServer({
    name: def.title,
    description: def.description ?? def.title,
    capabilities: ["scene.v1", "blocks"],
    hydration: "events",
    bearerToken: bearerTokenFromEnv(env),
    files: {
      store: options.files ?? sessionFileStore(env),
      ...options.fileLimits,
    },
    openingPrompt: `Open ${def.title}`,
    sceneCalls: kit.sceneCalls,
    onSessionLoaded: (sessionId, history) => {
      kit.sessionLoaded(sessionId, history);
      expireOrphans(sessionId);
    },
    onSessionClosed: (sessionId) => {
      kit.sessionClosed(sessionId);
      engine.closeSession(sessionId);
    },
    onSceneRejected: kit.sceneRejected,
    async runTurn(ctx) {
      if (ctx.turnId === OPENING_TURN_ID) {
        await kit.install(ctx);
        return undefined;
      }
      await kit.beforeTurn(ctx);
      if (!kit.sessions().includes(ctx.sessionId)) await kit.install(ctx);
      // A long timer's scheduled resume: its event runs, with no model
      // turn, and nobody needs telling that this turn ended.
      if (
        isResumeTrigger(ctx.history, ctx.turnId) &&
        (await engine.resumed(ctx.sessionId, contentText(ctx.prompt)))
      )
        return { stopReason: "skipped" };
      const { messages, notes } = conversation(ctx.history, ctx.turnId);
      await engine.onTurn({
        sessionId: ctx.sessionId,
        turnId: ctx.turnId,
        text: promptWithFiles(ctx),
        history: messages,
        notes,
        voice: {
          signal: ctx.signal,
          say: (text) => say(ctx, text),
          toolCall: (toolName, input, title) =>
            ctx.toolCall(toolName, input, title),
          takeSteering: () => ctx.takeSteering().map(textOf),
          unblock: (blockId, outcome, result) =>
            ctx.unblock(blockId, outcome, result),
          waitForRecheck: (blockId, ms) => ctx.waitForRecheck(blockId, ms),
        },
      });
      return undefined;
    },
  });
  kit.attach(server);

  /** The blocks that a task of this process waits on, as
   * `sessionId blockId`. */
  const taskBlocks = new Set<string>();
  /** Closes the open blocks of an adopted log that no wait of this process
   * owns (Portal.md, "Blocks", lifetime): a turn or a task that waited on
   * one did not survive the restart, so nothing would close it. */
  const expireOrphans = (sessionId: string) => {
    for (const block of server.openBlocks(sessionId))
      if (!taskBlocks.has(`${sessionId} ${block.blockId}`))
        server.unblock(sessionId, {
          blockId: block.blockId,
          outcome: "expired",
        });
  };

  await engine.start({
    sessions: () => kit.sessions(),
    slot: (sessionId, name, value) => kit.kit(sessionId).set(name, value),
    note: (sessionId, text) => kit.kit(sessionId).note(text),
    cue: (sessionId, name, data: JsonValue) =>
      kit.kit(sessionId).cue(name, data),
    request: (sessionId, name, data, signal) =>
      kit.kit(sessionId).request(name, data, signal ? { signal } : {}),
    file: (sessionId, path, bytes, mimeType) =>
      kit.kit(sessionId).file(path, bytes, mimeType),
    startTurn: (sessionId, text) =>
      server.promptAsAgent(sessionId, [textBlock(text)]),
    block: (sessionId, blockId, kind, payload) => {
      try {
        server.block(sessionId, { blockId, kind, payload });
      } catch {
        // A used block ID, or a session that is gone: wait without a block.
        return false;
      }
      taskBlocks.add(`${sessionId} ${blockId}`);
      return true;
    },
    unblock: (sessionId, blockId, outcome, result) => {
      taskBlocks.delete(`${sessionId} ${blockId}`);
      try {
        server.unblock(
          sessionId,
          result === undefined
            ? { blockId, outcome }
            : { blockId, outcome, result },
        );
      } catch {
        // The session is gone, or the block was closed already.
      }
    },
    waitForRecheck: (sessionId, blockId, ms, signal) => {
      try {
        return server.waitForRecheck(sessionId, blockId, ms, signal);
      } catch {
        // The session is gone: wait out the interval, as a poll does.
        return new Promise((resolve) => {
          const timer = setTimeout(() => resolve(false), ms);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              resolve(false);
            },
            { once: true },
          );
        });
      }
    },
  });

  return { fetch: server.fetch, server, engine };
}

/** Store session files in FILES_ROOT when supplied. A local BYO run serves that
 * folder over Portal itself. With a runtime URL, publish each write to the host. */
function sessionFileStore(
  env: Record<string, string | undefined>,
): SessionFileStore {
  const root = filesRootFrom(env);
  if (!root) return new MemoryFileStore();
  return new FilesRootStore(root, {
    publish: picAccessFrom(env).root ? agrtPublish : undefined,
  });
}
