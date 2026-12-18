// A Portal server with one Pi session per Portal session.
//
// The server advertises `hydration: "events"`: the Portal log is the source
// of truth, and the Pi sessions held here are a cache. A session this process
// does not hold is rebuilt from the log (history.ts) and handed to the
// caller's `createSession`; then its turn runs (turn.ts).
//
// Scenes and HTML cards are on unless `scenes: false`: the session gets the
// scene tools (scenes.ts), the card advertises `scene.v1`, a scene's input
// runs as a turn, and a declined scene is told to the model. Scene input
// the agent handles itself (`ownInput`) runs without Pi or the model.
//
// With session files, the server also exposes `sessionIds`, `listFiles` and
// `announceFile`, so that a host's publish spool can be followed
// (`followPublishSpool` in `@5d-tech/agent-core`) and each file that the host
// publishes from the files folder gets its `fileAdded` (axe agent-process.md).

import type { Api, Model } from "@earendil-works/pi-ai";
import type {
  AgentSession,
  SessionManager,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  type AgentEvent,
  type AgentServer,
  type AgentServerOptions,
  type ContentBlock,
  type CustomCommand,
  type CustomTurnContext,
  createAgentServer,
  eventsBeforeTurn,
  type FileListEntry,
  OPENING_TURN_ID,
  type SceneCalls,
  type SceneRejectedContext,
  sceneDeclinedText,
  sceneInputText,
  sceneUnsupportedText,
  type TurnContext,
  type TurnOutputContext,
  textBlock,
  transcriptFromEvents,
  type WireAgentCard,
} from "@portal-protocol/core/v1";
import {
  afterCheckpoint,
  type CheckpointWrite,
  newestCheckpoint,
  type RestoredCheckpoint,
  turnsSinceCheckpoint,
  writeCheckpoint,
} from "./checkpoint.ts";
import { fileTools } from "./file-tools.ts";
import {
  type LocalFileLookup,
  transcriptImages,
  withTextImageAttachments,
} from "./files.ts";
import { sessionFromHistory } from "./history.ts";
import { HTML_INPUT_TOOLS, SceneSlot, sceneTools } from "./scenes.ts";
import { QUESTION_INTERRUPTED, restoredQuestion } from "./triggers.ts";
import { type BlockOf, runTurn } from "./turn.ts";

/** What `createSession` gets to build one Pi session. */
export type PiSessionRequest = {
  /** The conversation before this turn: empty for a new session, rebuilt
   * from the log for one this process does not hold. */
  sessionManager: SessionManager;
  /** Tools the server adds (the scene tools, and `publish_file`); pass them
   * to Pi as `customTools`. */
  tools: ToolDefinition[];
  /** The session's scene slot: the running turn and the current scene, for
   * the agent's own scene tools. */
  slot: SceneSlot;
  /** The turn the session is created for. */
  ctx: TurnOutputContext;
  /** The newest checkpoint the session was rebuilt from: the agent's own
   * state there (`harness`), and the events after it, which are all a
   * cut seed holds. Absent for a session with no checkpoint. */
  checkpoint?: RestoredCheckpoint & { after: readonly AgentEvent[] };
};

/** What the `checkpoint` hook is asked with, at the start of a turn. */
export type CheckpointRequest = {
  ctx: TurnOutputContext;
  slot: SceneSlot;
  /** Turns that ended since the newest checkpoint. */
  turnsSince: number;
};

/** The card facts that `PiAgentServerOptions.card` may set. The server owns
 * every other option, `hydration` among them. */
const PI_CARD_FACTS = [
  "displayName",
  "version",
  "requires",
  "identifier",
  "publisher",
  "links",
  "icon",
  "bundle",
  "otherInterfaces",
] as const;

/** More of the card's facts, for `PiAgentServerOptions.card`. */
export type PiCardFacts = Pick<
  AgentServerOptions,
  (typeof PI_CARD_FACTS)[number]
>;

/** Copies one card fact from `from` to `to`, when it is set. */
function copyCardFact<K extends (typeof PI_CARD_FACTS)[number]>(
  key: K,
  from: PiCardFacts,
  to: AgentServerOptions,
): void {
  const value = from[key];
  if (value !== undefined) to[key] = value;
}

/** Copies only the declared card facts of `card` into `to`. A type does not
 * stop an object from holding more keys (for example `hydration`), so the
 * whole object is never assigned: an extra key would replace an option that
 * the server owns. */
function copyCardFacts(card: PiCardFacts, to: AgentServerOptions): void {
  for (const key of PI_CARD_FACTS) copyCardFact(key, card, to);
}

export type PiAgentServerOptions = {
  /** The agent card's `agent.name`. */
  name: string;
  description?: string;
  /** More of the card's facts (`AgentServerOptions`): the agent's display
   * name, version, requirements, links, icon and publisher. */
  card?: PiCardFacts;
  /** More card features (Portal.md, "Card features"), such as `blocks`
   * for an agent that emits blocks. The server itself advertises
   * `scene.v1` with scenes. */
  features?: readonly string[];
  /** @deprecated Use `features`. Merged into it; the retired hint values
   * are left out of the card's `agent.features`. */
  capabilities?: readonly string[];
  /** When set, every route but the card requires this bearer token
   * (`PORTAL_BEARER_TOKEN`, axe agent-process.md, "Environment"). */
  bearerToken?: string;
  /** Working directory of rebuilt Pi sessions, and of scene folder paths. */
  cwd: string;
  /** The model rebuilt assistant messages are attributed to. */
  model: Model<Api>;
  /** HTML cards and scenes. Default: true. */
  scenes?: boolean;
  /**
   * Session files (Portal.md, "Files"): the store and limits passed to the
   * SDK server. With them, `show_scene` publishes a folder's binary files
   * (images, fonts, media) and its large text files as session files.
   * Without them, the agent has no files, and a scene folder may hold text
   * files only, sent inline (at most 1 MiB).
   */
  files?: AgentServerOptions["files"];
  /**
   * Where a session file is on local disk, once present: for example
   * `FilesRootStore.localPath` from `@5d-tech/agent-core`, over axe's
   * FILES_ROOT. With it, the note for each file a prompt names gives its
   * local path (so the model can read it with its own tools), and the turn
   * waits for a file the host is still fetching.
   */
  localFile?: LocalFileLookup;
  /**
   * The session's files folder (axe's FILES_ROOT). With `files`, the session
   * gets the `publish_file` tool (file-tools.ts): the model publishes a file
   * it wrote there before it names it with a `files:` reference.
   */
  filesRoot?: string;
  /**
   * More tools whose `html` input the log records as its size only, as it
   * does for `show_html` and `show_scene`: tools that send their markup to a
   * scene, which carries it already. Also inside the objects of an array
   * input, such as a list of patches.
   */
  htmlInputTools?: readonly string[];
  /**
   * What a scene's input reads as to the model: at its own turn, and in a
   * session rebuilt from the log. Default: the SDK's `sceneInputText`.
   */
  customInput?: (input: CustomCommand) => ContentBlock[];
  /**
   * Scene input the agent handles itself, without Pi or the model: a
   * deterministic write to disk, say. A turn needs no model output, only its
   * start and end; `run` should record what it did as a tool call.
   */
  ownInput?: OwnInput;
  /**
   * Scene input that code handles at once, even while a turn runs
   * (`sceneCalls` of the SDK server; a proof of concept that departs from
   * Portal.md). Pi never sees these inputs.
   */
  sceneCalls?: SceneCalls;
  /**
   * Asked at the start of each turn whether to write a Portal checkpoint
   * through the previous turn's end. Return the summary and the agent's own
   * state to write one: a session rebuilt later starts there, and a host can
   * resume with only the events after it. The agent's state must be as it
   * was at the previous turn's end, which it is before the turn runs.
   */
  checkpoint?: (request: CheckpointRequest) => CheckpointWrite | undefined;
  /**
   * Runs the opening turn of every new session, without Pi: for example to
   * install a scene before the person says anything. The opening turn is
   * left out of the conversation Pi sees.
   */
  opening?: (ctx: TurnContext) => Promise<void>;
  /**
   * The opening prompt of every new session, for an agent that speaks first
   * through its model (Portal.md, "Opening greeting"): the turn runs
   * through Pi like any other, with the sender `system`. Ignored when
   * `opening` is set.
   */
  openingPrompt?: string;
  /**
   * Runs before every turn that reaches Pi, once the turn's session exists:
   * for example to read the run's model facts again, which a host can change
   * between turns. A failure is logged and the turn runs anyway.
   */
  beforeTurn?: (ctx: TurnOutputContext) => Promise<void>;
  /**
   * Runs after every turn that reached Pi, however it ended: for example to
   * save the agent's folders. A failure is logged.
   */
  afterTurn?: (ctx: TurnOutputContext) => Promise<void>;
  /**
   * What the model reads as a turn's prompt, from the prompt the turn got:
   * for example a note on who sent it (`senderNote`). Not for scene input.
   * The log keeps the prompt as it came.
   */
  turnPrompt?: (
    ctx: TurnOutputContext,
    prompt: readonly ContentBlock[],
  ) => readonly ContentBlock[] | Promise<readonly ContentBlock[]>;
  /**
   * Called once a host loaded a session from its log (`PUT` with events),
   * before any turn creates its Pi session: for work the agent keeps outside
   * its turns (`onSessionLoaded` of the SDK server).
   */
  onSessionLoaded?: AgentServerOptions["onSessionLoaded"];
  /**
   * Called once a client closed a session (`DELETE`): for work the agent
   * keeps outside its turns, which should stop. A failure is logged.
   */
  onSessionClosed?: (sessionId: string) => void;
  /**
   * Text the model reads just before a turn's input, read from the log: for
   * example what scene calls did since the model's last turn. It must
   * depend only on the events before the turn's `turnStart` (all of
   * `history` when the turn has none yet), because a session rebuilt later
   * gives each past turn the same text again. Return undefined for none.
   */
  inputNotes?: (
    history: readonly AgentEvent[],
    turnId: string,
  ) => string | undefined;
  /**
   * Says which successful tool results block their call (Portal.md,
   * "Blocks"); see `BlockOf`. An agent that gives it also lists `blocks`
   * in `features`, gives `onRecheck`, and closes each block with
   * `PiAgentServer.unblock`.
   */
  blockOf?: BlockOf;
  /** Called for each accepted `recheck` of an open block (`onRecheck` of
   * the SDK server). */
  onRecheck?: AgentServerOptions["onRecheck"];
  /** Creates the Pi session for one Portal session. */
  createSession(request: PiSessionRequest): Promise<AgentSession>;
};

/** Scene input the agent handles itself (see `ownInput`). */
export type OwnInput = {
  /** Whether the agent handles this input. It must depend on the input
   * alone: a session rebuilt from the log uses it to leave these turns out
   * of the conversation Pi sees. */
  handles(input: CustomCommand): boolean;
  /** Runs the turn. `slot` is the session's scene slot; the session's Pi
   * session has been created by then. */
  run(ctx: CustomTurnContext, slot: SceneSlot): Promise<void>;
};

export type PiAgentServer = {
  card(): WireAgentCard;
  fetch(request: Request): Promise<Response>;
  /** The IDs of the sessions this process holds open now. */
  sessionIds(): string[];
  /** The current files of an open session (`AgentServer.listFiles`). */
  listFiles(sessionId: string): FileListEntry[];
  /** Emits `fileAdded` for a version whose bytes the store already holds,
   * such as a file the host published from the files folder
   * (`AgentServer.announceFile`). Pass this server to `followPublishSpool`
   * from `@5d-tech/agent-core`. */
  announceFile: AgentServer["announceFile"];
  /** Emits `fileRemoved` for one of the agent's own files, as a host's
   * publish spool asks (`AgentServer.removeFile`). */
  removeFile: AgentServer["removeFile"];
  /** Starts a turn the agent injected to continue its own work, with the
   * sender `agent` (`AgentServer.promptAsAgent`). Undefined while a turn is
   * active, or for a session this process does not hold; throws for content
   * that is not well-formed Unicode. */
  promptAsAgent: AgentServer["promptAsAgent"];
  /** Sends scene output outside a turn, as background work does
   * (`AgentServer.custom`). */
  custom: AgentServer["custom"];
  /** Closes an open block of a session with its outcome
   * (`AgentServer.unblock`). */
  unblock: AgentServer["unblock"];
  /** The open blocks of a session (`AgentServer.openBlocks`). */
  openBlocks: AgentServer["openBlocks"];
};

/** One Portal session's Pi session and scene slot. */
type HeldSession = {
  session: Promise<AgentSession>;
  slot: SceneSlot;
};

/** Creates the Portal server. */
export function createPiAgentServer(
  options: PiAgentServerOptions,
): PiAgentServer {
  const scenes = options.scenes ?? true;
  const customInput =
    options.customInput ??
    ((input: CustomCommand) => [
      textBlock(sceneInputText(input.sceneId, input.name, input.data)),
    ]);
  const sessions = new Map<string, HeldSession>();
  const htmlInputTools = new Set([
    ...HTML_INPUT_TOOLS,
    ...(options.htmlInputTools ?? []),
  ]);

  /** The held session, or a new one with the conversation before `ctx`. */
  function sessionFor(ctx: TurnOutputContext): HeldSession {
    const held = sessions.get(ctx.sessionId);
    if (held) return held;
    const restored = newestCheckpoint(ctx.history);
    const after = afterCheckpoint(ctx.history, restored);
    const slot = new SceneSlot(after, restored?.sceneId);
    // A model that takes images gets, after a rebuild, the images that the
    // prompts named in their text too, as it did live.
    const history = takesImages()
      ? withTextImageAttachments(ctx.history, ctx.fileBase)
      : ctx.history;
    const session = (async () => {
      const request: PiSessionRequest = {
        sessionManager: sessionFromHistory(
          ctx.sessionId,
          options.cwd,
          history,
          ctx.turnId,
          options.model,
          {
            customInput,
            skipOpening: options.opening !== undefined,
            ownInput: notConversation,
            notes: inputNotesFor(history),
            fileBase: ctx.fileBase,
            images: await historyImages(ctx, history),
          },
        ),
        tools: [
          ...(scenes
            ? sceneTools(slot, options.cwd, options.files !== undefined)
            : []),
          ...(options.files && options.filesRoot !== undefined
            ? fileTools(slot, options.filesRoot)
            : []),
        ],
        slot,
        ctx,
      };
      if (restored) request.checkpoint = { ...restored, after };
      return options.createSession(request);
    })();
    const created = { session, slot };
    sessions.set(ctx.sessionId, created);
    session.catch(() => sessions.delete(ctx.sessionId));
    return created;
  }

  /** True for an agent with files whose model takes image input. */
  function takesImages(): boolean {
    return options.files !== undefined && options.model.input.includes("image");
  }

  /** The images that earlier prompts attached (or named in their text, in
   * `history` from `withTextImageAttachments`), for a model that takes
   * images and an agent with files; empty otherwise. */
  async function historyImages(
    ctx: TurnOutputContext,
    history: readonly AgentEvent[],
  ) {
    if (!takesImages()) return new Map();
    // The turn's own prompt is read by the turn itself (turn.ts).
    const blocks = transcriptFromEvents(
      eventsBeforeTurn(history, ctx.turnId),
      ctx.fileBase,
    ).flatMap((message) => (message.role === "user" ? message.blocks : []));
    return transcriptImages(
      blocks,
      (path, sha256) => ctx.readFile(path, sha256),
      (path, sha256) => ctx.fileInfo(path, sha256),
    );
  }

  /** The agent's notes for each turn of `history`, for a rebuild. */
  function inputNotesFor(history: readonly AgentEvent[]) {
    const notes = options.inputNotes;
    if (!notes) return undefined;
    return (turnId: string) => notes(history, turnId);
  }

  /** The turn's input with the agent's notes before it. A failure is
   * logged and the input goes alone. */
  function withInputNotes(
    ctx: TurnOutputContext,
    prompt: readonly ContentBlock[],
  ): readonly ContentBlock[] {
    if (!options.inputNotes) return prompt;
    try {
      const note = options.inputNotes(ctx.history, ctx.turnId);
      return note ? [textBlock(note), ...prompt] : prompt;
    } catch (error) {
      console.error(
        `portal-pi: turn ${ctx.turnId}: inputNotes failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return prompt;
    }
  }

  /** Runs one turn with `input` as the input. */
  async function run(ctx: TurnOutputContext, input: readonly ContentBlock[]) {
    if (ctx.signal.aborted) return;
    const prompt = withInputNotes(ctx, input);
    const held = sessionFor(ctx);
    await held.session;
    checkpointIfAsked(ctx, held.slot);
    await beforeTurn(ctx);
    try {
      return await runTurn(
        await held.session,
        ctx,
        prompt,
        held.slot,
        htmlInputTools,
        options.localFile,
        options.blockOf,
      );
    } finally {
      await afterTurn(ctx);
    }
  }

  /** Runs the agent's `afterTurn` hook. A failure is logged. */
  async function afterTurn(ctx: TurnOutputContext) {
    if (!options.afterTurn) return;
    try {
      await options.afterTurn(ctx);
    } catch (error) {
      console.error(
        `portal-pi: turn ${ctx.turnId}: afterTurn failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** Runs the agent's `beforeTurn` hook. A failure is logged and the turn
   * runs anyway. */
  async function beforeTurn(ctx: TurnOutputContext) {
    if (!options.beforeTurn) return;
    try {
      await options.beforeTurn(ctx);
    } catch (error) {
      console.error(
        `portal-pi: turn ${ctx.turnId}: beforeTurn failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** Writes a checkpoint when the agent asks for one. A failure is logged
   * and the turn runs anyway. */
  function checkpointIfAsked(ctx: TurnOutputContext, slot: SceneSlot) {
    if (!options.checkpoint) return;
    try {
      const write = options.checkpoint({
        ctx,
        slot,
        turnsSince: turnsSinceCheckpoint(ctx.history, notConversation),
      });
      if (write) writeCheckpoint(ctx, write);
    } catch (error) {
      console.error(
        `portal-pi: turn ${ctx.turnId}: the checkpoint was not written: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** True, after its notice, for a turn resumed from the log while its
   * question waits: it cannot take a `respond` any more, so it ends without
   * Pi, and the answer comes in a message. */
  function interrupted(ctx: TurnOutputContext): boolean {
    if (!restoredQuestion(ctx.history, ctx.turnId)) return false;
    ctx.notice("question_interrupted", QUESTION_INTERRUPTED, "warning");
    return true;
  }

  /** Runs one scene input's turn: by the agent itself, or with Pi. */
  async function runCustom(ctx: CustomTurnContext) {
    if (interrupted(ctx)) return undefined;
    const own = options.ownInput;
    if (!own?.handles(ctx.input)) return run(ctx, customInput(ctx.input));
    if (ctx.signal.aborted) return undefined;
    const held = sessionFor(ctx);
    await held.session;
    await own.run(ctx, held.slot);
    return undefined;
  }

  /** Tells the model, at its next turn, that a scene was not shown. */
  async function sceneRejected(ctx: SceneRejectedContext): Promise<void> {
    const held = sessions.get(ctx.sessionId);
    // A session rebuilt later reads the rejection from the log.
    if (!held || ctx.replayed) return;
    const { sceneId, reason } = ctx.input;
    if (held.slot.sceneId === sceneId) held.slot.sceneId = undefined;
    const text =
      reason === "bundle-unsupported"
        ? sceneUnsupportedText(sceneId)
        : sceneDeclinedText(sceneId);
    await (await held.session).sendCustomMessage(
      { customType: "scene_rejected", content: text, display: false },
      { deliverAs: "nextTurn" },
    );
  }

  /** Scene input that is not conversation: the agent's own, and scene
   * calls. */
  const notConversation = (input: CustomCommand): boolean =>
    options.ownInput?.handles(input) === true ||
    options.sceneCalls?.handles(input) === true;

  const serverOptions: AgentServerOptions = {
    name: options.name,
    description: options.description,
    hydration: "events",
    runTurn: async (ctx) => {
      if (options.opening && ctx.turnId === OPENING_TURN_ID) {
        await options.opening(ctx);
        return undefined;
      }
      if (interrupted(ctx)) return undefined;
      return run(
        ctx,
        options.turnPrompt
          ? await options.turnPrompt(ctx, ctx.prompt)
          : ctx.prompt,
      );
    },
  };
  // The engine starts the opening turn from a prompt; this one never reaches
  // Pi, and clients do not show an opening prompt as the person's words.
  if (options.opening) serverOptions.openingPrompt = "Open the session.";
  else if (options.openingPrompt?.trim())
    serverOptions.openingPrompt = options.openingPrompt;
  if (options.files) serverOptions.files = options.files;
  if (options.sceneCalls) serverOptions.sceneCalls = options.sceneCalls;
  if (options.bearerToken) serverOptions.bearerToken = options.bearerToken;
  if (options.onSessionLoaded)
    serverOptions.onSessionLoaded = options.onSessionLoaded;
  if (options.onRecheck) serverOptions.onRecheck = options.onRecheck;
  serverOptions.features = [
    ...new Set([
      ...(scenes ? ["scene.v1"] : []),
      ...(options.features ?? []),
      ...(options.capabilities ?? []),
    ]),
  ];
  if (options.card) copyCardFacts(options.card, serverOptions);
  if (scenes) {
    serverOptions.runCustomTurn = runCustom;
    serverOptions.onSceneRejected = sceneRejected;
  }
  const server = createAgentServer(serverOptions);

  return {
    card: () => server.card(),
    sessionIds: () => server.sessionIds(),
    listFiles: (sessionId) => server.listFiles(sessionId),
    announceFile: server.announceFile.bind(server),
    removeFile: server.removeFile.bind(server),
    promptAsAgent: (sessionId, content) =>
      server.promptAsAgent(sessionId, content),
    custom: (sessionId, sceneId, name, data) =>
      server.custom(sessionId, sceneId, name, data),
    unblock: (sessionId, input) => server.unblock(sessionId, input),
    openBlocks: (sessionId) => server.openBlocks(sessionId),
    async fetch(request) {
      const response = await server.fetch(request);
      const sessionId = closedSessionId(request, response);
      if (sessionId) {
        void sessions
          .get(sessionId)
          ?.session.then((session) => session.dispose());
        sessions.delete(sessionId);
        try {
          options.onSessionClosed?.(sessionId);
        } catch (error) {
          console.error(
            `portal-pi: session ${sessionId}: onSessionClosed failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      return response;
    },
  };
}

/** Returns the session ID from a successful Portal close request. */
function closedSessionId(
  request: Request,
  response: Response,
): string | undefined {
  if (request.method !== "DELETE" || !response.ok) return undefined;
  const match = new URL(request.url).pathname.match(
    /^\/portal\.v1\/sessions\/([^/]+)\/?$/,
  );
  return match?.[1] ? decodeURIComponent(match[1]) : undefined;
}
