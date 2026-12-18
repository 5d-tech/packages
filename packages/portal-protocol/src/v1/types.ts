// Wire types for the portal.v1 protocol (JSON + SSE).
//
// These mirror the TypeSpec schema in portal/specs/main.tsp and the normative spec in
// portal/specs/Portal.md. Hand-maintained in lockstep with the TypeSpec by
// review; on disagreement the spec wins. Everything here is plain JSON — no
// protobuf, no Connect.

/** Who put a frame on the wire. Absent means the session's 1:1 defaults:
 * input-echo events are from the user, agent output events from the agent.
 * The known kinds are `user`, `agent` (agent output, or a command the
 * harness injects to continue its own work), `system` (a command the runtime
 * injects: the opening prompt, an approval continuation), `trigger` (a
 * host-originated input, including a scheduled prompt in an existing session;
 * `handle` names its source), and `scene`
 * (scene input). The vocabulary is open (Portal.md, "Senders"). */
export interface Sender {
  kind: "user" | "agent" | "system" | "trigger" | "scene" | (string & {});
  handle?: string;
}

/** A JSON scalar carried by the Portal wire protocol. */
export type JsonPrimitive = string | number | boolean | null;

/** A JSON object carried by the Portal wire protocol. */
export interface JsonObject {
  [key: string]: JsonValue;
}

/** A value that can be encoded in a Portal JSON body. */
export type JsonValue = JsonPrimitive | JsonObject | JsonValue[];

// ---------------------------------------------------------------------------
// Content blocks
// ---------------------------------------------------------------------------

export interface TextBlock {
  type: "text";
  text: string;
}

/** A link-style or inline resource. A `uri` that starts with `files:` is a
 * file attachment: a session file named by a `files:` reference, which MUST
 * resolve at the event that holds the block (Portal.md, "Files"). There is
 * no image block: an image is a session file. */
export interface ResourceBlock {
  type: "resource";
  uri: string;
  mimeType?: string;
  text?: string;
}

/** HTML rendered by a client as an INERT display card in a sandboxed,
 * opaque-origin iframe (see the spec's HTML snippet section). Carries EITHER
 * inline `html` OR a `url` reference to an immutable, content-addressed asset.
 * Exactly one is set.
 *
 * The reference form keeps the durable event small — the log replays a URL,
 * not markup — and lets the client render via a `src=` frame from a
 * platform-controlled isolated origin, which adds process-level isolation and
 * header-delivered CSP. Because it is durable, the referenced asset MUST be
 * immutable, so the log stays a faithful record of what was shown.
 *
 * Untrusted markup either way: hosts MUST isolate it with an EMPTY sandbox (no
 * `allow-scripts`, no `allow-same-origin`), deny network egress via CSP, and
 * render a `url` via `src=` only from an origin they control — never an
 * arbitrary agent-supplied URL. A snippet runs no scripts and has no
 * back-channel: it is display only, and the user acts on it by sending an
 * ordinary prompt. */
export interface HtmlBlock {
  type: "html";
  /** Inline markup. Capped at {@link MAX_HTML_BLOCK_BYTES}. Mutually exclusive
   * with {@link url}. */
  html?: string;
  /** Reference to an immutable, content-addressed HTML asset, rendered from the
   * platform's isolated origin. Mutually exclusive with {@link html}. */
  url?: string;
  /** Hex SHA-256 of the referenced asset, for fetch-and-verify integrity. */
  sha256?: string;
  /** Optional label — the iframe title (a11y) and the card heading. */
  title?: string;
  /** Desired render height in CSS px; the host clamps to its size cap. */
  height?: number;
}

export type ContentBlock = TextBlock | ResourceBlock | HtmlBlock;

/** Maximum byte length of an inline {@link HtmlBlock.html} string. The log is
 * replayed in full on every hydrate/fork, so inline markup is kept small;
 * larger payloads belong behind a `url` reference (or a `resource`). */
export const MAX_HTML_BLOCK_BYTES = 64 * 1024;

/** Convenience constructor for the overwhelmingly common text block. */
export function textBlock(text: string): TextBlock {
  return { type: "text", text };
}

/** Convenience constructor for an inline HTML snippet block. */
export function htmlBlock(
  html: string,
  opts: { title?: string; height?: number } = {},
): HtmlBlock {
  const block: HtmlBlock = {
    type: "html",
    html,
  };
  if (opts.title !== undefined) block.title = opts.title;
  if (opts.height !== undefined) block.height = opts.height;
  return block;
}

/** Convenience constructor for a by-reference HTML snippet block — an
 * immutable, content-addressed asset the client renders from its isolated
 * origin. Pass `sha256` for fetch-and-verify integrity. */
export function htmlRefBlock(
  url: string,
  opts: { sha256?: string; title?: string; height?: number } = {},
): HtmlBlock {
  const block: HtmlBlock = {
    type: "html",
    url,
  };
  if (opts.sha256 !== undefined) block.sha256 = opts.sha256;
  if (opts.title !== undefined) block.title = opts.title;
  if (opts.height !== undefined) block.height = opts.height;
  return block;
}

/** Concatenates the text of every text block in `content`. */
export function contentText(content: readonly ContentBlock[]): string {
  return content
    .filter((b): b is TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");
}

// ---------------------------------------------------------------------------
// Card
// ---------------------------------------------------------------------------

export type HydrationMode = "none" | "events";

export interface OtherInterface {
  protocol: string;
  version?: string;
  url: string;
}

/** `links.bundle`: a downloadable package of release `agent.version`
 * (Portal.md, "Links"). It has no version of its own. */
export interface BundleLink {
  url: string;
  sha256?: string;
  sizeBytes?: number;
}

/** The deprecated flat `bundle`, which also had a `version`. */
export interface BundlePointer extends BundleLink {
  version?: string;
}

/** One connector that an agent asks for, in the terms of its runtime
 * profile (`requires.profile`). */
export interface CardConnector {
  key: string;
  url: string;
  required: boolean;
}

/** `agent.requires`: what the agent asks for before it runs. Informative;
 * a client that does not know `profile` ignores it. */
export interface CardRequires {
  profile: string;
  connectors?: CardConnector[];
  grants?: string[];
}

/** The card's `agent` block: what the agent is. The engine writes it, and
 * an intermediary copies it unchanged (Portal.md, "Rules for an
 * intermediary"). */
export interface CardAgent {
  /** The agent's short machine name, as its author gives it. Not unique. */
  name: string;
  /** The title people see. Absent: show `name`. */
  displayName?: string;
  description?: string;
  /** The agent's release version: the only version on the card. */
  version?: string;
  /** Open vocabulary (Portal.md, "Card features"): `scene.v1`, `blocks`. */
  features?: string[];
  requires?: CardRequires;
}

/** `endpoint.publisher`: who publishes the agent at this endpoint. */
export interface CardPublisher {
  name: string;
  url: string;
}

/** `endpoint.sessions`: how this endpoint keeps sessions. */
export interface CardSessions {
  hydration: HydrationMode;
  /** True when the endpoint applies the ID floor: command, turn, and scene
   * IDs are UUIDv7s, and a checkpoint covers IDs with one timestamp
   * (Portal.md, "Time-ordered IDs"). Clients generate UUIDv7 IDs either way. */
  timeOrderedIds?: boolean;
  /** True when the endpoint accepts `coveredPrefix: "omitted"` on `PUT`. */
  cutSeeds?: boolean;
}

/** `endpoint.files`: the endpoint has session files (Portal.md, "Files"). */
export interface CardFiles {
  /** The largest upload, in bytes, when the endpoint says it. A pre-check:
   * the upload route makes the final decision. */
  maxFileBytes?: number;
}

/** One way to sign in (Portal.md, "Sign-in methods"). */
export type CardAuthMethod =
  | { type: "oauth"; resourceMetadata: string }
  | { type: "bearer" }
  | { type: "apiKey"; header: string; obtainUrl?: string };

/** `endpoint.auth`: whether a credential is required, and the ways to get
 * one, in the order that the endpoint prefers. */
export interface CardAuth {
  required: boolean;
  methods: CardAuthMethod[];
}

/** The card's `endpoint` block: how this endpoint serves the agent. */
export interface CardEndpoint {
  /** A stable identifier of the agent at this publisher, across releases. */
  identifier?: string;
  publisher?: CardPublisher;
  sessions: CardSessions;
  /** Absent: no files, and a client sends no `files:` reference, file
   * command, or file request. */
  files?: CardFiles;
  auth?: CardAuth;
}

/** The card's `links`. `repo` and `documentation` are the agent's; `icon`,
 * `bundle` and `otherInterfaces` are the endpoint's. */
export interface CardLinks {
  repo?: string;
  documentation?: string;
  icon?: string;
  bundle?: BundleLink;
  otherInterfaces?: OtherInterface[];
}

/** The agent card as a client reads it (Portal.md, "Agent card"). */
export interface AgentCard {
  /** `"portal.v1"`, or `"agentrpc.v1"` for a card fetched from the
   * deprecated root `/agentrpc.v1`. Both name the same protocol. */
  protocol: "portal.v1" | "agentrpc.v1";
  agent: CardAgent;
  endpoint: CardEndpoint;
  links?: CardLinks;
}

/** The deprecated flat `auth`: one OAuth method. It is also the shape of
 * the server's `auth` option. */
export interface LegacyCardAuth {
  required: boolean;
  resourceMetadata: string;
}

/** The deprecated flat `files`, with the session quota. */
export interface LegacyCardFiles {
  maxFileBytes: number;
  maxTotalBytes: number;
}

/** The deprecated flat members that a server also writes during the
 * deprecation window (Portal.md, "The flat card (deprecated)"). */
export interface LegacyCardFields {
  name: string;
  description?: string;
  capabilities?: string[];
  hydration: HydrationMode;
  timeOrderedIds?: boolean;
  cutSeeds?: boolean;
  files?: LegacyCardFiles;
  auth?: LegacyCardAuth;
  securitySchemes?: JsonObject;
  otherInterfaces?: OtherInterface[];
  bundle?: BundlePointer;
}

/** The card that a server writes during the deprecation window: the blocks
 * and the flat members. */
export type WireAgentCard = AgentCard & LegacyCardFields;

/** The payload of a `request` of kind `authorization` (Portal.md,
 * "Sign-in during a turn"). */
export interface AuthorizationRequestPayload {
  /** RFC 6749 scope tokens separated by single spaces. */
  scope: string;
  /** Shown to the user as the agent's words. */
  reason?: string;
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

export interface SessionState {
  sessionId: string;
  hydration: HydrationMode;
  /** High-water mark of the durable log. */
  lastSequence: number;
  isStreaming: boolean;
  title?: string;
  createdAt?: string;
}

export interface CreateSessionRequest {
  clientInfo?: { platform?: string; uuid?: string };
  /** Seed log — a **fork**: the new session adopts this history under a
   * fresh identity. Any valid durable log is acceptable, mid-turn included;
   * see the spec's Adoption section for the roll-forward policy.
   * `hydration: "none"` agents refuse seeded creation. */
  events?: AgentEvent[];
  /** The highest durable sequence the caller holds. The server adopts
   * `max(lastSequence, <last event's sequence>)` as its counter. A caller
   * whose `events` omits anything it holds (a `thinkingEnd`, which the agent
   * never replays) MUST send it, so the counter cannot fall behind. */
  lastSequence?: number;
}

/** PUT /sessions/{id} body. Absent/empty reattaches (`hydration: none`);
 * `events` carries the full ordered durable log for reconstruction. */
export interface HydrateSessionRequest {
  /** Suppress automatic opening when an empty seed creates a session. Ignored on reattach/adoption. */
  suppressOpening?: boolean;
  events?: AgentEvent[];
  /** See {@link CreateSessionRequest.lastSequence}. */
  lastSequence?: number;
  /** `"omitted"`: `events` starts after the newest checkpoint's covered
   * boundary, and the caller holds the prefix (Portal.md, "Cut seeds"). */
  coveredPrefix?: "omitted";
}

// ---------------------------------------------------------------------------
// Commands (client → agent)
// ---------------------------------------------------------------------------

export interface PromptCommand {
  type: "prompt";
  turnId: string;
  content: ContentBlock[];
}

export interface CancelCommand {
  type: "cancel";
  turnId: string;
}

export interface SteerCommand {
  type: "steer";
  turnId: string;
  content: ContentBlock[];
}

export interface RespondCommand {
  type: "respond";
  correlationId: string;
  content?: ContentBlock[];
  decision?: string;
}

/** Scene-bound input that starts a normal turn without inventing a prompt. */
export interface CustomCommand {
  type: "custom";
  turnId: string;
  sceneId: string;
  name: string;
  data: JsonValue;
}

/** A local host decision; acceptance does not start or cancel a turn. */
export interface SceneRejectedCommand {
  type: "sceneRejected";
  sceneId: string;
  reason: SceneRejectedReason;
}

/** Why a host did not run an installation: its user declined it, or the host
 * cannot serve a bundle's files by URL. */
export type SceneRejectedReason = "user-declined" | "bundle-unsupported";

/** Adds an uploaded file to the session: the `path` and `sha256` of an
 * `UploadedFile`. No `turnId`; starts no turn and is accepted during a turn.
 * The agent emits the echo, then one `fileAdded` with sender `user`. */
export interface AddFileCommand {
  type: "addFile";
  path: string;
  sha256: string;
}

/** Removes a file the user added (a path under `uploads/`). No `turnId`;
 * starts no turn. The agent emits the echo, then one `fileRemoved`. */
export interface RemoveFileCommand {
  type: "removeFile";
  path: string;
}

/** Asks the agent to check an open block again now (Portal.md, "Blocks").
 * No `turnId`; starts no turn; carries no authority. Refused
 * `unknown-block` unless `blockId` names an open block of the session. */
export interface RecheckCommand {
  type: "recheck";
  blockId: string;
}

export type CommandPayload =
  | PromptCommand
  | CancelCommand
  | SteerCommand
  | RespondCommand
  | CustomCommand
  | SceneRejectedCommand
  | AddFileCommand
  | RemoveFileCommand
  | RecheckCommand;

export interface CommandRequest {
  /** Client-generated idempotency key, unique per session for its lifetime.
   * Retry indeterminate sends with the SAME id, never a new one. */
  commandId: string;
  /** Optional final time for first acceptance. An already accepted command
   * still replays its ack after this time. */
  expiresAt?: string;
  sender?: Sender;
  payload: CommandPayload;
}

export interface CommandAck {
  commandId: string;
  /** Sequence of the input-echo event this acceptance produced. */
  sequence: number;
}

// ---------------------------------------------------------------------------
// Events (agent → client)
// ---------------------------------------------------------------------------

export type StopReason =
  | "skipped"
  | "endTurn"
  | "maxTokens"
  | "cancelled"
  | "declined"
  | "error"
  | "refusal"
  | "blocked"
  | (string & {});

export type ToolStatus =
  | "pending"
  | "inProgress"
  | "completed"
  | "failed"
  | "cancelled"
  | (string & {});

export interface ErrorInfo {
  code: string;
  message: string;
  recoverable?: boolean;
  details?: JsonObject;
}

export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
}

/** A named output of a turn — the explicit return value for automation and
 * the mechanical half of a future task/artifact mapping. */
export interface Artifact {
  name?: string;
  description?: string;
  content: ContentBlock[];
}

export interface SessionStateEvent {
  type: "sessionState";
  state: SessionState;
}

export interface TurnStartEvent {
  type: "turnStart";
  turnId: string;
}

export interface TurnEndEvent {
  type: "turnEnd";
  turnId: string;
  stopReason: StopReason;
  usage?: Usage;
  error?: ErrorInfo;
  artifacts?: Artifact[];
}

export interface MessageStartEvent {
  type: "messageStart";
  turnId: string;
  messageId: string;
}

export interface MessageEndEvent {
  type: "messageEnd";
  turnId: string;
  messageId: string;
  /** Canonical final content; supersedes assembled deltas. */
  content: ContentBlock[];
}

/** Durable: the message's complete reasoning trace, verbatim — the
 * concatenation of its `thinkingDelta` text. Emitted at most once per
 * message, immediately before its `messageEnd`, and only when the message had
 * reasoning. Recorded for audit; never replayed to the model, so a hydration
 * seed may omit it. */
export interface ThinkingEndEvent {
  type: "thinkingEnd";
  turnId: string;
  messageId: string;
  text: string;
}

export interface ToolCallEvent {
  type: "toolCall";
  turnId: string;
  toolCallId: string;
  toolName: string;
  status: ToolStatus;
  title?: string;
  input?: JsonObject;
  output?: JsonObject;
  content?: ContentBlock[];
  isError?: boolean;
}

/** Elicitation: the turn waits until a `respond` command echoes the
 * envelope's correlationId. `kind` is an open vocabulary. */
export interface RequestEvent {
  type: "request";
  turnId: string;
  kind: string;
  payload?: JsonObject;
}

/** Durable: the agent waits for something outside the conversation
 * (Portal.md, "Blocks"). With a `toolCallId` (and that call's
 * `toolName`), it comes in that call's turn; the call then has no later
 * `toolCall` event, and the block's `unblocked` event closes it. */
export interface BlockedEvent {
  type: "blocked";
  /** Unique for the session's lifetime. */
  blockId: string;
  /** Open vocabulary. `approval` carries an `ApprovalBlockPayload`. */
  kind: string;
  turnId?: string;
  toolCallId?: string;
  toolName?: string;
  payload?: JsonObject;
}

/** The payload of a block of kind `approval`: a decision on the host. */
export interface ApprovalBlockPayload {
  /** The host's ID for the decision. */
  approvalId: string;
  /** An https page where the person who decides can do it. */
  url?: string;
  /** What the host shows the person about the decision. The agent copies it
   * from the host unchanged, so it is the agent's claim: a client shows it
   * as what the person approves only when a host it trusts vouches for it
   * (Portal.md, "Blocks"). */
  card?: ApprovalCard;
}

/** The card of an approval block: a non-empty `title`, an optional `text`,
 * and any members the host added, which a client may ignore. */
export type ApprovalCard = JsonObject & { title: string; text?: string };

/** The outcome of blocked work that ran: the fields of a terminal toolCall. */
export interface BlockResult {
  output?: JsonObject;
  content?: ContentBlock[];
  isError?: boolean;
}

/** Durable: closes an open block. No `turnId`; it belongs to no turn.
 * `kind`, `toolCallId`, and `toolName` repeat the block's, so the event
 * reads alone. `outcome` is open: `completed`, `failed`, `denied`,
 * `expired`, `cancelled`. */
export interface UnblockedEvent {
  type: "unblocked";
  blockId: string;
  kind: string;
  outcome: string;
  toolCallId?: string;
  toolName?: string;
  result?: BlockResult;
}

export interface NoticeEvent {
  type: "notice";
  kind: string;
  level: "info" | "warning" | "error";
  message: string;
  details?: JsonObject;
}

/** An in-stream error. `turnId` names the turn it belongs to, if any;
 * `details` carries structured context, like `ErrorInfo.details`. */
export interface ErrorEventPayload {
  type: "errorEvent";
  code: string;
  message: string;
  recoverable?: boolean;
  turnId?: string;
  details?: JsonObject;
}

/** Transient — rendering progression only, never sequenced. */
export interface TextDeltaEvent {
  type: "textDelta";
  turnId: string;
  messageId: string;
  contentIndex: number;
  text: string;
}

/** Transient. */
export interface ThinkingDeltaEvent {
  type: "thinkingDelta";
  turnId: string;
  messageId: string;
  text: string;
}

/** Transient, subscription-local: snapshot of in-progress message buffers so
 * a mid-turn (re)subscriber recovers partial text without delta replay. */
export interface CatchUpEvent {
  type: "catchUp";
  turnId: string;
  messages: { messageId: string; contentIndex: number; text: string }[];
}

/** Durable accepted command with unchanged nested command fields. */
export interface EchoCommandEvent {
  type: "echoCommand";
  command: CommandPayload;
}

/** Restart boundary with readable context and optional harness-owned state. */
export interface CheckpointEvent {
  type: "checkpoint";
  checkpointId: string;
  throughSequence: number;
  summary: string;
  data?: string;
  /** Engine-owned and opaque: the protocol carries it unchanged. Its
   * presence lets a seed leave the covered prefix out (Portal.md, "Cut
   * seeds"). Nonempty, at most 1,024 UTF-8 bytes, no NUL. */
  sourceDigest?: string;
}

/** Which view clients show for the current installation: the scene in place
 * of the conversation, or the conversation with the scene set aside (still
 * installed, and shown again by a later view change). */
export type SceneView = "scene" | "chat";

/** One bundle file: UTF-8 `text`, or a `files:` reference to a session file
 * that resolves at the `setScene` (for binary files). `base64` is an old
 * entry that only a stored log holds: no agent emits one, and a host refuses
 * a bundle that has one with `bundle-unsupported`. */
export type SceneBundleFile =
  | { text: string; file?: never; base64?: never }
  | { file: string; text?: never; base64?: never }
  | { base64: string; text?: never; file?: never };

/**
 * A scene's source: one document (`html`), or a bundle (`entry` + `files`)
 * that the document loads by relative URL. "Scene bundles" in
 * portal/specs/Portal.md has the path, extension, and size rules.
 */
export type SceneSource =
  | { html: string; entry?: never; files?: never }
  | { entry: string; files: Record<string, SceneBundleFile>; html?: never };

/**
 * Origins a scene may reach beyond its own files, with the names MCP Apps
 * uses. Each entry is `https://host` or `https://*.host`, optionally with a
 * port. "Declared egress" in portal/specs/Portal.md has the rules.
 */
export interface SceneCsp {
  /** Origins for `fetch`, XHR, WebSocket, and EventSource (`connect-src`). */
  connectDomains?: string[];
  /** Origins for scripts, styles, images, fonts, and media. */
  resourceDomains?: string[];
}

/** The fields of a scene installation other than its source. */
interface SceneInstallationFields {
  sceneId: string;
  title?: string;
  initialState?: JsonValue;
  /** The installation's first view. Absent means `scene`. */
  view?: SceneView;
  /** Declared egress. Absent means the scene's own files only. */
  csp?: SceneCsp;
  /** Declared file access: folder prefixes (each a file path and `/`) of
   * session files the scene reads at `files/<path>`. Requires the card's
   * `files`. "Declared file access" in Portal.md has the rules. */
  fileAccess?: string[];
}

/** Installs an immutable scene baseline; each installation has a fresh session-local ID. */
export type SetSceneEvent = SceneInstallationFields &
  SceneSource & {
    type: "setScene";
    turnId?: string;
  };

/** Durable scene state output, distinct from an accepted custom command echo. */
export interface CustomEvent {
  type: "custom";
  sceneId: string;
  name: string;
  data: JsonValue;
  turnId?: string;
}

/** Asks clients to show the matching installation or the conversation,
 * without removing the installation or changing the active turn. */
export interface SetSceneViewEvent {
  type: "setSceneView";
  sceneId: string;
  view: SceneView;
  turnId?: string;
}

/** Removes the matching scene without changing the active turn. */
export interface RemoveSceneEvent {
  type: "removeScene";
  sceneId: string;
  turnId?: string;
}

/** Complete source and initial state supplied by a scene author. */
export type SceneDefinition = SceneInstallationFields & SceneSource;

/** Durable: announces one version of a session file. No envelope
 * `commandId`; starts no turn. The bytes are readable before it is sent. */
export interface FileAddedEvent {
  type: "fileAdded";
  path: string;
  /** 64 lowercase hex digits. */
  sha256: string;
  size: number;
  /** A `type/subtype` media type. */
  mimeType: string;
}

/** Durable: removes a path and all its versions. */
export interface FileRemovedEvent {
  type: "fileRemoved";
  path: string;
}

/** Engine-owned durable scene output vocabulary. */
export type SceneEventPayload =
  | SetSceneEvent
  | CustomEvent
  | SetSceneViewEvent
  | RemoveSceneEvent;

/** @deprecated The command payload type; legacy flat echoes are read only
 * through `convertLegacyAgentEvent`, a compatibility helper. */
export type LegacyCommandEcho = CommandPayload;

/** Canonical event payloads. A legacy flat command echo is not one of them;
 * `convertLegacyAgentEvent` wraps it on read, for old logs only. */
export type EventPayload =
  | SessionStateEvent
  | EchoCommandEvent
  | CheckpointEvent
  | SceneEventPayload
  | FileAddedEvent
  | FileRemovedEvent
  | TurnStartEvent
  | TurnEndEvent
  | MessageStartEvent
  | MessageEndEvent
  | ThinkingEndEvent
  | ToolCallEvent
  | RequestEvent
  | BlockedEvent
  | UnblockedEvent
  | NoticeEvent
  | ErrorEventPayload
  | TextDeltaEvent
  | ThinkingDeltaEvent
  | CatchUpEvent;

export interface AgentEvent {
  sessionId: string;
  /** Present on durable events only; absence marks a transient event. */
  sequence?: number;
  createdAt?: string;
  correlationId?: string;
  /** On input-echo events: the id of the command that produced the echo.
   * Events-mode servers rebuild the idempotency ack table from these during
   * hydration, so (sessionId, commandId) survives process loss. */
  commandId?: string;
  sender?: Sender;
  payload: EventPayload;
}

/** True when `event` participates in the durable log (is sequenced). */
export function isDurable(
  event: AgentEvent,
): event is AgentEvent & { sequence: number } {
  return event.sequence !== undefined;
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

/** The answer to `POST /sessions/{id}/files`. The file joins the session
 * only when an `addFile` with this `path` and `sha256` is accepted. */
export interface UploadedFile {
  path: string;
  sha256: string;
  size: number;
  mimeType: string;
}

/** One current file in `GET /sessions/{id}/files`: its `fileAdded` payload
 * and envelope facts. */
export interface FileListEntry {
  path: string;
  sha256: string;
  size: number;
  mimeType: string;
  /** Who added the file. Always present: an event without a sender gives
   * `{ kind: "agent" }`. */
  sender: Sender;
  sequence: number;
  createdAt?: string;
}

/** One page of the session's current files, in ascending byte order of path. */
export interface FileList {
  files: FileListEntry[];
  /** Absent on the last page. */
  nextCursor?: string;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** Machine-readable refusal codes (the spec's error taxonomy). */
export type ProtocolErrorCode =
  | "invalid-command"
  | "invalid-request"
  | "unauthenticated"
  | "permission-denied"
  | "session-not-found"
  | "command-not-found"
  | "command-expired"
  | "turn-in-progress"
  | "turn-not-active"
  | "scene-not-active"
  | "unknown-correlation"
  | "unknown-block"
  | "idempotency-conflict"
  | "cursor-out-of-range"
  | "hydration-insufficient"
  | "file-not-found"
  | "file-missing"
  | "upload-not-found"
  | "file-removed"
  | "file-too-large"
  | "file-quota-exceeded"
  | "unavailable"
  | (string & {});

export interface ProtocolErrorBody {
  /** `serverTime` (RFC 3339) is set when an ID was refused for its
   * timestamp, so the writer can correct its clock offset. `idFloor`
   * (RFC 3339) is set when the ID was at or below the session's floor, so
   * the writer can make a new ID above it. */
  error: {
    code: ProtocolErrorCode;
    message: string;
    serverTime?: string;
    idFloor?: string;
  };
}

/** Thrown by the client when the server refuses a request with a typed
 * protocol error body. */
export class PortalError extends Error {
  readonly code: ProtocolErrorCode;
  readonly status: number;
  /** The server's clock (RFC 3339) when an ID was refused for its timestamp;
   * a writer uses it to correct its clock offset. */
  readonly serverTime: string | undefined;
  /** The session's ID floor (RFC 3339) when an ID was refused at or below
   * it; a new ID must be stamped after it. */
  readonly idFloor: string | undefined;
  /** The delay in milliseconds from the response's `Retry-After` header,
   * when the server sent one that parses (mostly with `503 unavailable`).
   * The client never retries on its own; the caller decides. */
  readonly retryAfterMs: number | undefined;

  constructor(
    status: number,
    code: ProtocolErrorCode,
    message: string,
    serverTime?: string,
    idFloor?: string,
    retryAfterMs?: number,
  ) {
    super(`${code}: ${message}`);
    this.name = "PortalError";
    this.status = status;
    this.code = code;
    this.serverTime = serverTime;
    this.idFloor = idFloor;
    this.retryAfterMs = retryAfterMs;
  }
}

/** The fixed path postfix that makes discovery deterministic: given any base
 * URL, `GET <base>/portal.v1/` returns the agent card. */
export const PROTOCOL_PATH = "/portal.v1";

export const PROTOCOL_NAME = "portal.v1";

/** The protocol root path from before the protocol was renamed to Portal.
 * Servers also answer here, with a card that names `LEGACY_PROTOCOL_NAME`,
 * and clients fall back to it, until every host has moved (Portal.md,
 * "Protocol root"). Deprecated. */
export const LEGACY_PROTOCOL_PATH = "/agentrpc.v1";

/** The card `protocol` value served at `LEGACY_PROTOCOL_PATH`. Deprecated. */
export const LEGACY_PROTOCOL_NAME = "agentrpc.v1";
