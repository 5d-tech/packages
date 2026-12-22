// portal.v1 server: an in-memory session engine plus a Web `fetch` handler.
//
// The engine owns everything the spec makes a server responsibility — session
// records, contiguous sequencing, command idempotency, the one-active-turn
// invariant, subscription replay with catch-up snapshots, and events-mode
// hydration — and delegates only the actual "thinking" to a caller-provided
// `runTurn` function via a TurnContext of emit helpers. That split is what
// makes the fixture agent and the prototype ~100 lines each.
//
// State is deliberately in-memory: an `events`-hydration agent is a pure
// function over its session log, so durability belongs to whoever holds the
// log (the client or a platform), not to this process. `dropSessionState`
// exists so tests can simulate a crash/revival cycle. The one exception is the
// bytes of session files, which the log names but does not hold: with the
// `files` option the engine keeps them in a `SessionFileStore`
// (file-store.ts) and serves the three file routes from it.

import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex } from "@noble/hashes/utils";
import {
  bearerChallenge,
  isResourceMetadataUrl,
  isValidSessionId,
} from "./auth.ts";
import {
  applyBlockEvent,
  type BlockState,
  blockStateIn,
  emptyBlockState,
  type OpenBlock,
} from "./blocks.ts";
import {
  ICON_MAX_BYTES,
  type IconMediaType,
  iconMediaType,
  RETIRED_CARD_HINTS,
  withLegacyCardFields,
} from "./card.ts";
import {
  canonicalDigest,
  commandDigest,
  commandFromEventPayload,
} from "./checkpoint.ts";
import {
  type CheckpointCandidate,
  type CheckpointCapture,
  captureEngineCheckpointState,
  decodeCheckpointData,
  type EngineCheckpointState,
  emptyEngineCheckpointState,
  type LegacyEngineCheckpointState,
  parseEngineCheckpointState,
  type RestoreCheckpointContext,
} from "./engine-checkpoint.ts";
import type { ByteRange, SessionFileStore } from "./file-store.ts";
import {
  compareFilePaths,
  currentFiles,
  cutToBytes,
  decodeFilePath,
  encodeFilePath,
  fileHistory,
  fileTypeFromPath,
  firstBrokenReference,
  isMediaType,
  isSha256Hex,
  isUploadPath,
  latestVersion,
  liveFileVersions,
  type ResolvedFile,
  resourceFileReferences,
  UPLOAD_NAME_MAX_BYTES,
  UPLOADS_FOLDER,
  uploadNameSegment,
  validFilePath,
} from "./files.ts";
import { checkIdAgainstFloor, newSceneId, newTimeOrderedId } from "./ids.ts";
import { resolveSceneBundle } from "./scene-bundle.ts";
import {
  SCENE_ENTRY_FILE_MAX_BYTES,
  SCENE_EVENT_MAX_WIRE_BYTES,
  validSceneWireBytes,
} from "./scene-limits.ts";
import { acceptsGzip, serializeSseFrame } from "./sse.ts";
import {
  type AddFileCommand,
  type AgentCard,
  type AgentEvent,
  type Artifact,
  type BlockedEvent,
  type BlockResult,
  type BundleLink,
  type CancelCommand,
  type CardAgent,
  type CardAuthMethod,
  type CardEndpoint,
  type CardLinks,
  type CardPublisher,
  type CardRequires,
  type CheckpointEvent,
  type CommandAck,
  type CommandPayload,
  type CommandRequest,
  type ContentBlock,
  type CustomCommand,
  contentText,
  type ErrorInfo,
  type EventPayload,
  type FileAddedEvent,
  type FileList,
  type FileListEntry,
  type HydrationMode,
  isDurable,
  type JsonObject,
  type JsonValue,
  LEGACY_PROTOCOL_NAME,
  LEGACY_PROTOCOL_PATH,
  type LegacyCardAuth,
  type OtherInterface,
  PortalError,
  PROTOCOL_NAME,
  PROTOCOL_PATH,
  type PromptCommand,
  type ProtocolErrorBody,
  type ProtocolErrorCode,
  type RecheckCommand,
  type RemoveFileCommand,
  type RequestEvent,
  type RespondCommand,
  type SceneDefinition,
  type SceneEventPayload,
  type SceneRejectedCommand,
  type SceneSource,
  type SceneView,
  type Sender,
  type SessionState,
  type SteerCommand,
  type StopReason,
  type ToolCallEvent,
  type ToolStatus,
  type TurnEndEvent,
  type UnblockedEvent,
  type UploadedFile,
  type Usage,
  type WireAgentCard,
} from "./types.ts";
import {
  parseCommandRequest as decodeCommandRequest,
  parseAgentEvent,
  parseCreateSessionRequest,
  parseHydrateSessionRequest,
  parseJsonText,
  parseSceneEventPayload,
} from "./wire.ts";

// ---------------------------------------------------------------------------
// Turn context — the surface a brain implementation programs against
// ---------------------------------------------------------------------------

/** Handle for one open assistant message. */
export interface MessageHandle {
  readonly messageId: string;
  /** Streams a transient text delta (contentIndex 0). */
  text(delta: string): void;
  /** Streams a transient thinking delta. The engine also buffers it, so the
   * message's durable `thinkingEnd` carries the complete trace. */
  thinking(delta: string): void;
  /** Emits the canonical messageEnd. Content defaults to the accumulated
   * text deltas; pass blocks to override. */
  end(content?: ContentBlock[]): void;
}

/** Handle for one tool call. Created in `pending` with complete input. */
export interface ToolCallHandle {
  readonly toolCallId: string;
  inProgress(): void;
  complete(output?: JsonObject, content?: ContentBlock[]): void;
  fail(output?: JsonObject): void;
  /**
   * Blocks the call on something outside the conversation (Portal.md,
   * "Blocks"): emits a `blocked` event that names the call. No `toolCall`
   * event for the call follows it. The turn may end; a turn that blocked a
   * call and returns no other stop reason ends `blocked`.
   * Close the block later with `AgentServer.unblock`. Throws
   * `400 invalid-command` for an empty or already used `blockId` or an
   * empty `kind`, and `409 invalid-command` when the call already ended.
   */
  block(blockId: string, kind: string, payload?: JsonObject): void;
}

/** The answer a `respond` command gave to an elicitation request. */
export interface RequestAnswer {
  content?: ContentBlock[];
  decision?: string;
}

/** What `runTurn` returns to shape the terminal turnEnd. Returning nothing is
 * an ordinary endTurn. */
export interface TurnResult {
  stopReason?: Extract<
    StopReason,
    "endTurn" | "declined" | "refusal" | "skipped" | "blocked"
  >;
  artifacts?: Artifact[];
  usage?: Usage;
}

/**
 * A brain failure that reports the tokens the turn spent before it failed.
 * Throw it from `runTurn` or `runCustomTurn` when model calls completed
 * before the failure: they were paid for, so the failed `turnEnd` carries
 * `usage` and the conversation's token count stays correct. Any other thrown
 * value ends the turn the same way, with no usage.
 */
export class TurnFailedError extends Error {
  override readonly name = "TurnFailedError";
  readonly usage: Usage | undefined;

  constructor(message: string, options?: { usage?: Usage; cause?: unknown }) {
    super(message, { cause: options?.cause });
    this.usage = options?.usage;
  }
}

/** Scene writes share the engine's sequencing, binding, and persistence boundary. */
export interface SceneOutput {
  /** Installs a fresh immutable baseline and invalidates the previous installation. */
  setScene(scene: SceneDefinition): AgentEvent;
  /** Emits durable application state for the current installation. */
  custom(sceneId: string, name: string, data: JsonValue): AgentEvent;
  /** Asks clients to show the current installation (`scene`) or the
   * conversation (`chat`) without removing it or cancelling a turn. */
  setSceneView(sceneId: string, view: SceneView): AgentEvent;
  /** Clears the matching installation without cancelling a turn. */
  removeScene(sceneId: string): AgentEvent;
  /** A new scene ID for this session: time-ordered and above its ID floor,
   * so a client with a faster clock cannot make it look already covered. */
  newSceneId(): string;
}

/** Turn ID and command ID of the opening turn (see `openingPrompt`). */
export const OPENING_TURN_ID = "opening";

/** Output helpers shared by prompt and custom turns. */
export interface TurnOutputContext extends SceneOutput {
  readonly sessionId: string;
  readonly turnId: string;
  /** Aborted when a cancel command is accepted for this turn. */
  readonly signal: AbortSignal;
  /** The durable log up to and including this turn's accepted input echo. */
  readonly history: readonly AgentEvent[];
  /** Session file versions that come before `history`: after a cut seed,
   * the versions that the checkpoint recorded (Portal.md, "Resolution");
   * otherwise empty. Pass it with `history` to `transcriptFromEvents` or
   * `resolveFileReference`, so that a reference to a file announced in the
   * covered prefix still resolves. */
  readonly fileBase: readonly ResolvedFile[];
  /** Captures state at a completed, settled source boundary before summarization. */
  captureCheckpoint(throughSequence: number): CheckpointCapture;
  /** Atomically validates the source binding and appends the accepted checkpoint. */
  appendCheckpoint(
    capture: CheckpointCapture,
    candidate: CheckpointCandidate,
  ): AgentEvent;
  /** Opens an assistant message (emits messageStart). */
  message(): MessageHandle;
  /** Starts a tool call in `pending` with complete input. */
  toolCall(toolName: string, input: JsonObject, title?: string): ToolCallHandle;
  /** Emits a request event and waits for the matching respond command.
   * Rejects with the abort reason if the turn is cancelled while waiting. */
  request(kind: string, payload?: JsonObject): Promise<RequestAnswer>;
  /** Opens a block of no tool call in this turn (Portal.md, "Blocks"):
   * emits its `blocked` event. Close it later with `AgentServer.unblock`.
   * Throws when `blockId` was already used in the session. To block a tool
   * call, use `ToolCallHandle.block`. */
  block(blockId: string, kind: string, payload?: JsonObject): void;
  /** Closes an open block of this session: `AgentServer.unblock` for the
   * turn's session. A turn that waits for its own block in place (and does
   * not end `blocked`) closes it with this before it uses the outcome. */
  unblock(blockId: string, outcome: string, result?: BlockResult): AgentEvent;
  /**
   * Waits for a `recheck` that names `blockId`, at most `ms` milliseconds.
   * Resolves `true` when one is accepted, and `false` when the time runs out
   * or the turn is cancelled. A recheck carries no authority: check the
   * party the block waits for again either way. Pair it with your own poll
   * interval, so a missed recheck costs one interval, not the wait.
   */
  waitForRecheck(blockId: string, ms: number): Promise<boolean>;
  /** Drains steering content queued by steer commands since the last call. */
  takeSteering(): ContentBlock[][];
  notice(
    kind: string,
    message: string,
    level?: "info" | "warning" | "error",
  ): void;
  /** Stores the bytes as a session file at `path` (not under `uploads/`),
   * then emits its `fileAdded` (sender agent), so the bytes are readable
   * before a client learns of the file. `mimeType` defaults to a guess from
   * the extension. Requires the server's `files` option. Refer to the file
   * afterwards with `formatFileReference(path)` or `fileResource(path)`. */
  publishFile(
    path: string,
    bytes: ReadableStream<Uint8Array> | Uint8Array,
    mimeType?: string,
  ): Promise<AgentEvent>;
  /** Reads one session file version: the current one at `path`, or the one
   * with `sha256` (for example a transcript `file` block). Undefined when no
   * such version is current or its bytes are gone. */
  readFile(
    path: string,
    sha256?: string,
  ): Promise<SessionFileContent | undefined>;
  /** The facts of one session file version (path, sha256, size, type, and
   * the sequence of its announcement), without its bytes: the current one at
   * `path`, or the one with `sha256`, in the session's log now. Undefined
   * when no such version is current, as for a reference that names no file.
   * Check the size here before `readFile` reads the bytes. */
  fileInfo(path: string, sha256?: string): ResolvedFile | undefined;
  /** Removes one of the agent's own files (a path outside `uploads/` with a
   * current file): emits its `fileRemoved` (sender agent) and deletes the
   * bytes that nothing else names. See `AgentServer.removeFile`. */
  removeFile(path: string): Promise<AgentEvent>;
}

/** Options of `AgentServer.announceFile`. */
export interface AnnounceFileOptions {
  /** Announce only when the path's current version has this `sha256`, or,
   * for `null`, when the path has no current file. */
  ifCurrent?: string | null;
}

/** Options of `AgentServer.removeFile`. */
export interface RemoveFileOptions {
  /** Remove only when the path's current version has this `sha256`. */
  ifCurrent?: string;
}

/** The bytes of one session file version, with the facts of its `fileAdded`. */
export interface SessionFileContent {
  file: ResolvedFile;
  bytes: Uint8Array;
}

/** Existing prompt handlers keep their content-based input unchanged. */
export interface TurnContext extends TurnOutputContext {
  readonly prompt: readonly ContentBlock[];
}

/** A custom handler receives the actual accepted command, never an empty prompt. */
export interface CustomTurnContext extends TurnOutputContext {
  readonly input: CustomCommand;
}

/** Durable non-turn notification; side effects must be idempotent by commandId. */
export interface SceneRejectedContext extends SceneOutput {
  readonly sessionId: string;
  readonly commandId: string;
  readonly input: SceneRejectedCommand;
  readonly history: readonly AgentEvent[];
  readonly currentSceneId: string | undefined;
  readonly replayed: boolean;
}

/**
 * A scene input that code handles outside any turn (`sceneCalls`). Its
 * output is turnless scene output; side effects should be idempotent by
 * `commandId`.
 */
export interface SceneCallContext extends SceneOutput {
  readonly sessionId: string;
  readonly commandId: string;
  readonly input: CustomCommand;
  /** The log up to and including this input's echo. */
  readonly history: readonly AgentEvent[];
  readonly currentSceneId: string | undefined;
}

/**
 * Scene input that code handles at once (a proof of concept that departs
 * from Portal.md). During a turn it runs outside any turn; when the session
 * is idle it is a short turn of its own, so that a host that waits for each
 * input's `turnEnd` sees one.
 */
export interface SceneCalls {
  /** Whether code handles this input. It must depend on the input alone:
   * adoption uses it to tell these echoes from turns. */
  handles(input: CustomCommand): boolean;
  run(ctx: SceneCallContext): void | Promise<void>;
}

/** What a `recheck` command gives the agent: the open block to check again.
 * The command carries no authority: get the outcome from the party the
 * block waits for, then close the block with `AgentServer.unblock`. */
export interface RecheckContext {
  readonly sessionId: string;
  readonly commandId: string;
  readonly block: OpenBlock;
}

/** Called once per accepted `recheck`, after its echo. */
export type OnRecheck = (ctx: RecheckContext) => void | Promise<void>;

export type RunTurn = (ctx: TurnContext) => Promise<TurnResult | undefined>;
export type RunCustomTurn = (
  ctx: CustomTurnContext,
) => Promise<TurnResult | undefined>;
export type OnSceneRejected = (
  ctx: SceneRejectedContext,
) => void | Promise<void>;

// ---------------------------------------------------------------------------
// Server options
// ---------------------------------------------------------------------------

export interface AgentServerOptions {
  /** Decodes harness-owned state and explicitly accepts cross-session reuse on forks. */
  restoreCheckpoint?: (
    checkpoint: CheckpointEvent,
    context: RestoreCheckpointContext,
  ) => EngineCheckpointState | LegacyEngineCheckpointState;
  /** Explicit recovery policy when checkpoint restoration is unavailable or fails. */
  checkpointFallback?: "fullHistory";
  /**
   * Accept a `PUT` seed that leaves out the prefix the newest checkpoint
   * covers (`coveredPrefix: "omitted"`, Portal.md "Cut seeds"), and say so
   * on the card. Defaults to true when `restoreCheckpoint` is not set (the
   * SDK codec restores from the checkpoint alone). With a hook, set it only
   * when the hook needs nothing but the checkpoint and `context.sourceDigest`:
   * `context.sourceEvents` is empty for a cut seed.
   */
  cutSeeds?: boolean;
  /** The card's `agent.name`: the agent's short machine name. */
  name: string;
  /** The card's `agent.displayName`: the title people see. */
  displayName?: string;
  /** The card's `agent.description`. */
  description?: string;
  /** The card's `agent.version`: the agent's release version. */
  version?: string;
  /** The card's `agent.features` (Portal.md, "Card features"), such as
   * `scene.v1` and `blocks`. The retired hint values are left out of the
   * block. */
  features?: string[];
  /** @deprecated Use `features`. Merged into it. */
  capabilities?: string[];
  /** The card's `agent.requires`: what the agent asks for before it runs. */
  requires?: CardRequires;
  /** The card's `endpoint.identifier`: a stable identifier of the agent at
   * its publisher. */
  identifier?: string;
  /** The card's `endpoint.publisher`. */
  publisher?: CardPublisher;
  /** Defaults to "events" — the pure-function mode. */
  hydration?: HydrationMode;
  /** The card's `links.repo`, `links.documentation` and `links.icon`. With
   * `icon` bytes and no `links.icon`, the card points at the icon route. */
  links?: Pick<CardLinks, "repo" | "documentation" | "icon">;
  /**
   * The agent's icon, served at `GET <root>/icon` with no credentials
   * (Portal.md, "The icon route"). Only a PNG, JPEG or WebP image of at most
   * `ICON_MAX_BYTES` is served, by its bytes; any other icon (an SVG, say)
   * is not served, the route answers 404, and the card has no icon link.
   */
  icon?: Uint8Array;
  otherInterfaces?: OtherInterface[];
  /** The card's `links.bundle`. A `version` here is ignored: the card's
   * version is `version`. */
  bundle?: BundleLink & { version?: string };
  /** When set, every route except the card and the icon requires this
   * bearer token and failures produce the spec's 401 + WWW-Authenticate
   * challenge. The card lists a `bearer` sign-in method. */
  bearerToken?: string;
  /** Put on the card as an `oauth` sign-in method, and named as
   * `resource_metadata` in every 401 challenge (Portal.md, "Authentication").
   * The SDK does not check user tokens itself: verify them in front of the
   * server, or with `bearerToken`. */
  auth?: LegacyCardAuth;
  /** Path prefix the protocol is mounted under. Default "/portal.v1"; with
   * the default, the server also answers at the deprecated "/agentrpc.v1". */
  basePath?: string;
  /** SSE retry hint in milliseconds. Default 1000. */
  retryHintMs?: number;
  /** Interval for SSE comment heartbeats (`: hb`) that keep quiet streams
   * alive through idle timeouts — Bun.serve severs connections idle for 10s
   * by default, and LLM turns have longer quiet gaps. Comments are invisible
   * to SSE parsers and advance no cursors. 0 disables. Default 5000. */
  heartbeatMs?: number;
  /**
   * The most encoded live-event bytes one subscription may hold unread.
   * A subscription over this bound is closed, and its client resumes from
   * its last durable sequence (Portal.md, "Subscription and replay").
   * This stops a slow or stalled reader from growing server memory without
   * bound. Default 16 MiB.
   */
  maxQueuedEventBytes?: number;
  /**
   * The most event subscriptions one session holds open at once. A new
   * subscription past the limit ends the OLDEST one, and its client
   * resubscribes with its cursor (Portal.md, "Subscription and replay"),
   * so the limit needs no error code. 0 means no limit. Default 64: a real
   * client holds one subscription and a person with several tabs a few
   * more, so no honest client comes near it, while a client that opens
   * subscriptions in a loop can no longer hold server memory without bound.
   */
  maxSubscriptionsPerSession?: number;
  /**
   * Compresses the event stream for a client that sends
   * `Accept-Encoding: gzip`. It MUST flush after every chunk, so that each
   * event is delivered when it is written; the web `CompressionStream` does
   * not, which is why this is a hook and not built in. Bun and Node agents
   * pass `gzipEventStream` from `@portal-protocol/core/v1/node`. Absent means the
   * stream is sent uncompressed.
   */
  compressEvents?: (
    stream: ReadableStream<Uint8Array>,
  ) => ReadableStream<Uint8Array>;
  runTurn: RunTurn;
  runCustomTurn?: RunCustomTurn;
  onSceneRejected?: OnSceneRejected;
  /**
   * Scene input handled by code, accepted even while a turn runs: then it
   * runs outside any turn; when idle, as a short turn of its own. Other
   * scene input that arrives during a turn waits for it, in order. Both depart from Portal.md ("Scene commands" refuses
   * `custom` during a turn).
   */
  sceneCalls?: SceneCalls;
  /**
   * Called once for each accepted `recheck` of an open block (Portal.md,
   * "Blocks"), after the echo. The server accepts and echoes a `recheck`
   * for an open block with or without it. A failure is logged. An agent that
   * emits blocks lists `blocks` in `features` itself.
   */
  onRecheck?: OnRecheck;
  /**
   * Called once a `PUT` adopted a session's log (hydration), with the log
   * as adopted: for work an agent keeps outside its turns, such as calls
   * that wait for an approval. A failure is logged; the load stands.
   */
  onSessionLoaded?: (sessionId: string, history: readonly AgentEvent[]) => void;
  /**
   * Called once a client closed a session (`DELETE`): for work an agent
   * keeps outside its turns, which should stop. A failure is logged.
   */
  onSessionClosed?: (sessionId: string) => void;
  /**
   * Gives the agent session files (Portal.md, "Files"): the card's `files`,
   * the three file routes, `addFile` and `removeFile`, and `publishFile`.
   * Absent: the agent has no files, file routes answer 404, and file
   * commands are refused. The limits default to 1 GiB per upload and 10 GiB
   * of current files per session.
   */
  files?: {
    store: SessionFileStore;
    maxFileBytes?: number;
    maxTotalBytes?: number;
    /** Most pending uploads (stored, not yet added) one session may hold.
     * An upload over it is `413 file-quota-exceeded`. Defaults to 1000. */
    maxPendingUploads?: number;
  };
  /**
   * Makes the agent speak first. When set, a session that is created FRESH
   * (no history) starts one turn at once, from this prompt, under the fixed
   * turn and command ID `OPENING_TURN_ID` and the sender
   * `{ kind: "system", handle: "runtime" }`, so a client does not show it as
   * the user's words and `runTurn` can recognize it by `ctx.turnId`. A seeded
   * create, an adoption, and a reattach never open. A host turns it off for
   * one creation with `suppressOpening` on the hydration request.
   */
  openingPrompt?: string;
}

// ---------------------------------------------------------------------------
// Internal session state
// ---------------------------------------------------------------------------

interface Subscriber {
  write(text: string): void;
  close(): void;
}

interface ActiveTurn {
  turnId: string;
  abort: AbortController;
  steerQueue: ContentBlock[][];
  pendingRequests: Map<string, (answer: RequestAnswer) => void>;
  /** messageId -> contentIndex -> accumulated text (for catch-up snapshots). */
  buffers: Map<string, Map<number, string>>;
  /** messageId -> accumulated reasoning, emitted as `thinkingEnd` when the
   * message closes. Absent for messages that never reasoned. */
  thinking: Map<string, string>;
  openMessages: Set<string>;
  /** Tool calls that have not reached a terminal status yet — closed out
   * with `cancelled`/`failed` on cleanup so `turnEnd` never leaves one open. */
  openToolCalls: Map<string, { toolName: string; input: JsonObject }>;
}

/** What a closing message drains from its turn's buffers. */
interface MessageBuffers {
  /** Content-index parts joined in index order. */
  text: string;
  /** Accumulated reasoning; empty when the message had none. */
  thinking: string;
}

/** Drains a message's text and thinking buffers so exactly one close path
 * owns them. The caller emits `thinkingEnd` (if any) and then `messageEnd`. */
function takeMessageBuffers(
  active: ActiveTurn,
  messageId: string,
): MessageBuffers {
  const parts = active.buffers.get(messageId);
  const text = parts
    ? [...parts.entries()]
        .sort(([a], [b]) => a - b)
        .map(([, t]) => t)
        .join("")
    : "";
  active.buffers.delete(messageId);
  const thinking = active.thinking.get(messageId) ?? "";
  active.thinking.delete(messageId);
  return { text, thinking };
}

interface SessionRecord {
  id: string;
  createdAt: string;
  log: AgentEvent[];
  lastSequence: number;
  commands: Map<string, { digest: string; ack: CommandAck }>;
  usedTurnIds: Set<string>;
  usedSceneIds: Set<string>;
  currentSceneId?: string;
  /** The highest ID timestamp (Unix ms) that a checkpoint covers; 0 when
   * none. A first receipt of an ID at or below it is refused (ids.ts). */
  idFloor: number;
  rejectionQueue?: Promise<void>;
  /** Scene calls, run one at a time outside any turn. */
  sceneCallQueue?: Promise<void>;
  /** Scene input accepted during a turn, waiting for it to end. */
  waiting: CustomCommand[];
  /** Accepted `sceneRejected` command IDs whose callbacks have not finished. */
  pendingRejections: Set<string>;
  subscribers: Set<Subscriber>;
  active?: ActiveTurn;
  executionLog?: AgentEvent[];
  restorationFallback?: boolean;
  checkpointBase?: { state: EngineCheckpointState; throughSequence: number };
  /** File versions that come before `log`: the current files the newest
   * checkpoint recorded, when the log is a cut seed. Otherwise empty. */
  fileBase: ResolvedFile[];
  /** The session's blocks, kept current by every durable event (`#emit`). */
  blocks: BlockState;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const JSON_HEADERS = { "content-type": "application/json" } as const;

// Permissive CORS: portal servers take no ambient credentials a wildcard
// origin would expose (bearer tokens are attached explicitly by clients).
const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
  "access-control-allow-headers":
    "content-type, authorization, last-event-id, range, if-none-match",
  "access-control-expose-headers":
    "content-range, content-length, accept-ranges, etag",
} as const;

/** Default largest upload: 1 GiB. */
const DEFAULT_MAX_FILE_BYTES = 1_073_741_824;
/** Default largest sum of a session's current files: 10 GiB. */
const DEFAULT_MAX_TOTAL_BYTES = 10_737_418_240;
/** Default most pending uploads per session. Empty uploads add no bytes to
 * the quota, so only a count bounds the records every upload reads. */
const DEFAULT_MAX_PENDING_UPLOADS = 1000;
/** Default page of the file list (Portal.md, "File routes"). */
const FILE_LIST_DEFAULT_LIMIT = 100;
/** Largest page of the file list: a larger `limit` gives this many. */
const FILE_LIST_MAX_LIMIT = 1000;

/** Domain values that server routes serialize as JSON responses. */
type JsonResponseBody =
  | CommandAck
  | FileList
  | ProtocolErrorBody
  | SessionState
  | UploadedFile;

function json(
  status: number,
  body: JsonResponseBody,
  headers?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...JSON_HEADERS, ...CORS_HEADERS, ...headers },
  });
}

/** The entity tags in an `If-None-Match` list, each trimmed. The list is
 * split only at commas outside a quoted tag, because a comma is a valid
 * character inside one (RFC 9110 §8.8.3). */
function entityTags(list: string): string[] {
  const tags: string[] = [];
  let quoted = false;
  let start = 0;
  for (let index = 0; index < list.length; index += 1) {
    const char = list[index];
    if (char === '"') quoted = !quoted;
    else if (char === "," && !quoted) {
      tags.push(list.slice(start, index).trim());
      start = index + 1;
    }
  }
  tags.push(list.slice(start).trim());
  return tags.filter((tag) => tag !== "");
}

/** True when an `If-None-Match` value is `*` as the whole field value, or
 * lists a tag that matches `etag` by weak comparison: the whole opaque
 * tags are equal, with any `W/` prefix ignored (RFC 9110 §13.1.2 and
 * §8.8.3.2). A `*` inside a list is not a wildcard. */
export function ifNoneMatchHits(header: string | null, etag: string): boolean {
  if (header === null) return false;
  if (header.trim() === "*") return true;
  const opaque = (tag: string): string => tag.replace(/^W\//, "");
  return entityTags(header).some((tag) => opaque(tag) === opaque(etag));
}

function protocolError(
  status: number,
  code: ProtocolErrorCode,
  message: string,
  clock?: { serverTime: string; idFloor?: string },
): Response {
  return json(status, { error: { code, message, ...clock } });
}

/** The non-leaking refusal for a session path segment outside the session ID
 * rule (Portal.md, "Sessions"). */
function sessionNotFound(): Response {
  return protocolError(404, "session-not-found", "session not found");
}

/** Percent-decodes a path segment, or null when it is not valid UTF-8. */
function decodeSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/** The clock facts an ID refusal carries: the engine's time, and the floor
 * when the ID was at or below it (Portal.md, "The ID floor"). */
function idClock(
  now: number,
  floor?: number,
): { serverTime: string; idFloor?: string } {
  const serverTime = new Date(now).toISOString();
  return floor === undefined
    ? { serverTime }
    : { serverTime, idFloor: new Date(floor).toISOString() };
}

/**
 * Applies the first-receipt ID rules (ids.ts) to a command that the
 * idempotency table does not know. A `commandId` at or below the floor may be
 * a retry of a command that a checkpoint covers, so it is refused as
 * `command-expired`: it never runs a second time. A `turnId` at or below the
 * floor may be a used turn ID. An ID stamped too far in the future is refused
 * with the engine's time, so the writer can correct its clock offset.
 */
function idFloorRefusal(
  session: SessionRecord,
  commandId: string,
  payload: CommandPayload,
): Response | undefined {
  const now = Date.now();
  const command = checkIdAgainstFloor(commandId, session.idFloor, now);
  if (command === "below-floor")
    return protocolError(
      409,
      "command-expired",
      `command ${commandId} is at or below the session's ID floor; a checkpoint covers it`,
      idClock(now, session.idFloor),
    );
  if (command === "in-future")
    return protocolError(
      400,
      "invalid-command",
      `commandId ${commandId} is stamped later than the server's clock allows`,
      idClock(now),
    );
  if (payload.type !== "prompt" && payload.type !== "custom") return undefined;
  const turn = checkIdAgainstFloor(payload.turnId, session.idFloor, now);
  if (turn === "below-floor")
    return protocolError(
      400,
      "invalid-command",
      `turnId ${payload.turnId} is at or below the session's ID floor`,
      idClock(now, session.idFloor),
    );
  if (turn === "in-future")
    return protocolError(
      400,
      "invalid-command",
      `turnId ${payload.turnId} is stamped later than the server's clock allows`,
      idClock(now),
    );
  return undefined;
}

function nowIso(): string {
  return new Date().toISOString();
}

/** What an `addFile` finds: the pending upload it names, when its bytes are
 * stored. */
interface AddFileLookup {
  upload?: UploadedFile;
}

/** The terminal shape of a turn, as reduced from the brain's run. */
interface TurnOutcome {
  stopReason: StopReason;
  artifacts?: Artifact[];
  usage?: Usage;
  error?: ErrorInfo;
}

/** True when a call of the turn is still blocked: a block of the turn that
 * names a call and has no `unblocked` yet. A call whose block the turn
 * already closed does not make the turn end `blocked`. */
function endsWithBlockedCall(blocks: BlockState, turnId: string): boolean {
  for (const block of blocks.open.values())
    if (block.turnId === turnId && block.toolCallId !== undefined) return true;
  return false;
}

/** Shapes a brain's successful return into the terminal turn outcome. */
function brainSuccess(
  result: TurnResult,
  cancelled: boolean,
  blockedCall: boolean,
): TurnOutcome {
  const ordinary = result.stopReason ?? "endTurn";
  const stopReason: StopReason = cancelled
    ? "cancelled"
    : blockedCall && ordinary === "endTurn"
      ? "blocked"
      : ordinary;
  const outcome: TurnOutcome = { stopReason };
  if (result.artifacts !== undefined) outcome.artifacts = result.artifacts;
  if (result.usage !== undefined) outcome.usage = result.usage;
  return outcome;
}

/** Rebuilds the idempotency ack table from replayed input echoes: a
 * post-crash retry with the same commandId replays its original ack instead
 * of being refused as a duplicate turnId. The echo payload mirrors the
 * command payload exactly (the exactly-one echo rule), so the digest
 * reconstructs faithfully — the log IS the idempotency table. */
function rebuildAckTable(
  events: (AgentEvent & { sequence: number })[],
): Map<string, { digest: string; ack: CommandAck }> {
  const commands = new Map<string, { digest: string; ack: CommandAck }>();
  for (const event of events) {
    if (event.commandId === undefined) continue;
    // Every accepted command, scene commands included, is an echoCommand.
    const command = commandFromEventPayload(event.payload);
    if (command === undefined) continue;
    commands.set(event.commandId, {
      digest: commandDigest(command),
      ack: { commandId: event.commandId, sequence: event.sequence },
    });
  }
  return commands;
}

/** What adoption found open in a log. The open turn is keyed on PROMPT
 * ECHOES — a prompt without a terminal turnEnd is open work even when the
 * crash predates its turnStart (the ack was already replayable, so the
 * turn must run). `started`/`ended` let the caller find orphaned
 * turnStarts. */
interface OpenWork {
  turnId: string | undefined;
  hasTurnStart: boolean;
  input: PromptCommand | CustomCommand | undefined;
  /** Scene input accepted while the open turn ran, still to run. */
  waiting: CustomCommand[];
  started: Set<string>;
  ended: Set<string>;
}

/** One tool lifecycle state collected from an adopted turn. */
interface AdoptedTool {
  toolName: string;
  input?: JsonObject;
  status: string;
}

/** The lifecycle state collected from one adopted turn. */
interface AdoptedTurnScan {
  tools: Map<string, AdoptedTool>;
  /** Calls a `blocked` event named: settled, whatever their last status. */
  blockedCalls: Set<string>;
  startedMessages: Set<string>;
  endedMessages: Set<string>;
}

/** Scans a durable log for the open turn and turn lifecycle sets. */
function findOpenWork(
  log: AgentEvent[],
  isSceneCall: (input: CustomCommand) => boolean = () => false,
): OpenWork {
  let turnId: string | undefined;
  let hasTurnStart = false;
  let input: PromptCommand | CustomCommand | undefined;
  const waiting: CustomCommand[] = [];
  const started = new Set<string>();
  const ended = new Set<string>();
  for (const event of log) {
    const opened = turnInputOf(event.payload);
    const p = event.payload;
    if (opened !== undefined) {
      // A scene call opens no turn.
      if (opened.type === "custom" && isSceneCall(opened)) continue;
      // Scene input accepted while a turn ran waits for it.
      if (opened.type === "custom" && turnId !== undefined && hasTurnStart) {
        waiting.push(opened);
        continue;
      }
      turnId = opened.turnId;
      input = opened;
      hasTurnStart = false;
    } else if (p.type === "turnStart") {
      started.add(p.turnId);
      if (p.turnId === turnId) hasTurnStart = true;
    } else if (p.type === "turnEnd") {
      ended.add(p.turnId);
      if (p.turnId === turnId) {
        const next = waiting.shift();
        turnId = next?.turnId;
        input = next;
        hasTurnStart = false;
      }
    }
  }
  return { turnId, hasTurnStart, input, waiting, started, ended };
}

/** The accepted command that opens a turn: a prompt or a custom command. */
function turnInputOf(
  payload: EventPayload,
): PromptCommand | CustomCommand | undefined {
  const command = commandFromEventPayload(payload);
  return command?.type === "prompt" || command?.type === "custom"
    ? command
    : undefined;
}

/** Scans one turn's events for tool-call last-statuses and message
 * lifecycle sets — the raw material of adoption close-out. */
function scanAdoptedTurn(log: AgentEvent[], turnId: string): AdoptedTurnScan {
  const tools = new Map<string, AdoptedTool>();
  const blockedCalls = new Set<string>();
  const startedMessages = new Set<string>();
  const endedMessages = new Set<string>();
  for (const event of log) {
    const p = commandFromEventPayload(event.payload) ?? event.payload;
    if ("turnId" in p && p.turnId !== turnId) continue;
    if (p.type === "toolCall") {
      const tool: AdoptedTool = {
        toolName: p.toolName,
        status: p.status,
      };
      if (p.input !== undefined) tool.input = p.input;
      tools.set(p.toolCallId, tool);
    } else if (p.type === "blocked" && p.toolCallId !== undefined) {
      blockedCalls.add(p.toolCallId);
    } else if (p.type === "messageStart") {
      startedMessages.add(p.messageId);
    } else if (p.type === "messageEnd") {
      endedMessages.add(p.messageId);
    }
  }
  return { tools, blockedCalls, startedMessages, endedMessages };
}

/** Collects every turnId referenced by a log's payloads. */
function turnIdsIn(events: AgentEvent[]): Set<string> {
  const ids = new Set<string>();
  for (const e of events) {
    const payload = commandFromEventPayload(e.payload) ?? e.payload;
    const turnId = "turnId" in payload ? payload.turnId : undefined;
    if (turnId !== undefined) ids.add(turnId);
  }
  return ids;
}

/**
 * Rebuilds installation identity from the full log, including
 * checkpoint-covered source. The ID floor guards new writes only: a seed
 * `setScene` stamped at or below it is history, and only a reuse inside the
 * seed is refused.
 */
function sceneStateIn(
  events: readonly AgentEvent[],
  start: { currentSceneId?: string; idFloor: number } = { idFloor: 0 },
): Pick<SessionRecord, "usedSceneIds" | "currentSceneId"> | Response {
  const state: Pick<SessionRecord, "usedSceneIds" | "currentSceneId"> = {
    usedSceneIds: new Set(),
  };
  if (start.currentSceneId !== undefined)
    state.currentSceneId = start.currentSceneId;
  for (const event of events) {
    const error = applySceneHistory(state, event.payload, start.idFloor);
    if (error !== undefined)
      return protocolError(409, "hydration-insufficient", error);
  }
  return state;
}

/** Copies only the source arm a scene author chose, document or bundle. */
function sceneSource(scene: SceneSource): SceneSource {
  return scene.html !== undefined
    ? { html: scene.html }
    : { entry: scene.entry, files: scene.files };
}

/** Applies the same scene identity constraints to durable history as to live writes. */
function applySceneHistory(
  state: Pick<SessionRecord, "usedSceneIds" | "currentSceneId">,
  payload: EventPayload,
  idFloor = 0,
): string | undefined {
  switch (payload.type) {
    case "setScene":
      if (state.usedSceneIds.has(payload.sceneId))
        return "scene installation IDs must not be reused";
      state.usedSceneIds.add(payload.sceneId);
      state.currentSceneId = payload.sceneId;
      return undefined;
    case "custom":
    case "setSceneView":
    case "removeScene":
      if (payload.sceneId !== state.currentSceneId)
        return "scene output has no matching current installation";
      if (payload.type === "removeScene") state.currentSceneId = undefined;
      return undefined;
    case "echoCommand":
      return sceneInputHistoryError(state, payload.command, idFloor);
    default:
      return undefined;
  }
}

/**
 * Checks scene command history without treating unrelated input as scene
 * activity. A decline may name an installation the checkpoint covers (at or
 * below `idFloor`): a cut seed leaves its `setScene` out, and the live path
 * accepts such a decline too.
 */
function sceneInputHistoryError(
  state: Pick<SessionRecord, "usedSceneIds" | "currentSceneId">,
  command: CommandPayload,
  idFloor: number,
): string | undefined {
  if (command.type === "custom" && command.sceneId !== state.currentSceneId)
    return "custom input has no matching scene installation";
  if (
    command.type === "sceneRejected" &&
    !state.usedSceneIds.has(command.sceneId) &&
    checkIdAgainstFloor(command.sceneId, idFloor) !== "below-floor"
  )
    return "scene rejection has no offered installation";
  return undefined;
}

/**
 * The most a session body (a seed log on create, a hydration log on PUT) may
 * carry. Every scene event inside is bounded on its own; this bounds what
 * the server holds in memory before it parses, so a reachable server cannot
 * be made to buffer an arbitrary body. Twelve full-size scenes fit.
 */
const SESSION_BODY_MAX_BYTES = 128 * 1024 * 1024;

/**
 * Bytes an event subscription asks its reader to hold before it stops
 * pulling replay. Replay pauses at this mark and resumes as the reader
 * drains, so a stalled reader pins about this much encoded history.
 */
const SUBSCRIBER_HIGH_WATER_BYTES = 64 * 1024;

/**
 * Default for `maxQueuedEventBytes`: the most encoded live events one
 * subscription may hold unread before the server closes it. It is above the
 * largest stored scene event (`SCENE_STORED_EVENT_MAX_WIRE_BYTES`, about
 * 14.5 MiB), so one valid event never closes an otherwise idle reader.
 */
const SUBSCRIBER_QUEUE_MAX_BYTES = 16 * 1024 * 1024;

/** Default for `maxSubscriptionsPerSession`. */
const MAX_SUBSCRIPTIONS_PER_SESSION = 64;

/** Parses an optional JSON request body; an empty body is `{}`. */
async function readJsonBody(request: Request): Promise<JsonValue | Response> {
  const raw = await readBoundedText(
    request,
    SESSION_BODY_MAX_BYTES,
    "invalid-request",
  );
  if (raw instanceof Response) return raw;
  if (raw.length === 0) return {};
  const value = parseJsonText(raw);
  if (value === undefined) {
    return protocolError(400, "invalid-request", "body is not JSON");
  }
  return value;
}

/** The adopted high-water mark: the client's mark, or the log's last event. */
function adoptedMark(
  events: readonly AgentEvent[],
  lastSequence: number | undefined,
): number {
  return Math.max(lastSequence ?? 0, events.at(-1)?.sequence ?? 0);
}

/**
 * The command records an adopted session keeps: those a legacy checkpoint
 * still lists, then those the tail after it holds.
 */
function adoptedCommands(
  state: EngineCheckpointState,
  tail: readonly (AgentEvent & { sequence: number })[],
): SessionRecord["commands"] {
  const legacy = (state.commands ?? []).map(
    (entry) =>
      [entry.commandId, { digest: entry.digest, ack: entry.ack }] as const,
  );
  return new Map([...legacy, ...rebuildAckTable([...tail])]);
}

/** The turn IDs an adopted session keeps: legacy checkpoint ones, then the tail's. */
function adoptedTurnIds(
  state: EngineCheckpointState,
  tail: readonly AgentEvent[],
): Set<string> {
  return new Set([...(state.usedTurnIds ?? []), ...turnIdsIn([...tail])]);
}

/**
 * Validates a log offered for adoption — durable events only, strictly
 * increasing sequences, at least one event — rewriting envelope sessionIds
 * to the adopting id. The narrowed return type is deliberate: everything
 * downstream may rely on `sequence` being a number.
 */
function validateAdoptableLog(
  id: string,
  rawEvents: AgentEvent[],
  prefixOmitted = false,
): (AgentEvent & { sequence: number })[] | Response {
  // Transients are never part of the log.
  const events = rawEvents.filter(isDurable);
  const refusal = adoptableLogRefusal(events, prefixOmitted);
  if (refusal !== undefined)
    return protocolError(409, "hydration-insufficient", refusal);
  return events.map((event) => ({ ...event, sessionId: id }));
}

/** Why a log of durable events cannot be adopted, or undefined if it can. */
function adoptableLogRefusal(
  events: readonly (AgentEvent & { sequence: number })[],
  prefixOmitted: boolean,
): string | undefined {
  const first = events[0]?.sequence;
  if (first === undefined) return "event log contains no durable events";
  const chain: CheckpointChain = {
    covered: 0,
    checkpoints: new Set(),
    sequences: new Set(),
    first,
    prefixOmitted,
  };
  let last = 0;
  for (const event of events) {
    const refusal = admitEvent(event, last, chain);
    if (refusal !== undefined) return refusal;
    last = event.sequence;
  }
  if (prefixOmitted && !cutSeedIsBound(events, first))
    return "a seed that omits the covered prefix needs a newest checkpoint with sourceDigest, and only events after its boundary";
  return undefined;
}

/**
 * Admits one event to an adoptable log and adds it to `chain`, or says why
 * it cannot follow the event with sequence `last`.
 */
function admitEvent(
  event: AgentEvent & { sequence: number },
  last: number,
  chain: CheckpointChain,
): string | undefined {
  if (event.sequence <= last)
    return `event log sequences must be strictly increasing (saw ${event.sequence} after ${last})`;
  if (event.payload.type === "checkpoint") {
    if (!checkpointAdvances(event.payload, chain))
      return "checkpoint chain must advance over existing source boundaries";
    chain.covered = event.payload.throughSequence;
    chain.checkpoints.add(event.payload.checkpointId);
  }
  chain.sequences.add(event.sequence);
  return undefined;
}

/** The engine state an adoption restores, and the tail it then replays. */
interface RestoredCheckpoint {
  state: EngineCheckpointState;
  tail: (AgentEvent & { sequence: number })[];
  throughSequence: number;
  fallback?: boolean;
}

/** What a checkpoint in an adoptable log is checked against. */
interface CheckpointChain {
  /** The boundary the previous checkpoint in the log covered. */
  covered: number;
  checkpoints: Set<string>;
  sequences: Set<number>;
  /** The sequence of the log's first durable event. */
  first: number;
  prefixOmitted: boolean;
}

/**
 * Whether a checkpoint advances the chain: past the previous boundary, over
 * a boundary the log holds, and with a new checkpoint ID. A cut seed starts
 * after the covered boundary, so a boundary before its first event is one
 * the caller left out on purpose.
 */
function checkpointAdvances(
  checkpoint: CheckpointEvent,
  chain: CheckpointChain,
): boolean {
  const boundaryHeld =
    chain.sequences.has(checkpoint.throughSequence) ||
    (chain.prefixOmitted && checkpoint.throughSequence < chain.first);
  return (
    checkpoint.throughSequence > chain.covered &&
    boundaryHeld &&
    !chain.checkpoints.has(checkpoint.checkpointId)
  );
}

/**
 * Whether a cut seed is bound to what it leaves out: it holds only what its
 * newest checkpoint does not cover, and that checkpoint carries the
 * sourceDigest of what it does.
 */
function cutSeedIsBound(events: readonly AgentEvent[], first: number): boolean {
  const newest = newestCheckpoint(events);
  return (
    newest !== undefined &&
    newest.payload.sourceDigest !== undefined &&
    first > newest.payload.throughSequence
  );
}

/** The newest checkpoint event in `events`, if any. */
function newestCheckpoint<E extends AgentEvent>(
  events: readonly E[],
): (E & { payload: CheckpointEvent }) | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.payload.type === "checkpoint")
      return { ...event, payload: event.payload };
  }
  return undefined;
}

/**
 * Reads a request body of at most `maxBytes`, or returns a 413. The count is
 * kept on the stream, so a body that lies about its length is still cut off
 * at the bound instead of being held in memory first.
 */
/**
 * Reads a request body as text, refusing it with a 413 once it passes
 * `maxBytes`. The declared Content-Length is checked first; a chunked body
 * is counted as it arrives and cancelled at the bound, so a hostile client
 * cannot make the server buffer more than the cap. A hosted proxy applies
 * the same reader to a command before it forwards it, so one bound holds on
 * every path a command takes to an agent.
 */
export async function readBoundedText(
  request: Request,
  maxBytes: number,
  code: ProtocolErrorCode = "invalid-command",
): Promise<string | Response> {
  const tooLarge = () =>
    protocolError(413, code, `body is larger than ${maxBytes} bytes`);
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > maxBytes) return tooLarge();
  const reader = request.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return tooLarge();
    }
    chunks.push(value);
  }
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(joined);
}

/** Parses and shape-validates a command envelope, or returns the refusal. */
async function parseCommandRequest(
  request: Request,
): Promise<CommandRequest | Response> {
  // One command is at most one scene event's worth of bytes, envelope and
  // extension fields included; that is also the bound its echo must fit.
  const raw = await readBoundedText(request, SCENE_EVENT_MAX_WIRE_BYTES);
  if (raw instanceof Response) return raw;
  const value = parseJsonText(raw);
  if (value === undefined) {
    return protocolError(400, "invalid-command", "body is not JSON");
  }
  const command = decodeCommandRequest(value);
  if (command === undefined || command.commandId.length === 0) {
    return protocolError(
      400,
      "invalid-command",
      "the command envelope or payload is invalid",
    );
  }
  if (
    command.expiresAt !== undefined &&
    !Number.isFinite(Date.parse(command.expiresAt))
  ) {
    return protocolError(
      400,
      "invalid-command",
      "expiresAt must be an RFC 3339 timestamp",
    );
  }
  try {
    commandDigest(command.payload);
  } catch {
    return protocolError(
      400,
      "invalid-command",
      "command contains invalid JSON or Unicode",
    );
  }
  return command;
}

/** A resolved subscribe cursor. `explicit` distinguishes a caller-supplied
 * `after=0` / `Last-Event-ID: 0` (a RESUME from before the first event —
 * replay everything) from an absent cursor (a FRESH subscribe — snapshot
 * only, live from now). The distinction is what lets a relay that persists
 * the log elsewhere say "give me the entire history" — mirroring the
 * explicit-empty `events: []` ensure-exists refinement on PUT. */
type SubscribeCursor = { cursor: number; explicit: boolean };

/** Resolves the subscribe cursor (Last-Event-ID header wins over ?after)
 * and range-checks it against the session's high-water mark. */
function parseCursor(
  session: SessionRecord,
  request: Request,
  url: URL,
): SubscribeCursor | Response {
  const rawCursor =
    request.headers.get("last-event-id") ?? url.searchParams.get("after");
  let cursor = 0;
  const explicit = rawCursor !== null && rawCursor !== "";
  if (explicit) {
    cursor = Number.parseInt(rawCursor, 10);
    if (!Number.isFinite(cursor) || cursor < 0) {
      return protocolError(400, "invalid-request", `bad cursor ${rawCursor}`);
    }
  }
  if (cursor > session.lastSequence) {
    return protocolError(
      409,
      "cursor-out-of-range",
      `cursor ${cursor} is beyond the session high-water mark ${session.lastSequence}`,
    );
  }
  return { cursor, explicit };
}

/** Idempotency gate: replays the recorded ack for an identical duplicate,
 * 409s a reuse with different payload, and passes through first receipts. */
function replayOrConflict(
  session: SessionRecord,
  commandId: string,
  digest: string,
): Response | undefined {
  const seen = session.commands.get(commandId);
  if (!seen) return undefined;
  if (seen.digest !== digest) {
    return protocolError(
      409,
      "idempotency-conflict",
      `commandId ${commandId} was already used with a different payload`,
    );
  }
  return json(200, seen.ack);
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

/** The media type of an upload: its `Content-Type` without parameters and
 * without spaces at its ends, in lowercase, when that is a media type
 * (`isMediaType`); else `application/octet-stream` (Portal.md, "File
 * routes"). */
function uploadMediaType(header: string | null): string {
  const type = (header ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  return isMediaType(type) ? type : "application/octet-stream";
}

/** The extension that the server gives an upload without a name: the first
 * one that `fileTypeFromPath` maps to its type, or none. */
function extensionForType(mimeType: string): string {
  for (const extension of ["txt", "md", "csv", "json", "pdf", "png", "jpg"])
    if (fileTypeFromPath(`upload.${extension}`) === mimeType)
      return `.${extension}`;
  const guess = /^(?:image|audio|video)\/([a-z0-9]+)$/.exec(mimeType)?.[1];
  return guess !== undefined && fileTypeFromPath(`upload.${guess}`) === mimeType
    ? `.${guess}`
    : "";
}

/** How many numbered names (`-1` to `-63`) an upload tries before it takes
 * a unique one. */
const UPLOAD_NAME_ATTEMPTS = 64;

/** How many unique names an upload tries after the numbered ones. A
 * time-ordered ID has 74 random bits, so the first one is free unless the
 * store refuses every path. */
const UPLOAD_UNIQUE_ATTEMPTS = 4;

/** The uploads that the accepted `addFile` commands of a log named: each
 * path with the last `sha256` added there. A restarted agent keeps them
 * claimed, so a store that still holds the upload record cannot make the
 * same upload pending again (Portal.md, "File commands"). */
function claimsInLog(log: readonly AgentEvent[]): Map<string, string> {
  const claims = new Map<string, string>();
  for (const event of log) {
    const command = commandFromEventPayload(event.payload);
    if (command?.type === "addFile") claims.set(command.path, command.sha256);
  }
  return claims;
}

/** The candidate upload paths for a segment: `uploads/<segment>`, then
 * `uploads/<stem>-<n><extension>` for a few `n`, then
 * `uploads/<stem>-<time-ordered ID><extension>`, each cut to the 255-byte
 * name limit. A null segment (no name) starts from `upload` with an
 * extension for the type. The list is short, because the server tries it
 * under the session's file lock. */
function* uploadPaths(
  segment: string | null,
  mimeType: string,
): Generator<string> {
  const name = segment ?? `upload${extensionForType(mimeType)}`;
  yield `${UPLOADS_FOLDER}/${name}`;
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : "";
  const withSuffix = (tag: string): string => {
    const suffix = `-${tag}${extension}`;
    const room =
      UPLOAD_NAME_MAX_BYTES - new TextEncoder().encode(suffix).length;
    return `${UPLOADS_FOLDER}/${cutToBytes(stem, room)}${suffix}`;
  };
  for (let index = 1; index < UPLOAD_NAME_ATTEMPTS; index += 1)
    yield withSuffix(String(index));
  for (let index = 0; index < UPLOAD_UNIQUE_ATTEMPTS; index += 1)
    yield withSuffix(newTimeOrderedId());
}

/** The query of a request as raw `key` and `value` pairs, in order, without
 * any decoding. An empty query has no pairs. */
function queryPairs(url: URL): Array<[string, string]> {
  const query = url.search.slice(1);
  if (query === "") return [];
  return query.split("&").map((part) => {
    const equals = part.indexOf("=");
    return equals < 0
      ? [part, ""]
      : [part.slice(0, equals), part.slice(equals + 1)];
  });
}

/** The raw values of the allowed query parameters, each at most once, or
 * undefined when the query has another parameter or one twice. */
function strictQuery(
  url: URL,
  allowed: readonly string[],
): Map<string, string> | undefined {
  const values = new Map<string, string>();
  for (const [key, value] of queryPairs(url)) {
    if (!allowed.includes(key) || values.has(key)) return undefined;
    values.set(key, value);
  }
  return values;
}

/** The path a list cursor names: the query value, percent-decoded, is the
 * encoded path of the last entry of the previous page. Undefined when it is
 * malformed. */
function decodeListCursor(raw: string): string | undefined {
  try {
    return decodeFilePath(decodeURIComponent(raw));
  } catch {
    return undefined;
  }
}

/** The page size of a list request: ASCII digits with a value of at least 1,
 * at most `FILE_LIST_MAX_LIMIT`; `FILE_LIST_DEFAULT_LIMIT` when absent.
 * Undefined for any other value (`400 invalid-request`). */
function listLimit(raw: string | undefined): number | undefined {
  if (raw === undefined) return FILE_LIST_DEFAULT_LIMIT;
  if (!/^[0-9]+$/.test(raw) || /^0+$/.test(raw)) return undefined;
  return Math.min(Number(raw), FILE_LIST_MAX_LIMIT);
}

/** What a `Range` header asks of a file of `size` bytes: nothing (serve the
 * whole file), one satisfiable range, or a range it cannot satisfy. An
 * invalid header and a request for more than one range are both served
 * whole (RFC 9110, section 14.2). The shared file session vectors pin these
 * rules. */
type RangeRequest =
  | { kind: "whole" }
  | { kind: "range"; range: ByteRange }
  | { kind: "unsatisfiable" };

/** Parses one range against a file size. The value, without spaces or tabs
 * at its ends, is exactly `bytes=` (the unit in any case) and one of
 * `first-last`, `first-`, or `-suffix` in ASCII digits, with no other space;
 * anything else is served whole. A `last` below `first` is invalid, so it is
 * served whole too. A `first` at or past the end, however many digits it has,
 * cannot be satisfied; a `last` past the end is cut to it. */
function parseRange(header: string | null, size: number): RangeRequest {
  const value = (header ?? "").replace(/^[ \t]+|[ \t]+$/g, "");
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value);
  if (match === null) return { kind: "whole" };
  const first = match[1] ?? "";
  const last = match[2] ?? "";
  if (first === "" && last === "") return { kind: "whole" };
  if (first === "") {
    const suffix = Number(last);
    if (suffix === 0 || size === 0) return { kind: "unsatisfiable" };
    return {
      kind: "range",
      range: { start: Math.max(0, size - suffix), end: size },
    };
  }
  if (last !== "" && compareDigits(last, first) < 0) return { kind: "whole" };
  const start = Number(first);
  if (start >= size) return { kind: "unsatisfiable" };
  const end = last === "" ? size : Math.min(Number(last) + 1, size);
  return { kind: "range", range: { start, end } };
}

/** Compares two strings of ASCII digits as whole numbers, exactly, however
 * many digits they have. */
function compareDigits(left: string, right: string): number {
  const a = left.replace(/^0+(?=\d)/, "");
  const b = right.replace(/^0+(?=\d)/, "");
  if (a.length !== b.length) return a.length - b.length;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** An upload body that errors once it passes its bound. */
interface LimitedBody {
  stream: ReadableStream<Uint8Array>;
  /** True when the stream errored because the body passed the bound. */
  tooLarge: () => boolean;
}

/** Wraps an upload body so that it errors once it passes `maxBytes`. The
 * returned flag tells a size refusal from any other failure. */
function limitedBody(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): LimitedBody {
  let total = 0;
  let over = false;
  const source =
    body ?? new ReadableStream<Uint8Array>({ start: (c) => c.close() });
  const stream = source.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        total += chunk.byteLength;
        if (total > maxBytes) {
          over = true;
          controller.error(
            new Error("upload is larger than the agent accepts"),
          );
          return;
        }
        controller.enqueue(chunk);
      },
    }),
  );
  return { stream, tooLarge: () => over };
}

/** The sum of the sizes of a session's current files. */
function currentTotalBytes(session: SessionRecord): number {
  return currentFiles(session.log, session.fileBase).reduce(
    (sum, file) => sum + file.size,
    0,
  );
}

/** The sum of the sizes of uploads. */
function uploadBytes(uploads: readonly UploadedFile[]): number {
  return uploads.reduce((sum, upload) => sum + upload.size, 0);
}

// ---------------------------------------------------------------------------
// The server
// ---------------------------------------------------------------------------

export class AgentServer {
  #checkpointCaptures = new WeakMap<
    CheckpointCapture,
    {
      session: SessionRecord;
      active: ActiveTurn;
      prefix: string;
      throughSequence: number;
      state: EngineCheckpointState;
      previousCheckpointDigest?: string;
    }
  >();

  readonly #opts: AgentServerOptions;
  readonly #basePath: string;
  /** The deprecated root `/agentrpc.v1`, also answered when the server is
   * mounted at the default root. Undefined for a custom `basePath`. */
  readonly #legacyBasePath: string | undefined;
  readonly #sessions = new Map<string, SessionRecord>();
  /** The tail of each session's file lock: the work that changes which
   * bytes a session's store holds runs one at a time (`#withFileLock`). */
  readonly #fileLocks = new Map<string, Promise<void>>();
  /** Per session, the upload paths that an accepted `addFile` claimed, each
   * with the `sha256` it added (`#claimedUploads`). A path stays claimed
   * until a new upload reserves it: an `addFile` whose lookup read the
   * record before the store deleted it must still be refused. Adoption
   * rebuilds the claims from the log (`claimsInLog`), because a store can
   * keep an upload record across a restart. */
  readonly #claimed = new Map<string, Map<string, string>>();
  /** Turns that wait in place for a `recheck`, by session and then block
   * ID (`waitForRecheck`). An accepted `recheck` wakes each of them. */
  readonly #recheckWaits = new Map<string, Map<string, Set<() => void>>>();

  constructor(opts: AgentServerOptions) {
    // Every client would refuse a card whose `auth` breaks the rule.
    if (
      opts.auth !== undefined &&
      !isResourceMetadataUrl(opts.auth.resourceMetadata)
    ) {
      throw new Error(
        `auth.resourceMetadata is not an allowed metadata URL: ${opts.auth.resourceMetadata}`,
      );
    }
    this.#opts = opts;
    this.#basePath = (opts.basePath ?? PROTOCOL_PATH).replace(/\/$/, "");
    this.#legacyBasePath =
      opts.basePath === undefined ? LEGACY_PROTOCOL_PATH : undefined;
  }

  /**
   * The card this server advertises at the protocol root (Portal.md,
   * "Agent card"): the `agent` and `endpoint` blocks and `links`, then the
   * deprecated flat members. At the deprecated root (`legacy`), the card
   * names `agentrpc.v1`, which is what a client from before the rename
   * checks for. `rootUrl` is the protocol root the request reached; with
   * it, a served icon gets its `links.icon`.
   */
  card(legacy = false, rootUrl?: string): WireAgentCard {
    const card: AgentCard = {
      protocol: legacy ? LEGACY_PROTOCOL_NAME : PROTOCOL_NAME,
      agent: this.#cardAgent(),
      endpoint: this.#cardEndpoint(),
    };
    const links = this.#cardLinks(rootUrl);
    if (Object.keys(links).length > 0) card.links = links;
    return withLegacyCardFields(card, {
      maxTotalBytes: this.#fileLimits()?.maxTotalBytes,
    });
  }

  /** The card's `agent` block, from the options. */
  #cardAgent(): CardAgent {
    const opts = this.#opts;
    const agent: CardAgent = { name: opts.name };
    if (opts.displayName !== undefined) agent.displayName = opts.displayName;
    if (opts.description !== undefined) agent.description = opts.description;
    if (opts.version !== undefined) agent.version = opts.version;
    if (opts.features !== undefined || opts.capabilities !== undefined) {
      agent.features = [
        ...new Set([...(opts.features ?? []), ...(opts.capabilities ?? [])]),
      ].filter((value) => !RETIRED_CARD_HINTS.includes(value));
    }
    if (opts.requires !== undefined)
      agent.requires = structuredClone(opts.requires);
    return agent;
  }

  /** The card's `endpoint` block: what this server itself does. */
  #cardEndpoint(): CardEndpoint {
    const opts = this.#opts;
    const endpoint: CardEndpoint = {
      sessions: {
        hydration: opts.hydration ?? "events",
        // The engine applies the ID floor (ids.ts) to every session.
        timeOrderedIds: true,
      },
    };
    if (this.#acceptsCutSeeds()) endpoint.sessions.cutSeeds = true;
    if (opts.identifier !== undefined) endpoint.identifier = opts.identifier;
    if (opts.publisher !== undefined)
      endpoint.publisher = { ...opts.publisher };
    const limits = this.#fileLimits();
    if (limits !== undefined)
      endpoint.files = { maxFileBytes: limits.maxFileBytes };
    const methods: CardAuthMethod[] = [];
    if (opts.auth !== undefined)
      methods.push({
        type: "oauth",
        resourceMetadata: opts.auth.resourceMetadata,
      });
    if (opts.bearerToken !== undefined) methods.push({ type: "bearer" });
    if (methods.length > 0) {
      endpoint.auth = {
        required:
          opts.bearerToken !== undefined || opts.auth?.required === true,
        methods,
      };
    }
    return endpoint;
  }

  /** The card's `links`. */
  #cardLinks(rootUrl: string | undefined): CardLinks {
    const opts = this.#opts;
    const links: CardLinks = {};
    if (opts.links?.repo !== undefined) links.repo = opts.links.repo;
    if (opts.links?.documentation !== undefined)
      links.documentation = opts.links.documentation;
    if (opts.links?.icon !== undefined) links.icon = opts.links.icon;
    else if (rootUrl !== undefined && this.#icon() !== undefined)
      links.icon = `${rootUrl}/icon`;
    if (opts.bundle !== undefined) {
      const { version: _version, ...bundle } = opts.bundle;
      links.bundle = bundle;
    }
    if (opts.otherInterfaces !== undefined)
      links.otherInterfaces = opts.otherInterfaces;
    return links;
  }

  /** The icon this server serves, or undefined: only a PNG, JPEG or WebP
   * image of at most `ICON_MAX_BYTES`, judged by its bytes. */
  #icon(): { bytes: Uint8Array; type: IconMediaType } | undefined {
    const bytes = this.#opts.icon;
    if (bytes === undefined || bytes.byteLength > ICON_MAX_BYTES)
      return undefined;
    const type = iconMediaType(bytes);
    return type === undefined ? undefined : { bytes, type };
  }

  /** Answers the card route, with an `ETag` and `304` for a matching
   * `If-None-Match` (Portal.md, "Caching the card"). */
  #cardResponse(request: Request, legacy: boolean, rootUrl: string): Response {
    const body = JSON.stringify(this.card(legacy, rootUrl));
    const etag = `"${bytesToHex(sha256(new TextEncoder().encode(body)))}"`;
    const headers = { ...CORS_HEADERS, etag };
    if (ifNoneMatchHits(request.headers.get("if-none-match"), etag))
      return new Response(null, { status: 304, headers });
    return new Response(body, {
      status: 200,
      headers: { ...JSON_HEADERS, ...headers },
    });
  }

  /** Answers the icon route (Portal.md, "The icon route"). */
  #iconResponse(): Response {
    const icon = this.#icon();
    if (icon === undefined)
      return protocolError(404, "invalid-request", "this agent has no icon");
    return new Response(new Uint8Array(icon.bytes), {
      status: 200,
      headers: {
        ...CORS_HEADERS,
        "content-type": icon.type,
        "x-content-type-options": "nosniff",
      },
    });
  }

  /** The card's file limits, or undefined for an agent without files. */
  #fileLimits(): { maxFileBytes: number; maxTotalBytes: number } | undefined {
    const files = this.#opts.files;
    if (files === undefined) return undefined;
    return {
      maxFileBytes: files.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
      maxTotalBytes: files.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES,
    };
  }

  /** The file store, or a refusal for an agent without files. */
  #fileStore(): SessionFileStore {
    const store = this.#opts.files?.store;
    if (store === undefined)
      throw new PortalError(400, "invalid-command", "this agent has no files");
    return store;
  }

  /**
   * Stores bytes as a session file at `path` and emits its `fileAdded`
   * (sender agent) once they are readable. Works during and outside a turn.
   * Throws `invalid-command` for an agent without files, a path that is not
   * valid or is in the upload folder, or a malformed `mimeType`.
   */
  async publishFile(
    sessionId: string,
    path: string,
    bytes: ReadableStream<Uint8Array> | Uint8Array,
    mimeType?: string,
  ): Promise<AgentEvent> {
    const store = this.#fileStore();
    const session = this.#requireSession(sessionId);
    const type = mimeType ?? fileTypeFromPath(path);
    if (!validFilePath(path) || isUploadPath(path) || !isMediaType(type))
      throw new PortalError(
        400,
        "invalid-command",
        "an agent file needs a valid path outside uploads/ and a type/subtype media type",
      );
    // Under the file lock, so that a removal cannot delete equal bytes
    // between the store write and the announcement.
    return await this.#withFileLock(sessionId, async () => {
      const stored = await store.put(sessionId, bytes, path);
      if (this.#sessions.get(sessionId) !== session)
        throw new PortalError(404, "session-not-found", "session is not open");
      return structuredClone(
        this.#emit(
          session,
          {
            type: "fileAdded",
            path,
            sha256: stored.sha256,
            size: stored.size,
            mimeType: type,
          },
          { sender: { kind: "agent" } },
        ),
      );
    });
  }

  /**
   * Closes an open block of a session (Portal.md, "Blocks"), during or
   * outside a turn: emits its `unblocked` event (sender agent), which
   * repeats the block's `kind`, `toolCallId`, and the call's `toolName`.
   * Throws `404 session-not-found` for an unknown session and
   * `409 unknown-block` when the block is not open.
   */
  unblock(
    sessionId: string,
    input: { blockId: string; outcome: string; result?: BlockResult },
  ): AgentEvent {
    const session = this.#requireSession(sessionId);
    const block = session.blocks.open.get(input.blockId);
    if (block === undefined)
      throw new PortalError(
        409,
        "unknown-block",
        `no open block ${input.blockId}`,
      );
    const event: UnblockedEvent = {
      type: "unblocked",
      blockId: block.blockId,
      kind: block.kind,
      outcome: input.outcome,
    };
    if (block.toolCallId !== undefined) event.toolCallId = block.toolCallId;
    if (block.toolName !== undefined) event.toolName = block.toolName;
    if (input.result !== undefined) {
      event.result = input.result;
      if (isEmittable({ sessionId, sequence: 1, payload: event })) {
        // A copy of what goes on the wire: `structuredClone` would throw on a
        // value that JSON leaves out, such as a function.
        event.result = JSON.parse(JSON.stringify(input.result));
      } else {
        // The work behind the block is done, so its close must not fail: a
        // caller that catches the error would leave the block open for good.
        console.error(
          `portal: session ${sessionId}: unblock got a result that is not a valid BlockResult; the block closes without it`,
        );
        event.result = {
          content: [
            {
              type: "text",
              text: "The result could not be read and was left out.",
            },
          ],
        };
      }
    }
    return this.#emit(session, event, { sender: { kind: "agent" } });
  }

  /**
   * Opens a block of no turn in a session (Portal.md, "Blocks"): a
   * session-level block, for work outside any turn, for example a background
   * task. Emits its `blocked` event (sender agent) with no `turnId` and no
   * call, during or outside a turn. It does not change how any turn ends.
   * Close it with `unblock`; wait for a `recheck` of it with
   * `waitForRecheck`. Throws `404 session-not-found` for an unknown session,
   * and `400 invalid-command` for an empty `blockId` or `kind`, or a
   * `blockId` the session already used.
   */
  block(
    sessionId: string,
    input: { blockId: string; kind: string; payload?: JsonObject },
  ): AgentEvent {
    const session = this.#requireSession(sessionId);
    return this.#openBlock(
      session,
      (payload) => this.#emit(session, payload, { sender: { kind: "agent" } }),
      {
        blockId: input.blockId,
        kind: input.kind,
        payload:
          input.payload === undefined
            ? undefined
            : structuredClone(input.payload),
      },
    );
  }

  /**
   * Waits for a `recheck` that names `blockId` in a session, at most `ms`
   * milliseconds, outside a turn: resolves `true` on the recheck, and `false`
   * when `ms` passes or `signal` aborts. The turn's `ctx.waitForRecheck` is
   * the same wait, cancelled with the turn. A recheck carries no authority:
   * check the party the block waits for again either way, and pair the wait
   * with your own poll interval. Throws `404 session-not-found` for an
   * unknown session.
   */
  waitForRecheck(
    sessionId: string,
    blockId: string,
    ms: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    this.#requireSession(sessionId);
    return this.#waitForRecheck(
      sessionId,
      blockId,
      ms,
      signal ?? new AbortController().signal,
    );
  }

  /** The open blocks of a session, in the order they opened. Throws
   * `404 session-not-found` for an unknown session. */
  openBlocks(sessionId: string): OpenBlock[] {
    const session = this.#requireSession(sessionId);
    return [...session.blocks.open.values()].map((block) =>
      structuredClone(block),
    );
  }

  /** Emits one `blocked` event, from a turn or (with no `turnId`) from
   * outside one. A `blockId` the session already used is refused before
   * anything is written. */
  #openBlock(
    session: SessionRecord,
    emit: (payload: EventPayload) => AgentEvent,
    input: BlockInput,
  ): AgentEvent {
    if (input.blockId === "" || input.kind === "")
      throw new PortalError(
        400,
        "invalid-command",
        "a block needs a blockId and a kind",
      );
    if (session.blocks.used.has(input.blockId))
      throw new PortalError(
        400,
        "invalid-command",
        `block id ${input.blockId} was already used`,
      );
    const event: BlockedEvent = {
      type: "blocked",
      blockId: input.blockId,
      kind: input.kind,
    };
    if (input.turnId !== undefined) event.turnId = input.turnId;
    if (input.toolCallId !== undefined) event.toolCallId = input.toolCallId;
    if (input.toolName !== undefined) event.toolName = input.toolName;
    if (input.payload !== undefined) event.payload = input.payload;
    return emit(event);
  }

  /**
   * Removes one of the agent's own files (Portal.md, "File events"): a
   * path outside `uploads/` that has a current file. Emits its `fileRemoved`
   * (sender agent), during or outside a turn, then deletes, in the
   * background, the bytes of its versions that no live version and no
   * pending upload names. Throws
   * `invalid-command` for an agent without files or a path that is not valid
   * or is in the upload folder (a user removes an upload with `removeFile`),
   * and `409 file-missing` when the path has no current file.
   *
   * With `options.ifCurrent`, the removal is a compare-and-set, as in
   * `announceFile`: it is made only when the path's current version still
   * has that `sha256`, and otherwise nothing is emitted and the result is
   * undefined.
   */
  async removeFile(sessionId: string, path: string): Promise<AgentEvent>;
  async removeFile(
    sessionId: string,
    path: string,
    options: RemoveFileOptions,
  ): Promise<AgentEvent | undefined>;
  async removeFile(
    sessionId: string,
    path: string,
    options: RemoveFileOptions = {},
  ): Promise<AgentEvent | undefined> {
    this.#fileStore();
    const session = this.#requireSession(sessionId);
    if (!validFilePath(path) || isUploadPath(path))
      throw new PortalError(
        400,
        "invalid-command",
        "the agent removes only its own files, at a valid path outside uploads/",
      );
    const live = this.#liveVersions(session, path);
    if (live.length === 0)
      throw new PortalError(409, "file-missing", `${path} has no current file`);
    if (
      options.ifCurrent !== undefined &&
      this.#sessionFileInfo(session, path)?.sha256 !== options.ifCurrent
    )
      return undefined;
    const removed = this.#emit(
      session,
      { type: "fileRemoved", path },
      { sender: { kind: "agent" } },
    );
    // In the background, as for a user's removal: a long upload can hold
    // the file lock, and the turn need not wait for it.
    void this.#deleteUnnamedBytes(session, live);
    return structuredClone(removed);
  }

  /** The versions of a path after its last removal, in log order. */
  #liveVersions(session: SessionRecord, path: string): ResolvedFile[] {
    return fileHistory(
      session.log,
      path,
      Number.POSITIVE_INFINITY,
      session.fileBase,
    ).live;
  }

  /** Deletes the bytes of removed versions that nothing still names: no live
   * version of any path, and no pending upload of the session. Runs under the
   * file lock, so an upload or a publish of equal bytes that runs at the same
   * time either finishes first (and its bytes are kept) or starts after. A
   * failure leaves the bytes, which is safe. */
  async #deleteUnnamedBytes(
    session: SessionRecord,
    removed: readonly ResolvedFile[],
  ): Promise<void> {
    const store = this.#opts.files?.store;
    if (store === undefined) return;
    await this.#withFileLock(session.id, async () => {
      const keep = liveFileVersions(session.log, session.fileBase);
      for (const upload of await store.uploads(session.id))
        keep.add(upload.sha256);
      for (const sha256 of new Set(removed.map((version) => version.sha256)))
        if (!keep.has(sha256)) await store.delete(session.id, sha256);
    }).catch(() => undefined);
  }

  /** Runs `work` after every earlier file-lock work of the session, and
   * before any later one. */
  async #withFileLock<T>(
    sessionId: string,
    work: () => Promise<T>,
  ): Promise<T> {
    const previous = this.#fileLocks.get(sessionId) ?? Promise.resolve();
    const result = previous.then(work);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.#fileLocks.set(sessionId, tail);
    void tail.then(() => {
      if (this.#fileLocks.get(sessionId) === tail)
        this.#fileLocks.delete(sessionId);
    });
    return await result;
  }

  /**
   * Announces one version of an agent file whose bytes the store already
   * holds: a durable `fileAdded` with the agent sender, during or outside a
   * turn. For bytes that reached the store another way than `publishFile`,
   * such as a file that the host published from the agent's files folder
   * (axe agent-process.md, "Session files in FILES_ROOT"). Throws
   * `invalid-command` for an agent without files, a path that is not valid
   * or is in the upload folder, or a malformed `mimeType`, and
   * `409 file-missing` when the store holds no such bytes.
   *
   * With `options.ifCurrent`, the announcement is a compare-and-set: it is
   * made only when the path's current version is still the one the caller
   * saw (its `sha256`, or `null` for a path with no current file), and
   * otherwise nothing is emitted and the result is undefined. The check and
   * the event happen with no wait between them, so a version that the
   * agent published meanwhile is never replaced by an older one.
   */
  async announceFile(
    sessionId: string,
    file: Omit<FileAddedEvent, "type">,
  ): Promise<AgentEvent>;
  async announceFile(
    sessionId: string,
    file: Omit<FileAddedEvent, "type">,
    options: AnnounceFileOptions,
  ): Promise<AgentEvent | undefined>;
  async announceFile(
    sessionId: string,
    file: Omit<FileAddedEvent, "type">,
    options: AnnounceFileOptions = {},
  ): Promise<AgentEvent | undefined> {
    const store = this.#fileStore();
    const session = this.#requireSession(sessionId);
    if (
      !validFilePath(file.path) ||
      isUploadPath(file.path) ||
      !isMediaType(file.mimeType) ||
      !isSha256Hex(file.sha256) ||
      !Number.isSafeInteger(file.size) ||
      file.size < 0
    )
      throw new PortalError(
        400,
        "invalid-command",
        "an agent file needs a valid path outside uploads/, a sha256, a size, and a type/subtype media type",
      );
    // Under the file lock, as for publishFile: a removal's background
    // delete cannot drop these bytes between the check and the event.
    return await this.#withFileLock(sessionId, async () => {
      if (!(await store.has(sessionId, file.sha256)))
        throw new PortalError(
          409,
          "file-missing",
          "the store holds no bytes with that sha256",
        );
      if (this.#sessions.get(sessionId) !== session)
        throw new PortalError(404, "session-not-found", "session is not open");
      if (
        options.ifCurrent !== undefined &&
        (this.#sessionFileInfo(session, file.path)?.sha256 ?? null) !==
          options.ifCurrent
      )
        return undefined;
      return structuredClone(
        this.#emit(
          session,
          {
            type: "fileAdded",
            path: file.path,
            sha256: file.sha256,
            size: file.size,
            mimeType: file.mimeType,
          },
          { sender: { kind: "agent" } },
        ),
      );
    });
  }

  /** The IDs of the sessions this process holds open now. */
  sessionIds(): string[] {
    return [...this.#sessions.keys()];
  }

  /** The current files of an open session, in path order (the projection
   * of its `fileAdded` and `fileRemoved` events). Throws
   * `session-not-found` for a session this process does not hold. */
  listFiles(sessionId: string): FileListEntry[] {
    const session = this.#requireSession(sessionId);
    return structuredClone(currentFiles(session.log, session.fileBase));
  }

  /** The current version of a path, or the live one with `sha256`, in the
   * session's log now; undefined when there is none. */
  #sessionFileInfo(
    session: SessionRecord,
    path: string,
    sha256?: string,
  ): ResolvedFile | undefined {
    if (!validFilePath(path)) return undefined;
    const { live } = fileHistory(
      session.log,
      path,
      Number.POSITIVE_INFINITY,
      session.fileBase,
    );
    const file = latestVersion(live, sha256);
    return file === undefined ? undefined : structuredClone(file);
  }

  /** Reads the current version of a path, or the one with `sha256`. */
  async #readSessionFile(
    session: SessionRecord,
    path: string,
    sha256?: string,
  ): Promise<SessionFileContent | undefined> {
    const store = this.#opts.files?.store;
    if (store === undefined || !validFilePath(path)) return undefined;
    const file = this.#sessionFileInfo(session, path, sha256);
    if (file === undefined) return undefined;
    const stream = await store.read(session.id, file.sha256);
    if (stream === undefined) return undefined;
    const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    return { file, bytes };
  }

  /** Cut seeds are on when the harness says so, and by default when it keeps
   * the SDK codec's restore, which needs nothing but the checkpoint. */
  #acceptsCutSeeds(): boolean {
    return this.#opts.cutSeeds ?? this.#opts.restoreCheckpoint === undefined;
  }

  /** Simulates a crash: forgets all in-memory state for the session without
   * closing it protocol-wise. An events-mode client rehydrates it with PUT. */
  dropSessionState(sessionId: string): void {
    const session = this.#sessions.get(sessionId);
    if (!session) return;
    session.active?.abort.abort(new Error("session state dropped"));
    for (const sub of session.subscribers) sub.close();
    this.#sessions.delete(sessionId);
  }

  /**
   * Starts a turn that the agent injected to continue its own work, for
   * example after the owner decided on an approval (Portal.md, "Senders").
   * It goes through the ordinary prompt admission with the sender `agent`,
   * so its echo, turn and acknowledgement are those of any prompt. Returns
   * the new turn's ID, or undefined when this process does not hold the
   * session or a turn is active in it; the caller tries again later. Throws
   * a TypeError for content that is not well-formed Unicode: that never
   * succeeds, and no turn starts.
   */
  promptAsAgent(
    sessionId: string,
    content: ContentBlock[],
  ): string | undefined {
    const session = this.#sessions.get(sessionId);
    if (!session || session.active) return undefined;
    // Above the session's floor, as the engine's own scene IDs are.
    const id = () =>
      newTimeOrderedId(Math.max(Date.now(), session.idFloor + 1));
    const payload: PromptCommand = { type: "prompt", turnId: id(), content };
    const command: CommandRequest = { commandId: id(), payload };
    // Digested before the turn starts: malformed Unicode throws here, and a
    // turn started without its acknowledgement could be submitted again.
    const digest = commandDigest(payload);
    const ack = this.#applyPrompt(session, command, payload, { kind: "agent" });
    if (ack instanceof Response) return undefined;
    session.commands.set(command.commandId, { digest, ack });
    return payload.turnId;
  }

  /** Emits an installation outside a turn through the same durable session boundary. */
  setScene(sessionId: string, scene: SceneDefinition): AgentEvent {
    return this.#sceneOutput(this.#requireSession(sessionId), {
      type: "setScene",
      sceneId: scene.sceneId,
      ...sceneSource(scene),
      title: scene.title,
      initialState: scene.initialState,
      view: scene.view,
      csp: scene.csp,
      fileAccess: scene.fileAccess,
    });
  }

  /** Publishes idle scene state without creating a synthetic prompt or turn. */
  custom(
    sessionId: string,
    sceneId: string,
    name: string,
    data: JsonValue,
  ): AgentEvent {
    return this.#sceneOutput(this.#requireSession(sessionId), {
      type: "custom",
      sceneId,
      name,
      data,
    });
  }

  /** Shows or sets aside the current installation outside a turn. */
  setSceneView(
    sessionId: string,
    sceneId: string,
    view: SceneView,
  ): AgentEvent {
    return this.#sceneOutput(this.#requireSession(sessionId), {
      type: "setSceneView",
      sceneId,
      view,
    });
  }

  /** Removes the current installation without changing active work. */
  removeScene(sessionId: string, sceneId: string): AgentEvent {
    return this.#sceneOutput(this.#requireSession(sessionId), {
      type: "removeScene",
      sceneId,
    });
  }

  /** Resolves a live session for harness-owned idle writes. */
  #requireSession(sessionId: string): SessionRecord {
    const session = this.#sessions.get(sessionId);
    if (session === undefined)
      throw new PortalError(404, "session-not-found", "session is not open");
    return session;
  }

  /** Validates and copies source/state before atomically changing the scene projection. */
  #sceneOutput(session: SessionRecord, payload: SceneEventPayload): AgentEvent {
    if (this.#sessions.get(session.id) !== session)
      throw new PortalError(404, "session-not-found", "session is not open");
    const validated = parseSceneEventPayload(payload);
    if (validated === undefined)
      throw new PortalError(400, "invalid-command", "invalid scene output");
    const parsed = structuredClone(validated);
    if (parsed.type === "setScene") this.#checkSceneFiles(session, parsed);
    if (parsed.type === "setScene") {
      if (
        session.usedSceneIds.has(parsed.sceneId) ||
        checkIdAgainstFloor(parsed.sceneId, session.idFloor) !== undefined
      )
        throw new PortalError(
          400,
          "invalid-command",
          "sceneId was already installed, or is not a new time-ordered ID",
        );
      session.usedSceneIds.add(parsed.sceneId);
      session.currentSceneId = parsed.sceneId;
    } else {
      if (session.currentSceneId !== parsed.sceneId)
        throw new PortalError(
          409,
          "scene-not-active",
          "scene binding is not current",
        );
      if (parsed.type === "removeScene") session.currentSceneId = undefined;
    }
    return structuredClone(
      this.#emit(session, parsed, { sender: { kind: "agent" } }),
    );
  }

  /** Refuses a `setScene` whose `file` entries or `fileAccess` an agent
   * without files declares, whose `file` entry does not resolve at the
   * position the event will take, or whose entry is a `file` entry larger
   * than `SCENE_ENTRY_FILE_MAX_BYTES`. */
  #checkSceneFiles(
    session: SessionRecord,
    scene: Extract<SceneEventPayload, { type: "setScene" }>,
  ): void {
    const references =
      scene.files === undefined
        ? []
        : Object.values(scene.files).filter((file) => file.file !== undefined);
    if (references.length === 0 && scene.fileAccess === undefined) return;
    if (this.#opts.files === undefined)
      throw new PortalError(
        400,
        "invalid-command",
        "file entries and fileAccess need an agent with files",
      );
    if (
      scene.files !== undefined &&
      resolveSceneBundle(
        scene.files,
        session.log,
        session.lastSequence + 1,
        session.fileBase,
      ) === undefined
    )
      throw new PortalError(
        400,
        "invalid-command",
        `a bundle file entry does not resolve to a session file, or the entry's version is larger than ${SCENE_ENTRY_FILE_MAX_BYTES} bytes`,
      );
  }

  /** Throws when a `resource` block names a file that does not resolve at
   * the next sequence: an agent must not emit one. */
  #assertAttachments(
    session: SessionRecord,
    content: readonly ContentBlock[] | undefined,
  ): void {
    if (this.#brokenAttachment(session, content ?? []) !== undefined)
      throw new PortalError(
        400,
        "invalid-command",
        "a resource block names a session file that does not resolve",
      );
  }

  /** The first `files:` reference of a `resource` block that does not
   * resolve at the next sequence, or undefined. */
  #brokenAttachment(
    session: SessionRecord,
    content: readonly ContentBlock[],
  ): string | undefined {
    return firstBrokenReference(
      session.log,
      session.lastSequence + 1,
      resourceFileReferences(content),
      session.fileBase,
    );
  }

  /** Binds helpers to a callback or turn lifetime and stamps only actual producing turns. */
  #sceneHelpers(
    session: SessionRecord,
    assertActive: () => void,
    turnId?: string,
  ): SceneOutput {
    const emit = (payload: SceneEventPayload): AgentEvent => {
      assertActive();
      if (turnId !== undefined) payload.turnId = turnId;
      else delete payload.turnId;
      return this.#sceneOutput(session, payload);
    };
    return {
      setScene: (scene) => emit({ ...scene, type: "setScene" }),
      custom: (sceneId, name, data) =>
        emit({ type: "custom", sceneId, name, data }),
      setSceneView: (sceneId, view) =>
        emit({ type: "setSceneView", sceneId, view }),
      removeScene: (sceneId) => emit({ type: "removeScene", sceneId }),
      newSceneId: () => newSceneId(session.idFloor),
    };
  }

  /** Web fetch handler. Mount under Bun.serve or any fetch-compatible host. */
  fetch = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const mounted =
      this.#relativePath(url.pathname, this.#basePath) ??
      (this.#legacyBasePath === undefined
        ? undefined
        : this.#relativePath(url.pathname, this.#legacyBasePath));
    if (mounted === undefined) {
      return protocolError(404, "invalid-request", "unknown path");
    }
    const path = mounted.path;
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    // The card is public discovery surface; everything else honors the
    // optional bearer gate with the spec's 401 challenge shape.
    if (path === "/" && request.method === "GET") {
      return this.#cardResponse(
        request,
        mounted.base === this.#legacyBasePath,
        `${url.origin}${mounted.base}`,
      );
    }
    if (path === "/icon" && request.method === "GET")
      return this.#iconResponse();
    return this.#checkAuth(request) ?? this.#route(request, url, path);
  };

  /** Normalizes a pathname to a protocol-relative path under `base`, or
   * undefined when it is outside that base path. */
  #relativePath(
    pathname: string,
    base: string,
  ): { base: string; path: string } | undefined {
    if (pathname === base || pathname === `${base}/`) {
      return { base, path: "/" };
    }
    if (pathname.startsWith(`${base}/`)) {
      return { base, path: pathname.slice(base.length) };
    }
    return undefined;
  }

  /** Routes an authenticated request to its session handler. */
  #route(
    request: Request,
    url: URL,
    path: string,
  ): Promise<Response> | Response {
    if (path === "/sessions" && request.method === "POST") {
      return this.#createSession(request);
    }
    // The session ID segment is never percent-decoded: an ID outside the
    // session ID rule is 404, so every reader of the path sees one ID
    // (Portal.md, "Sessions").
    const itemMatch = /^\/sessions\/([^/]+)$/.exec(path);
    if (itemMatch?.[1] !== undefined) {
      if (!isValidSessionId(itemMatch[1])) return sessionNotFound();
      return this.#sessionItemRoute(itemMatch[1], request);
    }
    // Any path below a session segment, known or not.
    const below = /^\/sessions\/([^/]+)\//.exec(path)?.[1];
    if (below !== undefined && !isValidSessionId(below)) {
      return sessionNotFound();
    }
    const commandMatch = /^\/sessions\/([^/]+)\/commands\/([^/]+)$/.exec(path);
    if (commandMatch?.[1] !== undefined && commandMatch[2] !== undefined) {
      return this.#commandStatus(
        commandMatch[1],
        decodeSegment(commandMatch[2]),
        request,
      );
    }
    const filesMatch = /^\/sessions\/([^/]+)\/files(?:\/(.+))?$/.exec(path);
    if (filesMatch?.[1] !== undefined && this.#opts.files !== undefined)
      return this.#filesRoute(filesMatch[1], filesMatch[2], request, url);
    const subMatch = /^\/sessions\/([^/]+)\/(events|commands)$/.exec(path);
    if (subMatch?.[1] !== undefined && subMatch[2] !== undefined) {
      return this.#sessionSubRoute(subMatch[1], subMatch[2], request, url);
    }
    // Includes any segment below `/events`, decodable or not.
    return protocolError(404, "invalid-request", "unknown path");
  }

  /** PUT (load/reconstitute) and DELETE (close) on /sessions/{id}. */
  #sessionItemRoute(
    id: string,
    request: Request,
  ): Promise<Response> | Response {
    if (request.method === "PUT") return this.#hydrateSession(id, request);
    if (request.method === "DELETE") return this.#closeSession(id);
    return protocolError(405, "invalid-request", "method not allowed");
  }

  /** GET /events (subscribe) and POST /commands on a session. */
  #sessionSubRoute(
    id: string,
    kind: string,
    request: Request,
    url: URL,
  ): Promise<Response> | Response {
    if (kind === "events" && request.method === "GET") {
      return this.#subscribe(id, request, url);
    }
    if (kind === "commands" && request.method === "POST") {
      return this.#command(id, request);
    }
    return protocolError(405, "invalid-request", "method not allowed");
  }

  /** The three file routes (Portal.md, "File routes"). */
  async #filesRoute(
    id: string,
    encodedPath: string | undefined,
    request: Request,
    url: URL,
  ): Promise<Response> {
    const session = this.#sessions.get(id);
    const allowed =
      encodedPath === undefined
        ? request.method === "POST" || request.method === "GET"
        : request.method === "GET";
    if (!allowed)
      return protocolError(405, "invalid-request", "method not allowed");
    if (!session)
      return protocolError(404, "session-not-found", `unknown session ${id}`);
    if (encodedPath !== undefined)
      return this.#readFileRoute(session, encodedPath, request, url);
    return request.method === "POST"
      ? this.#uploadFile(session, request, url)
      : this.#listFiles(session, url);
  }

  /** `POST /sessions/{id}/files`: stores the bytes and reserves an upload
   * path. No log change. The quota counts the current files and the pending
   * uploads. */
  async #uploadFile(
    session: SessionRecord,
    request: Request,
    url: URL,
  ): Promise<Response> {
    const store = this.#fileStore();
    const limits = this.#fileLimits() ?? {
      maxFileBytes: DEFAULT_MAX_FILE_BYTES,
      maxTotalBytes: DEFAULT_MAX_TOTAL_BYTES,
    };
    const name = uploadNameSegment(url.search.slice(1));
    if (!name.valid)
      return protocolError(
        400,
        "invalid-request",
        "the only query parameter is one well-formed name",
      );
    const tooLarge = () =>
      protocolError(
        413,
        "file-too-large",
        `an upload is at most ${limits.maxFileBytes} bytes`,
      );
    const overQuota = () =>
      protocolError(
        413,
        "file-quota-exceeded",
        `the session's files and pending uploads are at most ${limits.maxTotalBytes} bytes`,
      );
    const declared = Number(request.headers.get("content-length") ?? "0");
    if (declared > limits.maxFileBytes) return tooLarge();
    // Before the lock, only the current files: reading the pending uploads
    // is work in the number of them, so it is done once, under the lock.
    if (currentTotalBytes(session) + declared > limits.maxTotalBytes)
      return overQuota();
    const mimeType = uploadMediaType(request.headers.get("content-type"));
    // The whole upload runs under the file lock: the quota then counts every
    // other upload, and a removal cannot delete equal bytes before the
    // upload is recorded.
    return await this.#withFileLock(session.id, async () => {
      // Only this lock adds a pending upload, so the records read here are
      // all there are until it ends. An `addFile` can claim one meanwhile:
      // a claimed record is a current file, so `used` skips it, and no
      // upload counts twice. Once the file is removed the record, if the
      // store still holds it (a slow or failed delete), counts again: its
      // bytes are stored, and nothing else counts them.
      const pending = await store.uploads(session.id);
      // The pending records that count, read again each time because an
      // `addFile` can claim one while the bytes are stored: a claimed one
      // counts only once its file is no longer live.
      const counted = () =>
        pending.filter(
          (upload) =>
            this.#claimed.get(session.id)?.get(upload.path) !== upload.sha256 ||
            this.#liveVersions(session, upload.path).length === 0,
        );
      const used = () => currentTotalBytes(session) + uploadBytes(counted());
      const pendingCount = counted().length;
      if (
        pendingCount >=
        (this.#opts.files?.maxPendingUploads ?? DEFAULT_MAX_PENDING_UPLOADS)
      )
        return protocolError(
          413,
          "file-quota-exceeded",
          "the session holds as many pending uploads as the agent allows",
        );
      if (used() + declared > limits.maxTotalBytes) return overQuota();
      const body = limitedBody(request.body, limits.maxFileBytes);
      let stored: { sha256: string; size: number };
      try {
        stored = await store.put(session.id, body.stream);
      } catch (error) {
        if (body.tooLarge()) return tooLarge();
        throw error;
      }
      if (used() + stored.size > limits.maxTotalBytes) {
        await this.#deleteIfUnnamed(session, store, stored.sha256);
        return overQuota();
      }
      for (const path of uploadPaths(name.segment, mimeType)) {
        if (this.#liveVersions(session, path).length > 0) continue;
        const upload: UploadedFile = { path, ...stored, mimeType };
        if (await store.reserveUpload(session.id, upload)) {
          this.#claimed.get(session.id)?.delete(path);
          return json(201, upload);
        }
      }
      // Only a store that refuses every path gets here: a time-ordered
      // name is unique. This is a store failure, not a client error.
      await this.#deleteIfUnnamed(session, store, stored.sha256);
      throw new Error("the file store refused every upload path");
    });
  }

  /** Deletes stored bytes that the session does not name: no live version
   * and no pending upload has them. For bytes of a refused upload. Call it
   * under the file lock. */
  async #deleteIfUnnamed(
    session: SessionRecord,
    store: SessionFileStore,
    sha256: string,
  ): Promise<void> {
    if (liveFileVersions(session.log, session.fileBase).has(sha256)) return;
    const pending = await store.uploads(session.id);
    if (pending.some((upload) => upload.sha256 === sha256)) return;
    await store.delete(session.id, sha256);
  }

  /** `GET /sessions/{id}/files`: the current files, a page at a time. The
   * only parameters are `limit` and `cursor`, each at most once. The cursor
   * is the encoded path of the last entry of the previous page. */
  #listFiles(session: SessionRecord, url: URL): Response {
    const query = strictQuery(url, ["limit", "cursor"]);
    if (query === undefined)
      return protocolError(
        400,
        "invalid-request",
        "the only parameters are one limit and one cursor",
      );
    const limit = listLimit(query.get("limit"));
    if (limit === undefined)
      return protocolError(
        400,
        "invalid-request",
        "limit must be a positive decimal integer",
      );
    const rawCursor = query.get("cursor");
    const after =
      rawCursor === undefined ? undefined : decodeListCursor(rawCursor);
    if (rawCursor !== undefined && after === undefined)
      return protocolError(400, "invalid-request", "malformed cursor");
    const files = currentFiles(session.log, session.fileBase).filter(
      (file) => after === undefined || compareFilePaths(file.path, after) > 0,
    );
    const page = files.slice(0, limit);
    const list: FileList = { files: page };
    const last = page.at(-1);
    if (files.length > page.length && last !== undefined)
      list.nextCursor = encodeFilePath(last.path);
    return json(200, list);
  }

  /** `GET /sessions/{id}/files/{path}`: the bytes of one version, with one
   * `Range` honored. */
  async #readFileRoute(
    session: SessionRecord,
    encodedPath: string,
    request: Request,
    url: URL,
  ): Promise<Response> {
    const query = strictQuery(url, ["sha256"]);
    const pin = query?.get("sha256") ?? null;
    if (query === undefined || (pin !== null && !isSha256Hex(pin)))
      return protocolError(
        400,
        "invalid-request",
        "the only query is one sha256",
      );
    const path = decodeFilePath(encodedPath);
    const notFound = () =>
      protocolError(404, "file-not-found", "the session has no such file");
    const removed = () =>
      protocolError(410, "file-removed", "that file was removed");
    if (path === undefined) return notFound();
    const history = fileHistory(
      session.log,
      path,
      Number.POSITIVE_INFINITY,
      session.fileBase,
    );
    const version = latestVersion(history.live, pin ?? undefined);
    if (version === undefined) {
      const known =
        pin === null ? history.announced : history.announcedVersions.has(pin);
      return known ? removed() : notFound();
    }
    const range = parseRange(request.headers.get("range"), version.size);
    if (range.kind === "unsatisfiable")
      return json(
        416,
        {
          error: {
            code: "invalid-request",
            message: "the range cannot be satisfied",
          },
        },
        { "content-range": `bytes */${version.size}` },
      );
    const part = range.kind === "range" ? range.range : undefined;
    const stream = await this.#fileStore().read(
      session.id,
      version.sha256,
      part,
    );
    if (stream === undefined) return removed();
    const headers = new Headers({
      ...CORS_HEADERS,
      "content-type": version.mimeType,
      "content-length": String(
        part === undefined ? version.size : part.end - part.start,
      ),
      etag: `"${version.sha256}"`,
      "accept-ranges": "bytes",
      "x-content-type-options": "nosniff",
    });
    if (part === undefined)
      return new Response(stream, { status: 200, headers });
    headers.set(
      "content-range",
      `bytes ${part.start}-${part.end - 1}/${version.size}`,
    );
    return new Response(stream, { status: 206, headers });
  }

  #checkAuth(request: Request): Response | undefined {
    const expected = this.#opts.bearerToken;
    if (expected === undefined) return undefined;
    const header = request.headers.get("authorization");
    if (header === `Bearer ${expected}`) return undefined;
    // Missing credentials get a bare challenge; wrong credentials get
    // error="invalid_token" so clients can tell "authenticate" from "refresh".
    const params: Record<string, string> =
      header === null ? {} : { error: "invalid_token" };
    const metadata = this.#opts.auth?.resourceMetadata;
    if (metadata !== undefined) params.resource_metadata = metadata;
    // The constructor checked the metadata URL, so the challenge forms.
    const challenge = bearerChallenge(params) ?? "Bearer";
    const message =
      header === null ? "authentication required" : "invalid token";
    return new Response(
      JSON.stringify({ error: { code: "unauthenticated", message } }),
      {
        status: 401,
        headers: {
          ...JSON_HEADERS,
          ...CORS_HEADERS,
          "www-authenticate": challenge,
        },
      },
    );
  }

  // -------------------------------------------------------------------------
  // Session routes
  // -------------------------------------------------------------------------

  async #createSession(request: Request): Promise<Response> {
    const value = await readJsonBody(request);
    if (value instanceof Response) return value;
    const body = parseCreateSessionRequest(value);
    if (body === undefined) {
      return protocolError(400, "invalid-request", "invalid session body");
    }
    const id = newTimeOrderedId();
    if (Array.isArray(body.events) && body.events.length > 0) {
      return this.#createSeeded(id, body.events, body.lastSequence);
    }

    const session: SessionRecord = {
      id,
      createdAt: nowIso(),
      log: [],
      lastSequence: 0,
      commands: new Map(),
      usedTurnIds: new Set(),
      usedSceneIds: new Set(),
      idFloor: 0,
      pendingRejections: new Set(),
      waiting: [],
      subscribers: new Set(),
      fileBase: [],
      blocks: emptyBlockState(),
    };
    this.#sessions.set(id, session);
    this.#openFreshSession(session);
    return json(201, this.#state(session));
  }

  /**
   * Starts the opening turn of a session that was just created with no
   * history. It goes through the ordinary prompt admission, so the echo, the
   * turn, and the acknowledgement table are the same as for a client's prompt.
   * A fresh session has no used turn ID and no active turn, so the admission
   * cannot refuse it.
   */
  #openFreshSession(session: SessionRecord): void {
    const prompt = this.#opts.openingPrompt?.trim();
    if (!prompt) return;
    const payload: PromptCommand = {
      type: "prompt",
      turnId: OPENING_TURN_ID,
      content: [{ type: "text", text: prompt }],
    };
    const command: CommandRequest = { commandId: OPENING_TURN_ID, payload };
    const ack = this.#applyPrompt(session, command, payload, {
      kind: "system",
      handle: "runtime",
    });
    if (ack instanceof Response) return;
    session.commands.set(command.commandId, {
      digest: commandDigest(payload),
      ack,
    });
  }

  /** Seeded create — a FORK: the new identity adopts the provided history
   * and any open turn resumes under the adoption policy. */
  #createSeeded(
    id: string,
    events: AgentEvent[],
    lastSequence: number | undefined,
  ): Response {
    if ((this.#opts.hydration ?? "events") === "none") {
      return protocolError(
        409,
        "hydration-insufficient",
        "this agent retains its own state and cannot adopt a seeded log",
      );
    }
    const adopted = this.#adoptLog(id, events, undefined, lastSequence);
    if (adopted instanceof Response) return adopted;
    this.#sessions.set(id, adopted);
    this.#resumeAdopted(adopted);
    return json(201, this.#state(adopted));
  }

  async #hydrateSession(id: string, request: Request): Promise<Response> {
    const value = await readJsonBody(request);
    if (value instanceof Response) return value;
    const body = parseHydrateSessionRequest(value);
    if (body === undefined) {
      return protocolError(400, "invalid-request", "invalid session body");
    }

    const existing = this.#sessions.get(id);
    const mode = this.#opts.hydration ?? "events";

    // No payload — reattach; or a stateful agent, which ignores payloads.
    if (body.events === undefined || mode === "none") {
      return this.#reattach(id, existing, mode);
    }

    // An EXPLICIT empty log is "ensure this session exists with (at least)
    // empty history": reattach when the server already holds it, otherwise
    // create it fresh under the caller's id. This is the PUT-as-"make this
    // session exist" reading that lets a proxy create an upstream session
    // under its own canonical id; it never truncates (an existing session
    // reattaches untouched) and absent `events` still means plain reattach.
    if (body.events.length === 0) {
      return this.#ensureSession(id, existing, body.suppressOpening === true);
    }

    const prefixOmitted = body.coveredPrefix === "omitted";
    if (prefixOmitted && !this.#acceptsCutSeeds())
      return protocolError(
        409,
        "hydration-insufficient",
        "this agent does not accept a seed that omits the covered prefix; send the full log",
      );
    return this.#adoptSession(
      id,
      body.events,
      existing,
      body.lastSequence,
      prefixOmitted,
    );
  }

  /** Ensures an explicit empty events-mode session without truncating one. */
  #ensureSession(
    id: string,
    existing: SessionRecord | undefined,
    suppressOpening: boolean,
  ): Response {
    if (existing) return json(200, this.#state(existing));
    const created: SessionRecord = {
      id,
      createdAt: nowIso(),
      log: [],
      lastSequence: 0,
      commands: new Map(),
      usedTurnIds: new Set(),
      usedSceneIds: new Set(),
      idFloor: 0,
      pendingRejections: new Set(),
      waiting: [],
      subscribers: new Set(),
      fileBase: [],
      blocks: emptyBlockState(),
    };
    this.#sessions.set(id, created);
    if (!suppressOpening) this.#openFreshSession(created);
    return json(200, this.#state(created));
  }

  /** Adopts one nonempty validated event log onto the addressed session. */
  #adoptSession(
    id: string,
    events: AgentEvent[],
    existing: SessionRecord | undefined,
    lastSequence: number | undefined,
    prefixOmitted = false,
  ): Response {
    const adopted = this.#adoptLog(
      id,
      events,
      existing,
      lastSequence,
      prefixOmitted,
    );
    if (adopted instanceof Response) return adopted;
    existing?.active?.abort.abort(new Error("session rehydrated"));
    this.#sessions.set(id, adopted);
    this.#claimed.set(id, claimsInLog(adopted.log));
    this.#resumeAdopted(adopted);
    try {
      this.#opts.onSessionLoaded?.(id, [...adopted.log]);
    } catch (error) {
      console.error(
        `portal: session ${id}: onSessionLoaded failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return json(200, this.#state(adopted));
  }

  /** Reattach to a session the server still holds, or refuse with the
   * mode-appropriate error: stateful agents 404 unknown sessions; events
   * agents ask for the log. */
  #reattach(
    id: string,
    existing: SessionRecord | undefined,
    mode: HydrationMode,
  ): Response {
    if (existing) return json(200, this.#state(existing));
    if (mode === "none") {
      return protocolError(404, "session-not-found", `unknown session ${id}`);
    }
    return protocolError(
      409,
      "hydration-insufficient",
      "this agent is events-hydrated and holds no state for the session; supply the event log",
    );
  }

  /** Restores engine bookkeeping from harness state, then limits recovery to the tail. */
  #restoreCheckpoint(
    id: string,
    events: (AgentEvent & { sequence: number })[],
    prefixOmitted = false,
  ): RestoredCheckpoint | Response {
    const latest = newestCheckpoint(events);
    if (latest === undefined)
      return {
        state: emptyEngineCheckpointState(),
        tail: events,
        throughSequence: 0,
      };
    try {
      return this.#decodeCheckpoint(id, latest, events, prefixOmitted);
    } catch {
      return this.#checkpointRestorationFailed(events, prefixOmitted);
    }
  }

  /**
   * Runs the harness decoder (or the SDK codec, with no hook) on the newest
   * checkpoint and parses the engine state it returns. Throws when the
   * boundary is not a completed turn, the decoder refuses, or the state is
   * invalid.
   */
  #decodeCheckpoint(
    id: string,
    latest: AgentEvent & { sequence: number; payload: CheckpointEvent },
    events: (AgentEvent & { sequence: number })[],
    prefixOmitted: boolean,
  ): RestoredCheckpoint {
    // With no hook, the SDK codec (encodeCheckpointData) is the format.
    const hook =
      this.#opts.restoreCheckpoint ??
      ((checkpoint: CheckpointEvent, context: RestoreCheckpointContext) =>
        decodeCheckpointData(checkpoint, context).engine);
    const checkpoint = latest.payload;
    const boundary = events.find(
      (event) => event.sequence === checkpoint.throughSequence,
    );
    // This local engine snapshot carries only settled-turn bookkeeping. A
    // cut seed does not hold the boundary; the engine that captured the
    // checkpoint checked it.
    if (!prefixOmitted && boundary?.payload.type !== "turnEnd")
      throw new Error("checkpoint requires a completed-turn boundary");
    const state = hook(structuredClone(checkpoint), {
      sourceSessionId: latest.sessionId,
      targetSessionId: id,
      isFork: latest.sessionId !== id,
      throughSequence: checkpoint.throughSequence,
      sourceDigest: restoreDigest(events, latest, prefixOmitted),
      sourceEvents: structuredClone(
        events.filter((event) => event.sequence <= checkpoint.throughSequence),
      ),
    });
    const parsed = parseEngineCheckpointState(
      parseJsonText(JSON.stringify(state)) ?? null,
      checkpoint.throughSequence,
    );
    if (parsed === undefined)
      throw new Error("invalid engine checkpoint state");
    return {
      state: parsed,
      throughSequence: checkpoint.throughSequence,
      tail: events.filter(
        (event) =>
          event.sequence > checkpoint.throughSequence &&
          event.payload.type !== "checkpoint",
      ),
    };
  }

  /**
   * The answer to a failed restore: the whole history when the agent opted
   * into that fallback, else a refusal. A cut seed has no history to fall
   * back to.
   */
  #checkpointRestorationFailed(
    events: (AgentEvent & { sequence: number })[],
    prefixOmitted: boolean,
  ): RestoredCheckpoint | Response {
    if (!prefixOmitted && this.#opts.checkpointFallback === "fullHistory")
      return {
        state: emptyEngineCheckpointState(),
        tail: events.filter((event) => event.payload.type !== "checkpoint"),
        throughSequence: 0,
        fallback: true,
      };
    return protocolError(
      409,
      "hydration-insufficient",
      "checkpoint restoration failed; provide a compatible harness decoder or explicit fullHistory fallback",
    );
  }

  /** Binds captured state to source content and the current execution generation. */
  #captureCheckpoint(
    session: SessionRecord,
    active: ActiveTurn,
    throughSequence: number,
  ): CheckpointCapture {
    if (session.active !== active || this.#sessions.get(session.id) !== session)
      throw new Error("stale checkpoint capture");
    const { prefix, previous } = checkpointSource(session.log, throughSequence);
    const tail = prefix.filter(
      (event) =>
        (event.sequence ?? 0) > (session.checkpointBase?.throughSequence ?? 0),
    );
    const capture: CheckpointCapture = {
      throughSequence,
      sourceDigest: windowDigest(session.log, throughSequence),
      previousCheckpointDigest: previous
        ? canonicalEventSource(previous)
        : undefined,
      engineState: captureEngineCheckpointState(
        tail,
        session.checkpointBase?.state,
        (commandId) => session.pendingRejections.has(commandId),
      ),
    };
    this.#checkpointCaptures.set(capture, {
      session,
      active,
      prefix: capture.sourceDigest,
      throughSequence: capture.throughSequence,
      state: structuredClone(capture.engineState),
      previousCheckpointDigest: capture.previousCheckpointDigest,
    });
    return capture;
  }

  /** Appends one exact checkpoint under the same synchronous guard as other events. */
  #appendCheckpoint(
    session: SessionRecord,
    active: ActiveTurn,
    capture: CheckpointCapture,
    candidate: CheckpointCandidate,
  ): AgentEvent {
    const payload: CheckpointEvent = {
      type: "checkpoint",
      checkpointId: candidate.checkpointId,
      throughSequence: capture.throughSequence,
      summary: candidate.summary,
      sourceDigest: capture.sourceDigest,
    };
    if (candidate.data !== undefined) payload.data = candidate.data;
    const valid = parseAgentEvent(
      parseJsonText(
        JSON.stringify({
          sessionId: session.id,
          sequence: session.lastSequence + 1,
          payload,
        }),
      ) ?? null,
    );
    if (valid === undefined) throw new Error("invalid checkpoint candidate");
    const existing = session.log.find(
      (event) =>
        event.payload.type === "checkpoint" &&
        event.payload.checkpointId === candidate.checkpointId,
    );
    if (existing !== undefined) {
      if (
        existing.payload.type !== "checkpoint" ||
        !sameCheckpoint(existing.payload, payload)
      )
        throw new Error("checkpoint ID conflict");
      return existing;
    }
    const binding = this.#requireCheckpointBinding(session, active, capture);
    session.checkpointBase = {
      state: structuredClone(binding.state),
      throughSequence: capture.throughSequence,
    };
    forgetCovered(session, binding.state, capture.throughSequence);
    return this.#emit(session, payload, { sender: { kind: "agent" } });
  }

  /** Checks session incarnation and turn ownership without reading historical state. */
  #checkpointExecutionCurrent(
    session: SessionRecord,
    active: ActiveTurn,
  ): boolean {
    return (
      session.active === active &&
      !active.abort.signal.aborted &&
      this.#sessions.get(session.id) === session
    );
  }

  /** Rejects source mutation, cancellation, or an intervening checkpoint before commit. */
  #requireCheckpointBinding(
    session: SessionRecord,
    active: ActiveTurn,
    capture: CheckpointCapture,
  ) {
    const binding = this.#checkpointCaptures.get(capture);
    const previous = [...session.log]
      .reverse()
      .find((event) => event.payload.type === "checkpoint");
    const previousCheckpointDigest = previous
      ? canonicalEventSource(previous)
      : undefined;
    if (
      binding === undefined ||
      binding.throughSequence !== capture.throughSequence ||
      binding.session !== session ||
      binding.active !== active ||
      !this.#checkpointExecutionCurrent(session, active) ||
      previousCheckpointDigest !== binding.previousCheckpointDigest ||
      windowDigest(session.log, capture.throughSequence) !== binding.prefix
    )
      throw new Error("stale checkpoint capture");
    return binding;
  }

  /**
   * Shared adoption core for PUT hydration (resume: same identity) and
   * seeded creation (fork: new identity). Validates the log (durable,
   * strictly increasing), rewrites envelope sessionIds to the adopting id,
   * and rebuilds derived state — the idempotency ack table from input
   * echoes (the log IS the idempotency table) and the used-turnId set.
   * The counter is `max(lastSequence, last event)`: a caller that omitted
   * events it holds (a `thinkingEnd`, never replayed) says where it stands
   * so the roll-forward can never reuse a sequence the caller already has.
   * Returns a typed refusal Response when the log is invalid.
   */
  #adoptLog(
    id: string,
    rawEvents: AgentEvent[],
    existing: SessionRecord | undefined,
    lastSequence: number | undefined,
    prefixOmitted = false,
  ): SessionRecord | Response {
    const events = validateAdoptableLog(id, rawEvents, prefixOmitted);
    if (events instanceof Response) return events;
    const sourceEvents = rawEvents.filter(isDurable);
    const restored = this.#restoreCheckpoint(id, sourceEvents, prefixOmitted);
    if (restored instanceof Response) return restored;
    // A full seed is checked from its start. A cut seed starts from the
    // checkpoint's current scene, and its ID floor covers the scene IDs
    // the cut left out.
    const scenes = prefixOmitted
      ? sceneStateIn(events, restored.state)
      : sceneStateIn(events);
    if (scenes instanceof Response) return scenes;
    const unsupported = this.#unsupportedOpenCustomTurn(restored.tail);
    if (unsupported !== undefined) return unsupported;
    return {
      id,
      ...adoptionDefaults(existing),
      ...scenes,
      rejectionQueue: existing?.rejectionQueue,
      log: events,
      lastSequence: adoptedMark(events, lastSequence),
      commands: adoptedCommands(restored.state, restored.tail),
      usedTurnIds: adoptedTurnIds(restored.state, restored.tail),
      idFloor: restored.state.idFloor,
      pendingRejections: new Set(),
      waiting: [],
      executionLog: restored.tail,
      restorationFallback: restored.fallback,
      checkpointBase: {
        state: restored.state,
        throughSequence: restored.throughSequence,
      },
      fileBase: prefixOmitted ? (restored.state.files ?? []) : [],
      blocks: blockStateIn(
        events,
        prefixOmitted ? (restored.state.openBlocks ?? []) : [],
      ),
    };
  }

  /** Refuses recovery that would acknowledge custom work without a handler able to run it. */
  #unsupportedOpenCustomTurn(events: AgentEvent[]): Response | undefined {
    if (this.#opts.runCustomTurn !== undefined) return undefined;
    const open = findOpenWork(events, this.#isSceneCall);
    if (open.input?.type !== "custom" || open.turnId === undefined)
      return undefined;
    return protocolError(
      409,
      "hydration-insufficient",
      "an open custom turn requires a custom handler",
    );
  }

  /**
   * The roll-forward adoption policy: adoption is total over valid logs, so
   * a log ending mid-turn is resolved by moving FORWARD with ordinary
   * emitted events — never by truncating (which would un-acknowledge acked
   * commands) and never by fabricating a turnEnd. Dangling non-terminal
   * tool calls become `failed` terminals (this engine's policy; a harness
   * may instead re-execute), unclosed messages close with what the log
   * holds (their streamed deltas were transient and never became facts),
   * and the open turn then RESUMES under its original turnId — the eventual
   * turnEnd comes from real execution.
   */
  #resumeAdopted(session: SessionRecord): void {
    this.#replaySceneRejections(session);
    if (session.restorationFallback) {
      this.#emit(
        session,
        {
          type: "notice",
          kind: "checkpoint-fallback",
          level: "warning",
          message:
            "Checkpoint restoration was unavailable; session restored from full history.",
        },
        { sender: { kind: "agent" } },
      );
      session.restorationFallback = false;
    }
    const open = findOpenWork(
      session.executionLog ?? session.log,
      this.#isSceneCall,
    );
    const agent: Sender = { kind: "agent" };

    this.#closeOrphanedTurns(session, open, agent);
    if (open.turnId === undefined || open.input === undefined) return;
    this.#closeOutAdopted(session, open.turnId, agent);
    // Resume under the original turnId. A crash can land between the ack
    // and the turnStart — the prompt echo alone marks the turn as open work
    // (otherwise a rebuilt ack would replay for a turn that never runs) —
    // in which case this run legitimately emits the missing turnStart.
    session.waiting = [...open.waiting];
    this.#startTurn(session, open.input, {
      resume: open.hasTurnStart,
    });
  }

  /** Runs a scene call as the turn it started: its output carries the
   * turn's ID. */
  async #runSceneCallTurn(
    session: SessionRecord,
    input: CustomCommand,
    output: SceneOutput,
    history: readonly AgentEvent[],
  ): Promise<undefined> {
    const echo = [...history].reverse().find((event) => {
      const command = commandFromEventPayload(event.payload);
      return command?.type === "custom" && command.turnId === input.turnId;
    });
    await this.#opts.sceneCalls?.run({
      sessionId: session.id,
      commandId: echo?.commandId ?? "",
      input: structuredClone(input),
      history,
      get currentSceneId() {
        return session.currentSceneId;
      },
      setScene: output.setScene,
      custom: output.custom,
      setSceneView: output.setSceneView,
      removeScene: output.removeScene,
      newSceneId: output.newSceneId,
    });
    return undefined;
  }

  /** Whether code handles this scene input outside any turn. */
  #isSceneCall = (input: CustomCommand): boolean =>
    this.#opts.sceneCalls?.handles(input) === true;

  /** Redelivers each accepted rejection once per adoption, including checkpoint-covered input. */
  #replaySceneRejections(session: SessionRecord): void {
    const notified = new Set<string>();
    // A cut seed leaves covered rejections out of the log; the checkpoint
    // carries the ones whose callbacks had not finished.
    for (const pending of session.checkpointBase?.state.pendingRejections ??
      []) {
      notified.add(pending.commandId);
      this.#queueSceneRejection(
        session,
        pending.commandId,
        {
          type: "sceneRejected",
          sceneId: pending.sceneId,
          reason: pending.reason,
        },
        true,
      );
    }
    for (const event of session.log) {
      const command = commandFromEventPayload(event.payload);
      if (
        command?.type !== "sceneRejected" ||
        event.commandId === undefined ||
        notified.has(event.commandId)
      )
        continue;
      notified.add(event.commandId);
      this.#queueSceneRejection(session, event.commandId, command, true);
    }
  }

  /** Orphaned turnStarts — no prompt echo, no turnEnd (only a forged or
   * pathological log produces one) — cannot resume; each closes with a real
   * terminal so no turn is left open forever. */
  #closeOrphanedTurns(
    session: SessionRecord,
    open: OpenWork,
    agent: Sender,
  ): void {
    for (const orphanId of open.started) {
      if (open.ended.has(orphanId) || orphanId === open.turnId) continue;
      this.#emit(
        session,
        {
          type: "turnEnd",
          turnId: orphanId,
          stopReason: "error",
          error: {
            code: "unresumable-turn",
            message: "open turn has no prompt echo in the adopted log",
          },
        },
        { sender: agent },
      );
    }
  }

  /** Closes out the adopted open turn's dangling work with ordinary emitted
   * events: non-terminal tool calls become failed terminals, unclosed
   * messages close empty (their streamed deltas were transient and never
   * became facts). */
  #closeOutAdopted(
    session: SessionRecord,
    turnId: string,
    agent: Sender,
  ): void {
    const scan = scanAdoptedTurn(session.executionLog ?? session.log, turnId);
    const TERMINAL = new Set(["completed", "failed", "cancelled"]);
    for (const [toolCallId, info] of scan.tools) {
      // A blocked call is settled: no toolCall event may follow its block.
      if (TERMINAL.has(info.status) || scan.blockedCalls.has(toolCallId))
        continue;
      const event: ToolCallEvent = {
        type: "toolCall",
        turnId,
        toolCallId,
        toolName: info.toolName,
        status: "failed",
        isError: true,
      };
      if (info.input !== undefined) event.input = info.input;
      this.#emit(session, event, { sender: agent });
    }
    for (const messageId of scan.startedMessages) {
      if (scan.endedMessages.has(messageId)) continue;
      this.#emit(
        session,
        { type: "messageEnd", turnId, messageId, content: [] },
        { sender: agent },
      );
    }
  }

  #closeSession(id: string): Response {
    const session = this.#sessions.get(id);
    if (session) {
      session.active?.abort.abort(new Error("session closed"));
      for (const sub of session.subscribers) sub.close();
      this.#sessions.delete(id);
      this.#claimed.delete(id);
      try {
        this.#opts.onSessionClosed?.(id);
      } catch (error) {
        console.error(
          `portal: session ${id}: onSessionClosed failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    // Idempotent: closing a closed or unknown session succeeds.
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  #state(session: SessionRecord): SessionState {
    return {
      sessionId: session.id,
      hydration: this.#opts.hydration ?? "events",
      lastSequence: session.lastSequence,
      isStreaming: session.active !== undefined,
      createdAt: session.createdAt,
    };
  }

  // -------------------------------------------------------------------------
  // Subscription
  // -------------------------------------------------------------------------

  /**
   * Opens one event subscription (Portal.md, "Subscription and replay").
   *
   * Replay is pulled, not pushed: `pull` writes retained events only while
   * the stream wants more bytes, so a slow or stalled reader holds about one
   * high-water mark of encoded history, not the whole log. Durable events
   * committed during replay land in `session.log` and are reached by the same
   * walk. The walk attaches the live subscriber in the same synchronous step
   * that finds the end of the log, so the handoff stays atomic (spec step 6).
   *
   * Live events are pushed. A subscriber whose queue already holds more than
   * `maxQueuedEventBytes` is closed instead of growing the queue. The client
   * then resumes from its last durable sequence, as after any disconnect.
   */
  #subscribe(id: string, request: Request, url: URL): Response {
    const session = this.#sessions.get(id);
    if (!session)
      return protocolError(404, "session-not-found", `unknown session ${id}`);

    const cursor = parseCursor(session, request, url);
    if (cursor instanceof Response) return cursor;

    const retryHint = this.#opts.retryHintMs ?? 1000;
    const heartbeatMs = this.#opts.heartbeatMs ?? 5000;
    const maxQueued =
      this.#opts.maxQueuedEventBytes ?? SUBSCRIBER_QUEUE_MAX_BYTES;
    const encoder = new TextEncoder();
    let subscriber: Subscriber | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let closed = false;
    // Index of the next `session.log` entry to replay; undefined once live.
    let replayFrom: number | undefined = cursor.explicit ? 0 : undefined;
    let pullReplay: (() => void) | undefined;

    const teardown = (): void => {
      closed = true;
      if (heartbeat !== undefined) clearInterval(heartbeat);
      heartbeat = undefined;
      if (subscriber) session.subscribers.delete(subscriber);
    };

    const stream = new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          const write = (text: string): void => {
            if (closed) return;
            try {
              controller.enqueue(encoder.encode(text));
            } catch {
              // Stream closed by the peer — stop heartbeating into the void.
              teardown();
            }
          };
          const close = (): void => {
            teardown();
            try {
              controller.close();
            } catch {
              // already closed
            }
          };
          const queued = (): number =>
            SUBSCRIBER_HIGH_WATER_BYTES - (controller.desiredSize ?? 0);
          subscriber = {
            write: (text) => {
              // A replaying subscriber holds a place in the limit but takes
              // no live frame: the replay walk reaches every logged event.
              if (replayFrom !== undefined) return;
              if (queued() > maxQueued) close();
              else write(text);
            },
            close,
          };
          // Join the open set now, replaying or not, so the limit counts it.
          // At the limit the oldest subscription ends first (Set order).
          const limit =
            this.#opts.maxSubscriptionsPerSession ??
            MAX_SUBSCRIPTIONS_PER_SESSION;
          while (limit > 0 && session.subscribers.size >= limit) {
            const oldest = session.subscribers.values().next().value;
            if (oldest === undefined) break;
            oldest.close();
          }
          session.subscribers.add(subscriber);
          pullReplay = () => {
            replayFrom = this.#pullReplay(
              session,
              cursor,
              replayFrom,
              write,
              () => (controller.desiredSize ?? 0) > 0,
            );
            if (replayFrom !== undefined || closed) return;
            // Replay reached the end of the log: attach in this same step.
            if (this.#sessions.get(id) !== session) close();
            else this.#writeCatchUp(session, write);
          };
          request.signal.addEventListener("abort", close);
          write(`retry: ${retryHint}\n\n`);
          if (heartbeatMs > 0) {
            heartbeat = setInterval(() => write(": hb\n\n"), heartbeatMs);
          }
          if (replayFrom === undefined) {
            // Fresh subscribe: snapshot, catch-up and attach at once.
            write(
              serializeSseFrame({
                data: JSON.stringify(this.#snapshotEvent(session)),
              }),
            );
            this.#writeCatchUp(session, write);
          }
        },
        pull: () => {
          if (replayFrom !== undefined) pullReplay?.();
        },
        cancel: () => teardown(),
      },
      new ByteLengthQueuingStrategy({
        highWaterMark: SUBSCRIBER_HIGH_WATER_BYTES,
      }),
    );

    const headers = {
      "content-type": "text/event-stream",
      "cache-control": "no-store, no-transform",
      vary: "accept-encoding",
      ...CORS_HEADERS,
    };
    const compress = this.#opts.compressEvents;
    if (compress === undefined || !acceptsGzip(request))
      return new Response(stream, { status: 200, headers });
    return new Response(compress(stream), {
      status: 200,
      headers: { ...headers, "content-encoding": "gzip" },
    });
  }

  #snapshotEvent(session: SessionRecord): AgentEvent {
    return {
      sessionId: session.id,
      createdAt: nowIso(),
      payload: { type: "sessionState", state: this.#state(session) },
    };
  }

  /**
   * Writes retained durable events after the cursor, starting at log index
   * `from`, while `wantsMore` is true. Returns the next index to write, or
   * undefined when the walk reached the end of the log.
   *
   * Only an EXPLICIT cursor replays — including an explicit 0, meaning
   * "resume from before the first event". A fresh subscribe (no cursor)
   * gets the state snapshot instead. Without the explicit-0 arm, a relay
   * attaching just after a turn started would silently miss the events
   * already emitted: 0 read as "fresh" skips them on the wire, and
   * cursor-based dedupe then drops them from every later replay.
   */
  #pullReplay(
    session: SessionRecord,
    cursor: SubscribeCursor,
    from: number | undefined,
    write: (text: string) => void,
    wantsMore: () => boolean,
  ): number | undefined {
    if (from === undefined) return undefined;
    let index = from;
    while (index < session.log.length) {
      if (!wantsMore()) return index;
      const event = session.log[index];
      index += 1;
      if (
        event !== undefined &&
        isDurable(event) &&
        event.sequence > cursor.cursor
      ) {
        write(
          serializeSseFrame({
            id: String(event.sequence),
            data: JSON.stringify(event),
          }),
        );
      }
    }
    return undefined;
  }

  /** Mid-turn catch-up: partial message buffers so transient deltas from
   * before this attach are recoverable without delta replay. */
  #writeCatchUp(session: SessionRecord, write: (text: string) => void): void {
    const active = session.active;
    if (!active) return;
    const messages: {
      messageId: string;
      contentIndex: number;
      text: string;
    }[] = [];
    for (const [messageId, parts] of active.buffers) {
      for (const [contentIndex, text] of parts) {
        messages.push({ messageId, contentIndex, text });
      }
    }
    const catchUp: AgentEvent = {
      sessionId: session.id,
      payload: { type: "catchUp", turnId: active.turnId, messages },
    };
    write(serializeSseFrame({ data: JSON.stringify(catchUp) }));
  }

  // -------------------------------------------------------------------------
  // Event emission
  // -------------------------------------------------------------------------

  #emit(
    session: SessionRecord,
    payload: EventPayload,
    opts: {
      transient?: boolean;
      sender?: Sender;
      correlationId?: string;
      commandId?: string;
    } = {},
  ): AgentEvent {
    const event: AgentEvent = {
      sessionId: session.id,
      createdAt: nowIso(),
      payload,
    };
    if (opts.sender) event.sender = opts.sender;
    if (opts.correlationId !== undefined)
      event.correlationId = opts.correlationId;
    if (opts.commandId !== undefined) event.commandId = opts.commandId;
    if (!opts.transient) {
      event.sequence = session.lastSequence + 1;
      // Before the event takes its place in the log: a client that cannot read
      // one durable event cannot read past it.
      if (!isEmittable(event)) throw new InvalidEventError(payload.type);
      session.lastSequence = event.sequence;
      session.log.push(event);
      applyBlockEvent(session.blocks, payload);
    }
    const frame = { data: JSON.stringify(event) };
    if (isDurable(event)) {
      const wire = serializeSseFrame({
        ...frame,
        id: String(event.sequence),
      });
      for (const sub of session.subscribers) sub.write(wire);
      return event;
    }
    const wire = serializeSseFrame(frame);
    for (const sub of session.subscribers) sub.write(wire);
    return event;
  }

  // -------------------------------------------------------------------------
  // Commands
  // -------------------------------------------------------------------------

  async #command(id: string, request: Request): Promise<Response> {
    const session = this.#sessions.get(id);
    if (!session)
      return protocolError(404, "session-not-found", `unknown session ${id}`);

    const command = await parseCommandRequest(request);
    if (command instanceof Response) return command;
    const payload = command.payload;

    // Idempotency: same id + same digest replays the ack; different digest
    // conflicts. Recorded before side effects are observable to a retry.
    const digest = commandDigest(payload);
    const replayed = replayOrConflict(session, command.commandId, digest);
    if (replayed) return replayed;
    if (
      command.expiresAt !== undefined &&
      Date.parse(command.expiresAt) <= Date.now()
    ) {
      return protocolError(
        409,
        "command-expired",
        `command ${command.commandId} reached the server after its acceptance deadline`,
      );
    }
    const floorRefusal = idFloorRefusal(session, command.commandId, payload);
    if (floorRefusal) return floorRefusal;

    let lookup: AddFileLookup | undefined;
    if (payload.type === "addFile" && this.#opts.files !== undefined) {
      lookup = await this.#pendingUpload(session, payload);
      // Another command may have been accepted while the store answered.
      if (this.#sessions.get(id) !== session)
        return protocolError(404, "session-not-found", `unknown session ${id}`);
      const again = replayOrConflict(session, command.commandId, digest);
      if (again) return again;
    }
    const refusal = this.#dispatch(session, command, payload, lookup);
    if (refusal instanceof Response) return refusal;
    session.commands.set(command.commandId, { digest, ack: refusal });
    return json(200, refusal);
  }

  /** Returns the durable acceptance ack for one exact command id. A null ID
   * is a segment that did not percent-decode. */
  #commandStatus(
    id: string,
    commandId: string | null,
    request: Request,
  ): Response {
    if (request.method !== "GET") {
      return protocolError(405, "invalid-request", "method not allowed");
    }
    const session = this.#sessions.get(id);
    if (!session) {
      return protocolError(404, "session-not-found", `unknown session ${id}`);
    }
    if (commandId === null) {
      // A segment that does not decode to UTF-8 names no command a client
      // could have sent (Portal.md, "Command status").
      return protocolError(404, "command-not-found", "command not found");
    }
    const command = session.commands.get(commandId);
    if (
      !command &&
      checkIdAgainstFloor(commandId, session.idFloor, Date.now()) ===
        "below-floor"
    ) {
      // A checkpoint may cover it: the engine no longer knows whether it was
      // accepted, so it does not answer "not found".
      return protocolError(
        409,
        "command-expired",
        `command ${commandId} is at or below the session's ID floor; a checkpoint covers it`,
        idClock(Date.now(), session.idFloor),
      );
    }
    if (!command) {
      return protocolError(
        404,
        "command-not-found",
        `unknown command ${commandId}`,
      );
    }
    return json(200, command.ack);
  }

  /** The pending upload an `addFile` names: the record of this session at
   * the path, with the same `sha256`, whose bytes are stored, and that no
   * accepted `addFile` has claimed. */
  async #pendingUpload(
    session: SessionRecord,
    payload: AddFileCommand,
  ): Promise<AddFileLookup> {
    const store = this.#fileStore();
    const upload = await store.upload(session.id, payload.path);
    if (upload === undefined || upload.sha256 !== payload.sha256) return {};
    if (!(await store.has(session.id, upload.sha256))) return {};
    return { upload };
  }

  /** Routes one command to its applier. Returns the ack, or a refusal. */
  #dispatch(
    session: SessionRecord,
    command: CommandRequest,
    payload: CommandPayload,
    lookup?: AddFileLookup,
  ): CommandAck | Response {
    const sender: Sender = command.sender ?? { kind: "user" };
    const content =
      payload.type === "prompt" ||
      payload.type === "steer" ||
      payload.type === "respond"
        ? payload.content
        : undefined;
    const broken = this.#brokenAttachment(session, content ?? []);
    if (broken !== undefined)
      return protocolError(
        400,
        "invalid-command",
        `${broken} does not resolve to a session file`,
      );
    switch (payload.type) {
      case "prompt":
        return this.#applyPrompt(session, command, payload, sender);
      case "cancel":
        return this.#applyCancel(session, command, payload, sender);
      case "steer":
        return this.#applySteer(session, command, payload, sender);
      case "respond":
        return this.#applyRespond(session, command, payload, sender);
      case "custom":
        return this.#applyCustom(session, command, payload);
      case "sceneRejected":
        return this.#applySceneRejected(session, command, payload, sender);
      case "addFile":
        return this.#applyAddFile(
          session,
          command,
          payload,
          sender,
          lookup?.upload,
        );
      case "removeFile":
        return this.#applyRemoveFile(session, command, payload, sender);
      case "recheck":
        return this.#applyRecheck(session, command, payload, sender);
      default:
        return protocolError(400, "invalid-command", "unknown command type");
    }
  }

  /** One `waitForRecheck`: resolves `true` on a `recheck` for the block,
   * `false` after `ms` or when `signal` aborts. The waiter is removed either
   * way, so a turn that waits many times leaves nothing behind. */
  #waitForRecheck(
    sessionId: string,
    blockId: string,
    ms: number,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    let byBlock = this.#recheckWaits.get(sessionId);
    if (byBlock === undefined) {
      byBlock = new Map();
      this.#recheckWaits.set(sessionId, byBlock);
    }
    let waits = byBlock.get(blockId);
    if (waits === undefined) {
      waits = new Set();
      byBlock.set(blockId, waits);
    }
    const set = waits;
    const sessionWaits = byBlock;
    return new Promise((resolve) => {
      const finish = (rechecked: boolean) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        set.delete(wake);
        if (set.size === 0) sessionWaits.delete(blockId);
        if (sessionWaits.size === 0) this.#recheckWaits.delete(sessionId);
        resolve(rechecked);
      };
      const wake = () => finish(true);
      const onAbort = () => finish(false);
      const timer = setTimeout(() => finish(false), ms);
      set.add(wake);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** Accepts `recheck` for an open block: the echo, then the `onRecheck`
   * hook in the background. A block that is not open is `unknown-block`. */
  #applyRecheck(
    session: SessionRecord,
    command: CommandRequest,
    payload: RecheckCommand,
    sender: Sender,
  ): CommandAck | Response {
    const block = session.blocks.open.get(payload.blockId);
    if (block === undefined)
      return protocolError(
        409,
        "unknown-block",
        `no open block ${payload.blockId}`,
      );
    const echo = this.#emit(
      session,
      { type: "echoCommand", command: payload },
      { commandId: command.commandId, sender },
    );
    const waits = this.#recheckWaits.get(session.id)?.get(payload.blockId);
    for (const wake of [...(waits ?? [])]) wake();
    const handler = this.#opts.onRecheck;
    if (handler !== undefined) {
      const context: RecheckContext = {
        sessionId: session.id,
        commandId: command.commandId,
        block: structuredClone(block),
      };
      void (async () => {
        try {
          await handler(context);
        } catch (error) {
          console.error(
            `portal: session ${session.id}: onRecheck failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      })();
    }
    return { commandId: command.commandId, sequence: echo.sequence ?? 0 };
  }

  /** Accepts `addFile` for a pending upload of this session: the echo, then
   * its `fileAdded` (sender user) directly after it, with the size and type
   * of the upload. The upload stops being pending: its record is claimed at
   * once, so a second `addFile` is refused, and then deleted. */
  #applyAddFile(
    session: SessionRecord,
    command: CommandRequest,
    payload: AddFileCommand,
    sender: Sender,
    upload: UploadedFile | undefined,
  ): CommandAck | Response {
    const store = this.#opts.files?.store;
    const limits = this.#fileLimits();
    if (store === undefined || limits === undefined)
      return protocolError(400, "invalid-command", "this agent has no files");
    const claimed = this.#claimedUploads(session.id);
    // An upload path that holds a current file was added already: the
    // upload route never reserves such a path.
    if (
      upload === undefined ||
      claimed.get(upload.path) === upload.sha256 ||
      this.#liveVersions(session, upload.path).length > 0
    )
      return protocolError(
        409,
        "upload-not-found",
        `the session has no pending upload ${payload.path} with that sha256`,
      );
    if (currentTotalBytes(session) + upload.size > limits.maxTotalBytes)
      return protocolError(
        413,
        "file-quota-exceeded",
        `the session's files are at most ${limits.maxTotalBytes} bytes`,
      );
    claimed.set(upload.path, upload.sha256);
    const echo = this.#emit(
      session,
      { type: "echoCommand", command: payload },
      { commandId: command.commandId, sender },
    );
    this.#emit(
      session,
      {
        type: "fileAdded",
        path: upload.path,
        sha256: upload.sha256,
        size: upload.size,
        mimeType: upload.mimeType,
      },
      { sender: { kind: "user" } },
    );
    // The path stays claimed after the record is gone (see `#claimed`).
    void store.deleteUpload(session.id, upload.path).catch(() => undefined);
    return { commandId: command.commandId, sequence: echo.sequence ?? 0 };
  }

  /** The upload paths of a session that an accepted `addFile` claimed and
   * that no new upload has reserved since, each with its `sha256`. */
  #claimedUploads(sessionId: string): Map<string, string> {
    let claimed = this.#claimed.get(sessionId);
    if (claimed === undefined) {
      claimed = new Map();
      this.#claimed.set(sessionId, claimed);
    }
    return claimed;
  }

  /** Accepts `removeFile` for a current upload: the echo, then its
   * `fileRemoved` (sender user), then deletes the bytes that nothing else
   * names, in the background. */
  #applyRemoveFile(
    session: SessionRecord,
    command: CommandRequest,
    payload: RemoveFileCommand,
    sender: Sender,
  ): CommandAck | Response {
    if (this.#opts.files === undefined)
      return protocolError(400, "invalid-command", "this agent has no files");
    const live = this.#liveVersions(session, payload.path);
    if (live.length === 0)
      return protocolError(
        409,
        "file-missing",
        `${payload.path} has no current file`,
      );
    const echo = this.#emit(
      session,
      { type: "echoCommand", command: payload },
      { commandId: command.commandId, sender },
    );
    this.#emit(
      session,
      { type: "fileRemoved", path: payload.path },
      { sender: { kind: "user" } },
    );
    void this.#deleteUnnamedBytes(session, live);
    return { commandId: command.commandId, sequence: echo.sequence ?? 0 };
  }

  /** Accepts one scene-bound turn only after all admission checks have passed. */
  #applyCustom(
    session: SessionRecord,
    command: CommandRequest,
    payload: CustomCommand,
  ): CommandAck | Response {
    const call = this.#isSceneCall(payload);
    if (!call && this.#opts.runCustomTurn === undefined)
      return protocolError(
        400,
        "invalid-command",
        "this harness has no custom turn handler",
      );
    if (session.currentSceneId !== payload.sceneId)
      return protocolError(
        409,
        "scene-not-active",
        "scene binding is not current",
      );
    if (session.usedTurnIds.has(payload.turnId))
      return protocolError(400, "invalid-command", "turnId was already used");
    const sender: Sender = { ...command.sender, kind: "scene" };
    const tooLarge = this.#echoTooLarge(session, command, payload, sender);
    if (tooLarge) return tooLarge;
    session.usedTurnIds.add(payload.turnId);
    const echo = this.#emit(
      session,
      { type: "echoCommand", command: payload },
      { commandId: command.commandId, sender },
    );
    // Departs from Portal.md: during a turn, a scene call runs at once
    // outside any turn, and other input waits for the turn instead of a 409.
    // An idle scene call is a short turn of its own, so a host that waits
    // for each input's turnEnd sees one.
    if (call && session.active !== undefined)
      this.#queueSceneCall(session, command.commandId, payload);
    else if (session.active !== undefined) session.waiting.push(payload);
    else this.#startTurn(session, payload);
    return { commandId: command.commandId, sequence: echo.sequence ?? 0 };
  }

  /** Runs scene calls one at a time, outside any turn and without holding
   * up admission or the active turn. */
  #queueSceneCall(
    session: SessionRecord,
    commandId: string,
    input: CustomCommand,
  ): void {
    const handler = this.#opts.sceneCalls;
    if (handler === undefined) return;
    const history = structuredClone(session.log);
    session.sceneCallQueue = (session.sceneCallQueue ?? Promise.resolve()).then(
      async () => {
        if (this.#sessions.get(session.id) !== session) return;
        const context: SceneCallContext = {
          sessionId: session.id,
          commandId,
          input: structuredClone(input),
          history,
          get currentSceneId() {
            return session.currentSceneId;
          },
          ...this.#sceneHelpers(session, () => {}),
        };
        try {
          await handler.run(context);
        } catch (error) {
          if (this.#sessions.get(session.id) === session)
            this.#emit(
              session,
              {
                type: "notice",
                kind: "scene-call-failed",
                level: "error",
                message: `The agent could not handle the scene input ${input.name}: ${error instanceof Error ? error.message : String(error)}`,
              },
              { sender: { kind: "agent" } },
            );
        }
      },
    );
  }

  /**
   * The echo of a scene command carries the envelope the command did not:
   * the session id, the sequence, the time, the sender and the wrapper. A
   * command at the wire bound would echo past it, and every reader of the
   * log would then refuse the session. The echo is measured before the
   * command is accepted, as it will be emitted, so a command whose echo does
   * not fit is refused and nothing enters the log.
   */
  #echoTooLarge(
    session: SessionRecord,
    command: CommandRequest,
    payload: CommandPayload,
    sender: Sender,
  ): Response | null {
    const echo: AgentEvent = {
      sessionId: session.id,
      createdAt: nowIso(),
      sequence: session.lastSequence + 1,
      commandId: command.commandId,
      sender,
      payload: { type: "echoCommand", command: payload },
    };
    if (validSceneWireBytes(echo)) return null;
    return protocolError(
      413,
      "invalid-command",
      `the command's echo would be larger than ${SCENE_EVENT_MAX_WIRE_BYTES} bytes`,
    );
  }

  /** Records a local decline before notifying the harness, including during another turn. */
  #applySceneRejected(
    session: SessionRecord,
    command: CommandRequest,
    payload: SceneRejectedCommand,
    sender: Sender,
  ): CommandAck | Response {
    // An ID at or below the floor may be a covered installation that the
    // engine no longer lists, so it counts as offered (Portal.md,
    // "Time-ordered IDs").
    if (
      !session.usedSceneIds.has(payload.sceneId) &&
      checkIdAgainstFloor(payload.sceneId, session.idFloor) !== "below-floor"
    )
      return protocolError(
        409,
        "scene-not-active",
        "scene was never offered in this session",
      );
    const tooLarge = this.#echoTooLarge(session, command, payload, sender);
    if (tooLarge) return tooLarge;
    const echo = this.#emit(
      session,
      { type: "echoCommand", command: payload },
      { commandId: command.commandId, sender },
    );
    this.#queueSceneRejection(session, command.commandId, payload, false);
    return { commandId: command.commandId, sequence: echo.sequence ?? 0 };
  }

  /** Serializes notifications without holding up command admission or active turn writes. */
  #queueSceneRejection(
    session: SessionRecord,
    commandId: string,
    input: SceneRejectedCommand,
    replayed: boolean,
  ): void {
    const handler = this.#opts.onSceneRejected;
    if (handler === undefined) return;
    const history = structuredClone(session.log);
    session.pendingRejections.add(commandId);
    session.rejectionQueue = (session.rejectionQueue ?? Promise.resolve()).then(
      async () => {
        if (this.#sessions.get(session.id) !== session) return;
        let active = true;
        const context: SceneRejectedContext = {
          sessionId: session.id,
          commandId,
          input: structuredClone(input),
          history,
          replayed,
          get currentSceneId() {
            return session.currentSceneId;
          },
          ...this.#sceneHelpers(session, () => {
            if (!active)
              throw new PortalError(
                409,
                "invalid-command",
                "rejection notification is no longer active",
              );
          }),
        };
        try {
          await handler(context);
        } catch {
          if (this.#sessions.get(session.id) === session)
            this.#emit(
              session,
              {
                type: "notice",
                kind: "scene-rejection-handler-failed",
                level: "error",
                message: "The harness could not process a scene rejection.",
              },
              { sender: { kind: "agent" } },
            );
        } finally {
          active = false;
          session.pendingRejections.delete(commandId);
        }
      },
    );
  }

  #applyPrompt(
    session: SessionRecord,
    command: CommandRequest,
    payload: PromptCommand,
    sender: Sender,
  ): CommandAck | Response {
    if (session.active) {
      return protocolError(409, "turn-in-progress", "a turn is already active");
    }
    if (payload.turnId.length === 0) {
      return protocolError(400, "invalid-command", "prompt.turnId is required");
    }
    if (session.usedTurnIds.has(payload.turnId)) {
      return protocolError(
        400,
        "invalid-command",
        `turnId ${payload.turnId} was already used in this session`,
      );
    }
    if (!Array.isArray(payload.content) || payload.content.length === 0) {
      return protocolError(
        400,
        "invalid-command",
        "prompt.content must be non-empty",
      );
    }
    session.usedTurnIds.add(payload.turnId);
    const echo = this.#emit(
      session,
      { type: "echoCommand", command: payload },
      {
        sender,
        commandId: command.commandId,
      },
    );
    this.#startTurn(session, payload);
    return { commandId: command.commandId, sequence: echo.sequence ?? 0 };
  }

  #applyCancel(
    session: SessionRecord,
    command: CommandRequest,
    payload: CancelCommand,
    sender: Sender,
  ): CommandAck | Response {
    const active = session.active;
    if (!active || active.turnId !== payload.turnId) {
      return protocolError(
        409,
        "turn-not-active",
        "no matching active turn to cancel",
      );
    }
    const echo = this.#emit(
      session,
      { type: "echoCommand", command: payload },
      {
        sender,
        commandId: command.commandId,
      },
    );
    active.abort.abort(new Error("cancelled by client"));
    return { commandId: command.commandId, sequence: echo.sequence ?? 0 };
  }

  #applySteer(
    session: SessionRecord,
    command: CommandRequest,
    payload: SteerCommand,
    sender: Sender,
  ): CommandAck | Response {
    const active = session.active;
    if (!active || active.turnId !== payload.turnId) {
      return protocolError(
        409,
        "turn-not-active",
        "no matching active turn to steer",
      );
    }
    if (!Array.isArray(payload.content) || payload.content.length === 0) {
      return protocolError(
        400,
        "invalid-command",
        "steer.content must be non-empty",
      );
    }
    const echo = this.#emit(
      session,
      { type: "echoCommand", command: payload },
      {
        sender,
        commandId: command.commandId,
      },
    );
    active.steerQueue.push(payload.content);
    return { commandId: command.commandId, sequence: echo.sequence ?? 0 };
  }

  #applyRespond(
    session: SessionRecord,
    command: CommandRequest,
    payload: RespondCommand,
    sender: Sender,
  ): CommandAck | Response {
    const active = session.active;
    const resolver = active?.pendingRequests.get(payload.correlationId);
    if (!active || !resolver) {
      return protocolError(
        409,
        "unknown-correlation",
        `no pending request for correlationId ${payload.correlationId}`,
      );
    }
    const echo = this.#emit(
      session,
      { type: "echoCommand", command: payload },
      {
        sender,
        correlationId: payload.correlationId,
        commandId: command.commandId,
      },
    );
    active.pendingRequests.delete(payload.correlationId);
    const answer: RequestAnswer = {};
    if (payload.content !== undefined) answer.content = payload.content;
    if (payload.decision !== undefined) answer.decision = payload.decision;
    resolver(answer);
    return { commandId: command.commandId, sequence: echo.sequence ?? 0 };
  }

  // -------------------------------------------------------------------------
  // Turn execution
  // -------------------------------------------------------------------------

  #startTurn(
    session: SessionRecord,
    input: PromptCommand | CustomCommand,
    opts: { resume?: boolean } = {},
  ): void {
    const turnId = input.turnId;
    const active: ActiveTurn = {
      turnId,
      abort: new AbortController(),
      steerQueue: [],
      pendingRequests: new Map(),
      buffers: new Map(),
      thinking: new Map(),
      openMessages: new Set(),
      openToolCalls: new Map(),
    };
    session.active = active;
    const history = structuredClone(session.log);
    const agent: Sender = { kind: "agent" };

    // A resumed turn already has its turnStart in the adopted log — exactly
    // one turnStart per turnId, even across a crash or fork.
    if (!opts.resume) {
      this.#emit(session, { type: "turnStart", turnId }, { sender: agent });
    }

    const output = this.#turnContext(session, active, history);
    const ctx =
      input.type === "prompt"
        ? { ...output, prompt: structuredClone(input.content) }
        : { ...output, input: structuredClone(input) };

    // A scene call that started a turn of its own (the agent was idle) runs
    // its handler, not the custom turn handler.
    const call =
      input.type === "custom" && this.#isSceneCall(input)
        ? () => this.#runSceneCallTurn(session, input, ctx, history)
        : undefined;

    void (async () => {
      const outcome = await this.#runBrain(session, ctx, active, call);
      // The session may have been rehydrated/closed out from under this turn.
      if (
        session.active !== active ||
        this.#sessions.get(session.id) !== session
      )
        return;
      this.#closeOutOpenWork(session, active, turnId, outcome.stopReason);
      session.active = undefined;
      const turnEnd: TurnEndEvent = {
        type: "turnEnd",
        turnId,
        stopReason: outcome.stopReason,
      };
      if (outcome.usage !== undefined) turnEnd.usage = outcome.usage;
      if (outcome.error !== undefined) turnEnd.error = outcome.error;
      if (outcome.artifacts !== undefined)
        turnEnd.artifacts = outcome.artifacts;
      this.#emit(
        session,
        isEmittable({ sessionId: session.id, sequence: 1, payload: turnEnd })
          ? turnEnd
          : {
              type: "turnEnd",
              turnId,
              stopReason: "error",
              error: {
                code: "turn-failed",
                message: "the agent returned an invalid turn result",
              },
            },
        { sender: agent },
      );
      const next = session.waiting.shift();
      if (next !== undefined) this.#startTurn(session, next);
    })();
  }

  /** Runs the brain and reduces its result/failure/cancellation into the
   * terminal turn outcome. Never throws. */
  async #runBrain(
    session: SessionRecord,
    ctx: TurnContext | CustomTurnContext,
    active: ActiveTurn,
    call?: () => Promise<undefined>,
  ): Promise<TurnOutcome> {
    try {
      const result =
        (await (call !== undefined
          ? call()
          : "input" in ctx
            ? this.#opts.runCustomTurn?.(ctx)
            : this.#opts.runTurn(ctx))) ?? {};
      return brainSuccess(
        result,
        active.abort.signal.aborted,
        endsWithBlockedCall(session.blocks, active.turnId),
      );
    } catch (err) {
      // The tokens a failed brain spent still count, cancelled or not.
      const usage = err instanceof TurnFailedError ? err.usage : undefined;
      const outcome: TurnOutcome = active.abort.signal.aborted
        ? { stopReason: "cancelled" }
        : {
            stopReason: "error",
            error: {
              code: "turn-failed",
              message: err instanceof Error ? err.message : String(err),
            },
          };
      if (usage !== undefined) outcome.usage = usage;
      return outcome;
    }
  }

  /**
   * Closes out work the brain left open so lifecycle invariants hold on
   * every termination path: non-terminal tool calls become
   * `cancelled`/`failed` terminals (a dangling call replayed into fresh
   * context would be an unanswerable question), and open messages close
   * with their accumulated text. Ordinary emitted events, like all recovery.
   */
  #closeOutOpenWork(
    session: SessionRecord,
    active: ActiveTurn,
    turnId: string,
    stopReason: StopReason,
  ): void {
    const agent: Sender = { kind: "agent" };
    const toolTerminal = stopReason === "cancelled" ? "cancelled" : "failed";
    for (const [toolCallId, info] of active.openToolCalls) {
      active.openToolCalls.delete(toolCallId);
      const event: ToolCallEvent = {
        type: "toolCall",
        turnId,
        toolCallId,
        toolName: info.toolName,
        status: toolTerminal,
        input: info.input,
      };
      if (toolTerminal === "failed") event.isError = true;
      this.#emit(session, event, { sender: agent });
    }
    for (const messageId of active.openMessages) {
      const { text, thinking } = takeMessageBuffers(active, messageId);
      active.openMessages.delete(messageId);
      if (thinking.length > 0) {
        this.#emit(
          session,
          { type: "thinkingEnd", turnId, messageId, text: thinking },
          { sender: agent },
        );
      }
      this.#emit(
        session,
        {
          type: "messageEnd",
          turnId,
          messageId,
          content: text.length > 0 ? [{ type: "text", text }] : [],
        },
        { sender: agent },
      );
    }
    for (const [correlationId] of active.pendingRequests) {
      active.pendingRequests.delete(correlationId);
    }
  }

  #turnContext(
    session: SessionRecord,
    active: ActiveTurn,
    history: AgentEvent[],
  ): TurnOutputContext {
    const agent: Sender = { kind: "agent" };
    const emit = (
      payload: EventPayload,
      opts: { transient?: boolean; correlationId?: string } = {},
    ): AgentEvent => {
      if (
        session.active !== active ||
        this.#sessions.get(session.id) !== session
      ) {
        throw new Error("turn is no longer active");
      }
      return this.#emit(session, payload, { ...opts, sender: agent });
    };

    // Elicitation primitive: emit a request event and suspend until a matching
    // respond arrives (or the turn is cancelled).
    const request = (
      kind: string,
      payload?: JsonObject,
    ): Promise<RequestAnswer> => {
      const correlationId = newTimeOrderedId();
      const event: RequestEvent = {
        type: "request",
        turnId: active.turnId,
        kind,
      };
      if (payload !== undefined) event.payload = payload;
      emit(event, { correlationId });
      return new Promise<RequestAnswer>((resolve, reject) => {
        active.pendingRequests.set(correlationId, resolve);
        active.abort.signal.addEventListener("abort", () => {
          if (active.pendingRequests.delete(correlationId)) {
            reject(active.abort.signal.reason ?? new Error("turn cancelled"));
          }
        });
      });
    };

    return {
      sessionId: session.id,
      turnId: active.turnId,
      signal: active.abort.signal,
      history,
      fileBase: session.fileBase,
      ...this.#sceneHelpers(
        session,
        () => {
          if (session.active !== active)
            throw new PortalError(
              409,
              "turn-not-active",
              "turn is no longer active",
            );
        },
        active.turnId,
      ),
      captureCheckpoint: (throughSequence) =>
        this.#captureCheckpoint(session, active, throughSequence),
      appendCheckpoint: (capture, candidate) =>
        this.#appendCheckpoint(session, active, capture, candidate),
      message: (): MessageHandle => {
        const messageId = newTimeOrderedId();
        active.openMessages.add(messageId);
        active.buffers.set(messageId, new Map());
        emit({ type: "messageStart", turnId: active.turnId, messageId });
        return {
          messageId,
          text: (delta: string) => {
            const parts = active.buffers.get(messageId);
            if (parts) parts.set(0, (parts.get(0) ?? "") + delta);
            emit(
              {
                type: "textDelta",
                turnId: active.turnId,
                messageId,
                contentIndex: 0,
                text: delta,
              },
              { transient: true },
            );
          },
          thinking: (delta: string) => {
            if (active.openMessages.has(messageId)) {
              active.thinking.set(
                messageId,
                (active.thinking.get(messageId) ?? "") + delta,
              );
            }
            emit(
              {
                type: "thinkingDelta",
                turnId: active.turnId,
                messageId,
                text: delta,
              },
              { transient: true },
            );
          },
          end: (content?: ContentBlock[]) => {
            if (!active.openMessages.has(messageId)) return;
            this.#assertAttachments(session, content);
            // Before the streamed text is taken: a message refused here stays
            // open, and the end of the turn closes it with that text.
            if (
              content !== undefined &&
              !isEmittable({
                sessionId: session.id,
                sequence: 1,
                payload: {
                  type: "messageEnd",
                  turnId: active.turnId,
                  messageId,
                  content,
                },
              })
            )
              throw new InvalidEventError("messageEnd");
            active.openMessages.delete(messageId);
            const { text, thinking } = takeMessageBuffers(active, messageId);
            if (thinking.length > 0) {
              emit({
                type: "thinkingEnd",
                turnId: active.turnId,
                messageId,
                text: thinking,
              });
            }
            emit({
              type: "messageEnd",
              turnId: active.turnId,
              messageId,
              content:
                content ?? (text.length > 0 ? [{ type: "text", text }] : []),
            });
          },
        };
      },
      block: (blockId, kind, payload) => {
        this.#openBlock(session, emit, {
          blockId,
          kind,
          turnId: active.turnId,
          payload,
        });
      },
      toolCall: (toolName, input, title): ToolCallHandle => {
        const toolCallId = newTimeOrderedId();
        const base = {
          type: "toolCall" as const,
          turnId: active.turnId,
          toolCallId,
          toolName,
        };
        const pending: ToolCallEvent = {
          ...base,
          status: "pending" satisfies ToolStatus,
          input,
        };
        if (title !== undefined) pending.title = title;
        emit(pending);
        active.openToolCalls.set(toolCallId, { toolName, input });
        // Terminal statuses are once-only: transitions after completion (or
        // after cleanup already closed the call) are silently dropped.
        return {
          toolCallId,
          inProgress: () => {
            if (!active.openToolCalls.has(toolCallId)) return;
            emit({ ...base, status: "inProgress", input });
          },
          complete: (output, content) => {
            if (!active.openToolCalls.has(toolCallId)) return;
            this.#assertAttachments(session, content);
            const completed: ToolCallEvent = {
              ...base,
              status: "completed",
              input,
            };
            if (output !== undefined) completed.output = output;
            if (content !== undefined) completed.content = content;
            emit(completed);
            // Last: a call whose end was refused stays open, and the end of
            // the turn closes it.
            active.openToolCalls.delete(toolCallId);
          },
          fail: (output) => {
            if (!active.openToolCalls.has(toolCallId)) return;
            const failed: ToolCallEvent = {
              ...base,
              status: "failed",
              input,
              isError: true,
            };
            if (output !== undefined) failed.output = output;
            emit(failed);
            active.openToolCalls.delete(toolCallId);
          },
          block: (blockId, kind, payload) => {
            if (!active.openToolCalls.has(toolCallId))
              throw new PortalError(
                409,
                "invalid-command",
                `tool call ${toolCallId} already ended`,
              );
            this.#openBlock(session, emit, {
              blockId,
              kind,
              turnId: active.turnId,
              toolCallId,
              toolName,
              payload,
            });
            active.openToolCalls.delete(toolCallId);
          },
        };
      },
      request,
      unblock: (blockId, outcome, result) =>
        this.unblock(
          session.id,
          result === undefined
            ? { blockId, outcome }
            : { blockId, outcome, result },
        ),
      waitForRecheck: (blockId, ms) =>
        this.#waitForRecheck(session.id, blockId, ms, active.abort.signal),
      takeSteering: () => active.steerQueue.splice(0, active.steerQueue.length),
      notice: (kind, message, level = "info") => {
        emit({ type: "notice", kind, level, message });
      },
      publishFile: (path, bytes, mimeType) =>
        this.publishFile(session.id, path, bytes, mimeType),
      readFile: (path, sha256) => this.#readSessionFile(session, path, sha256),
      fileInfo: (path, sha256) => this.#sessionFileInfo(session, path, sha256),
      removeFile: (path) => this.removeFile(session.id, path),
    };
  }
}

/** The fields of a `blocked` event: from a turn, or of no turn. */
interface BlockInput {
  blockId: string;
  kind: string;
  /** Absent for a block of no turn (`AgentServer.block`). */
  turnId?: string;
  toolCallId?: string;
  toolName?: string;
  payload: JsonObject | undefined;
}

/**
 * Thrown to the agent's code when it emits a durable event that is not valid
 * Portal. Nothing was written: the log and its next sequence are unchanged.
 */
export class InvalidEventError extends Error {
  override readonly name = "InvalidEventError";

  /** @param eventType The payload type of the refused event. */
  constructor(readonly eventType: string) {
    super(`the ${eventType} event is not a valid Portal event`);
  }
}

/**
 * Whether a client can read this durable event: it parses as the JSON that goes
 * on the wire. Types do not ensure this, since a tool's result is often a cast.
 * It meets the stored-log limits here; scene output has met the stricter new
 * ones before this. False too for a value JSON cannot hold (a cycle, a BigInt).
 */
function isEmittable(event: AgentEvent): boolean {
  let text: string;
  try {
    text = JSON.stringify(event);
  } catch {
    return false;
  }
  const wire = parseJsonText(text);
  return (
    wire !== undefined && parseAgentEvent(wire, { stored: true }) !== undefined
  );
}

/** Convenience: build an AgentServer and return it. The handler is
 * `server.fetch`; mount it in Bun.serve or any fetch-compatible host. */
export function createAgentServer(opts: AgentServerOptions): AgentServer {
  return new AgentServer(opts);
}

/** Extracts the prompt text of a turn context (first text blocks joined). */
export function promptText(ctx: TurnContext): string {
  return contentText(ctx.prompt);
}

/** Selects an advancing durable source and the latest checkpoint that guards it. */
function checkpointSource(log: readonly AgentEvent[], throughSequence: number) {
  const prefix = log.filter(
    (event) =>
      event.sequence !== undefined && event.sequence <= throughSequence,
  );
  if (prefix.at(-1)?.sequence !== throughSequence)
    throw new Error("checkpoint boundary is missing");
  const previous = [...log]
    .reverse()
    .find((event) => event.payload.type === "checkpoint");
  if (
    previous?.payload.type === "checkpoint" &&
    throughSequence <= previous.payload.throughSequence
  )
    throw new Error("checkpoint coverage must advance");
  return { prefix, previous };
}

/** Canonicalizes event source content for local snapshot race detection. */
function canonicalEventSource(
  events: AgentEvent | readonly AgentEvent[],
): string {
  const json = parseJsonText(JSON.stringify(events));
  if (json === undefined) throw new Error("invalid checkpoint source");
  return canonicalDigest(json);
}

/** Compares checkpoint fields independent of JSONB key ordering. */
function sameCheckpoint(
  left: CheckpointEvent,
  right: CheckpointEvent,
): boolean {
  return (
    left.checkpointId === right.checkpointId &&
    left.throughSequence === right.throughSequence &&
    left.summary === right.summary &&
    left.data === right.data &&
    Object.hasOwn(left, "data") === Object.hasOwn(right, "data") &&
    left.sourceDigest === right.sourceDigest
  );
}

/**
 * The events this SDK's `sourceDigest` covers. The protocol treats the
 * digest as opaque; this is the SDK's own rule. The previous checkpoint is
 * the newest one in log order before `before` (the new checkpoint's own
 * sequence; omitted while capturing, when the new one is not in the log).
 * The window is that checkpoint event and every event after its boundary
 * through `throughSequence`, in sequence order. The previous checkpoint
 * carries its own digest, so the digests form a chain, and an engine that
 * holds only a cut seed computes the same value as one that holds the full
 * log. The previous checkpoint event can sit after `throughSequence` (a
 * checkpoint after a cut resume covers less than the seed's newest
 * checkpoint sequence), so it is included by identity, not by range.
 */
function checkpointWindow(
  log: readonly AgentEvent[],
  throughSequence: number,
  before = Number.POSITIVE_INFINITY,
): AgentEvent[] {
  const previous = [...log]
    .reverse()
    .find(
      (event) =>
        event.payload.type === "checkpoint" &&
        event.sequence !== undefined &&
        event.sequence < before,
    );
  const after =
    previous?.payload.type === "checkpoint"
      ? previous.payload.throughSequence
      : 0;
  return log.filter(
    (event) =>
      event === previous ||
      (event.sequence !== undefined &&
        event.sequence > after &&
        event.sequence <= throughSequence),
  );
}

/**
 * The canonical digest of {@link checkpointWindow}: the `sourceDigest` the
 * engine records for a checkpoint through `throughSequence`. A helper that
 * binds a compaction to its source before the engine captures it computes
 * the same value from the same log.
 */
export function checkpointSourceDigest(
  log: readonly AgentEvent[],
  throughSequence: number,
): string {
  return windowDigest(log, throughSequence);
}

/** The canonical digest of {@link checkpointWindow}. */
function windowDigest(
  log: readonly AgentEvent[],
  throughSequence: number,
  before?: number,
): string {
  return canonicalEventSource(checkpointWindow(log, throughSequence, before));
}

/**
 * The source digest a restore binds to. A checkpoint with `sourceDigest`
 * names it: a cut seed takes it as is, and a full seed must match this SDK's
 * window (the protocol leaves that check to the engine that wrote it). A
 * checkpoint from before `sourceDigest` binds its whole covered prefix.
 */
function restoreDigest(
  events: readonly (AgentEvent & { sequence: number })[],
  latest: AgentEvent & { sequence: number; payload: CheckpointEvent },
  prefixOmitted: boolean,
): string {
  const checkpoint = latest.payload;
  const recorded = checkpoint.sourceDigest;
  if (recorded !== undefined) {
    if (
      !prefixOmitted &&
      windowDigest(events, checkpoint.throughSequence, latest.sequence) !==
        recorded
    )
      throw new Error("checkpoint source does not match its recorded digest");
    return recorded;
  }
  if (prefixOmitted) throw new Error("a cut seed needs sourceDigest");
  return canonicalEventSource(
    events.filter((event) => event.sequence <= checkpoint.throughSequence),
  );
}

/**
 * After a checkpoint is accepted, a live engine forgets what the checkpoint
 * covers, so it behaves exactly as a restored engine would: the floor rises,
 * and the command records and turn IDs at or before the boundary go. A retry
 * of a covered command is then refused as `command-expired`, live or
 * restored.
 */
function forgetCovered(
  session: SessionRecord,
  state: EngineCheckpointState,
  throughSequence: number,
): void {
  session.idFloor = Math.max(session.idFloor, state.idFloor);
  for (const [commandId, entry] of session.commands) {
    if (entry.ack.sequence <= throughSequence)
      session.commands.delete(commandId);
  }
  session.usedTurnIds = turnIdsIn(
    session.log.filter((event) => (event.sequence ?? 0) > throughSequence),
  );
  if (session.active !== undefined)
    session.usedTurnIds.add(session.active.turnId);
}

/** Preserves live subscriber ownership and creation time when replacing execution state. */
function adoptionDefaults(
  existing: SessionRecord | undefined,
): Pick<SessionRecord, "createdAt" | "subscribers"> {
  return {
    createdAt: existing?.createdAt ?? nowIso(),
    subscribers: existing?.subscribers ?? new Set(),
  };
}
