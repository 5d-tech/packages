// Dependency-free decoders for untrusted portal.v1 JSON values.
//
// Client HTTP and SSE responses, server request bodies, and adopted event logs
// enter the typed protocol through this file. Each decoder builds a new domain
// value, so unknown object fields and malformed optional fields cannot leak
// into the SDK model.

import { isScopeString } from "./auth.ts";
import {
  CHECKPOINT_DATA_MAX_BYTES,
  CHECKPOINT_SOURCE_DIGEST_MAX_BYTES,
  CHECKPOINT_SUMMARY_MAX_BYTES,
  isBlankText,
  isWellFormedUnicode,
} from "./checkpoint-limits.ts";
import {
  FILE_REFERENCE_SCHEME,
  isMediaType,
  isSha256Hex,
  isUploadPath,
  parseFileReference,
  validFilePath,
} from "./files.ts";
import { parseSceneBundle } from "./scene-bundle.ts";
import { parseSceneCsp } from "./scene-csp.ts";
import {
  parseSceneFileAccess,
  sceneFileAccessIncludesUploads,
} from "./scene-file-access.ts";
import {
  hasPrototypeKey,
  SCENE_IDENTIFIER_MAX_BYTES,
  validSceneHtml,
  validSceneIdentifier,
  validSceneJson,
  validSceneString,
  validSceneWireBytes,
} from "./scene-limits.ts";
import type {
  AgentEvent,
  Artifact,
  AuthorizationRequestPayload,
  BlockResult,
  CheckpointEvent,
  CommandAck,
  CommandPayload,
  CommandRequest,
  ContentBlock,
  CreateSessionRequest,
  ErrorInfo,
  EventPayload,
  FileList,
  FileListEntry,
  HydrateSessionRequest,
  HydrationMode,
  JsonObject,
  JsonValue,
  ProtocolErrorBody,
  SceneEventPayload,
  SceneSource,
  SceneView,
  Sender,
  SessionState,
  UploadedFile,
  Usage,
} from "./types.ts";
import { MAX_HTML_BLOCK_BYTES } from "./types.ts";

/** Largest non-negative integer accepted by TypeSpec's int32 contract. */
const MAX_INT32 = 2_147_483_647;

/** Parses JSON text into the protocol's recursive JSON value contract. */
export function parseJsonText(text: string): JsonValue | undefined {
  try {
    const value: JsonValue = JSON.parse(text);
    return value;
  } catch {
    return undefined;
  }
}

/** Parses JSON text and requires an object at its root. */
export function parseJsonObjectText(text: string): JsonObject | undefined {
  const value = parseJsonText(text);
  return isJsonObject(value) ? value : undefined;
}

/** Returns true when a JSON value is an object and not an array. */
export function isJsonObject(
  value: JsonValue | SceneEventPayload | undefined,
): value is JsonObject {
  return (
    value !== null &&
    !Array.isArray(value) &&
    Object.prototype.toString.call(value) === "[object Object]"
  );
}

/** Returns true when a JSON value is a string. */
export function isJsonString(value: JsonValue | undefined): value is string {
  return Object.prototype.toString.call(value) === "[object String]";
}

/** Returns true when a JSON value is a non-negative safe integer. */
function isJsonNonNegativeInteger(
  value: JsonValue | undefined,
): value is number {
  return (
    Number(value) === value &&
    Number.isSafeInteger(Number(value)) &&
    Number(value) >= 0
  );
}

/** Returns true when a JSON value is a non-negative int32. */
function isJsonNonNegativeInt32(value: JsonValue | undefined): value is number {
  return isJsonNonNegativeInteger(value) && Number(value) <= MAX_INT32;
}

/** Returns true when a JSON value is a positive int32. */
function isJsonPositiveInt32(value: JsonValue | undefined): value is number {
  return isJsonNonNegativeInt32(value) && Number(value) > 0;
}

/** Returns true when a JSON value is a boolean. */
function isJsonBoolean(value: JsonValue | undefined): value is boolean {
  return value === true || value === false;
}

/** Parses an array by applying one decoder to each item. */
function parseArray<T>(
  value: JsonValue,
  parseItem: (item: JsonValue) => T | undefined,
): T[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const parsed: T[] = [];
  for (const item of value) {
    const result = parseItem(item);
    if (result === undefined) return undefined;
    parsed.push(result);
  }
  return parsed;
}

/** Parses a hydration mode. */
function parseHydrationMode(value: JsonValue): HydrationMode | undefined {
  if (value === "none" || value === "events") return value;
  return undefined;
}

/** The result of decoding one optional object field. */
interface OptionalField<T> {
  valid: boolean;
  value?: T;
}

/** Parses an optional JSON object field. */
function optionalObject(
  object: JsonObject,
  key: string,
): OptionalField<JsonObject> {
  const value = object[key];
  if (value === undefined) return { valid: true };
  return isJsonObject(value) ? { valid: true, value } : { valid: false };
}

/** Parses an optional string field and reports malformed values. */
function optionalString(
  object: JsonObject,
  key: string,
): OptionalField<string> {
  const value = object[key];
  if (value === undefined) return { valid: true };
  if (!isJsonString(value)) return { valid: false };
  return { valid: true, value };
}

/** Parses an optional non-negative integer field and reports malformed values. */
function optionalNonNegativeInteger(
  object: JsonObject,
  key: string,
): OptionalField<number> {
  const value = object[key];
  if (value === undefined) return { valid: true };
  if (!isJsonNonNegativeInteger(value)) return { valid: false };
  return { valid: true, value };
}

/** Parses an optional positive int32 field and reports malformed values. */
function optionalPositiveInt32(
  object: JsonObject,
  key: string,
): OptionalField<number> {
  const value = object[key];
  if (value === undefined) return { valid: true };
  if (!isJsonPositiveInt32(value)) return { valid: false };
  return { valid: true, value };
}

/** Parses an optional boolean field and reports malformed values. */
function optionalBoolean(
  object: JsonObject,
  key: string,
): OptionalField<boolean> {
  const value = object[key];
  if (value === undefined) return { valid: true };
  if (!isJsonBoolean(value)) return { valid: false };
  return { valid: true, value };
}

/** The content block types of v1. A block of any other type is content a
 * reader cannot show (Portal.md, "Content blocks"). */
const CONTENT_BLOCK_TYPES: readonly string[] = ["text", "resource", "html"];

/**
 * Parses one content block. A well-formed block of an unknown type (for
 * example the `image` block that logs written before session files hold)
 * parses to null: the content reader drops it, and a command that carries one
 * is refused by `parseCommandRequest`. Undefined means malformed.
 */
function parseContentBlock(value: JsonValue): ContentBlock | null | undefined {
  if (!isJsonObject(value) || !isJsonString(value.type)) return undefined;
  switch (value.type) {
    case "text":
      return isJsonString(value.text)
        ? { type: "text", text: value.text }
        : undefined;
    case "resource":
      return parseResourceBlock(value);
    case "html":
      return parseHtmlBlock(value);
    default:
      return null;
  }
}

/** Parses one resource content block. */
function parseResourceBlock(value: JsonObject): ContentBlock | undefined {
  if (!isJsonString(value.uri)) return undefined;
  const mimeType = optionalString(value, "mimeType");
  const text = optionalString(value, "text");
  if (!mimeType.valid || !text.valid) return undefined;
  const block: ContentBlock = { type: "resource", uri: value.uri };
  if (mimeType.value !== undefined) block.mimeType = mimeType.value;
  if (text.value !== undefined) block.text = text.value;
  return block;
}

/** Parses one inline or referenced HTML content block. */
function parseHtmlBlock(value: JsonObject): ContentBlock | undefined {
  const html = optionalString(value, "html");
  const url = optionalString(value, "url");
  const sha256 = optionalString(value, "sha256");
  const title = optionalString(value, "title");
  const height = optionalPositiveInt32(value, "height");
  if (
    !html.valid ||
    !url.valid ||
    !sha256.valid ||
    !title.valid ||
    !height.valid ||
    (html.value === undefined) === (url.value === undefined)
  ) {
    return undefined;
  }
  const block: ContentBlock = { type: "html" };
  if (html.value !== undefined) block.html = html.value;
  if (url.value !== undefined) block.url = url.value;
  if (sha256.value !== undefined) block.sha256 = sha256.value;
  if (title.value !== undefined) block.title = title.value;
  if (height.value !== undefined) block.height = height.value;
  return block;
}

/** True for a media type of the form `type/subtype`, both parts non-empty. */
/**
 * Returns why one content block breaks the block rules of Portal.md
 * ("Content blocks"), or undefined when it keeps them: a `resource` has a
 * non-empty `uri`, and a `uri` that starts with `files:` is a valid file
 * reference; an `html` block has exactly one non-empty source, and inline
 * markup is at most {@link MAX_HTML_BLOCK_BYTES} UTF-8 bytes. Whether a file
 * reference RESOLVES needs the log; the engine checks that. The decoder itself
 * accepts any well-typed block, so logs written before these checks still
 * read; a command is held to the rules when it arrives.
 */
export function contentBlockViolation(block: ContentBlock): string | undefined {
  switch (block.type) {
    case "resource":
      if (block.uri === "") return "resource.uri must not be empty";
      return block.uri.startsWith(FILE_REFERENCE_SCHEME) &&
        parseFileReference(block.uri) === undefined
        ? "resource.uri starts with files: but is not a valid file reference"
        : undefined;
    case "html":
      if ((block.html ?? "") === "" && (block.url ?? "") === "")
        return "an html block needs a non-empty html or url";
      if (
        block.html !== undefined &&
        new TextEncoder().encode(block.html).length > MAX_HTML_BLOCK_BYTES
      )
        return `inline html is over ${MAX_HTML_BLOCK_BYTES} UTF-8 bytes`;
      return undefined;
    default:
      return undefined;
  }
}

/** True when every content block a command carries keeps the block rules. */
function commandContentValid(payload: CommandPayload): boolean {
  const content =
    payload.type === "prompt" ||
    payload.type === "steer" ||
    payload.type === "respond"
      ? payload.content
      : undefined;
  return (content ?? []).every(
    (block) => contentBlockViolation(block) === undefined,
  );
}

/** Parses an array of content blocks, dropping blocks of an unknown type. */
function parseContent(value: JsonValue): ContentBlock[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const blocks: ContentBlock[] = [];
  for (const item of value) {
    const block = parseContentBlock(item);
    if (block === undefined) return undefined;
    if (block !== null) blocks.push(block);
  }
  return blocks;
}

/** True when every block of a raw command's content has a v1 type, so no
 * block was dropped on the way in. A command is held to the closed block
 * vocabulary; a log is not. */
function rawContentKnown(payload: JsonValue | undefined): boolean {
  if (!isJsonObject(payload) || !Array.isArray(payload.content)) return true;
  return payload.content.every(
    (block) =>
      isJsonObject(block) &&
      isJsonString(block.type) &&
      CONTENT_BLOCK_TYPES.includes(block.type),
  );
}

/** Parses an optional sender envelope. */
function parseSender(value: JsonValue): Sender | undefined {
  if (!isJsonObject(value) || !isJsonString(value.kind)) return undefined;
  const handle = optionalString(value, "handle");
  if (!handle.valid) return undefined;
  const sender: Sender = { kind: value.kind };
  if (handle.value !== undefined) sender.handle = handle.value;
  return Object.defineProperties(
    sender,
    Object.getOwnPropertyDescriptors(value),
  );
}

/** Parses token usage counters. */
function parseUsage(value: JsonValue): Usage | undefined {
  if (!isJsonObject(value)) return undefined;
  const inputTokens = optionalNonNegativeInteger(value, "inputTokens");
  const outputTokens = optionalNonNegativeInteger(value, "outputTokens");
  if (!inputTokens.valid || !outputTokens.valid) return undefined;
  const usage: Usage = {};
  if (inputTokens.value !== undefined) usage.inputTokens = inputTokens.value;
  if (outputTokens.value !== undefined) usage.outputTokens = outputTokens.value;
  return usage;
}

/** Parses a structured protocol error. */
function parseErrorInfo(value: JsonValue): ErrorInfo | undefined {
  if (
    !isJsonObject(value) ||
    !isJsonString(value.code) ||
    !isJsonString(value.message)
  ) {
    return undefined;
  }
  const recoverable = optionalBoolean(value, "recoverable");
  if (!recoverable.valid) return undefined;
  const details = value.details;
  if (details !== undefined && !isJsonObject(details)) return undefined;
  const info: ErrorInfo = { code: value.code, message: value.message };
  if (recoverable.value !== undefined) info.recoverable = recoverable.value;
  if (details !== undefined) info.details = details;
  return info;
}

/** Parses one turn artifact. */
function parseArtifact(value: JsonValue): Artifact | undefined {
  if (!isJsonObject(value)) return undefined;
  const name = optionalString(value, "name");
  const description = optionalString(value, "description");
  const content = parseContent(value.content ?? null);
  if (!name.valid || !description.valid || content === undefined) {
    return undefined;
  }
  const artifact: Artifact = { content };
  if (name.value !== undefined) artifact.name = name.value;
  if (description.value !== undefined) artifact.description = description.value;
  return artifact;
}

/** Parses fields shared by prompt and steer payloads. */
function parseContentCommand(
  value: JsonObject,
  type: "prompt" | "steer",
): CommandPayload | undefined {
  if (!isJsonString(value.turnId)) return undefined;
  const content = parseContent(value.content ?? null);
  if (content === undefined) return undefined;
  return { type, turnId: value.turnId, content };
}

/** Parses one command payload from an external request. */
function parseCommandPayload(value: JsonValue): CommandPayload | undefined {
  const parsed = parseKnownCommandPayload(value);
  if (parsed === undefined || !isJsonObject(value)) return undefined;
  return Object.defineProperties(
    parsed,
    Object.getOwnPropertyDescriptors(value),
  );
}

/** One decoder per command type. The record is exhaustive over the closed
 * command union, so a new command type fails the build until it has a decoder. */
const COMMAND_PARSERS = {
  prompt: (value) => parseContentCommand(value, "prompt"),
  steer: (value) => parseContentCommand(value, "steer"),
  cancel: (value) =>
    isJsonString(value.turnId)
      ? { type: "cancel", turnId: value.turnId }
      : undefined,
  respond: parseRespondCommand,
  custom: parseCustomCommand,
  sceneRejected: parseSceneRejectedCommand,
  addFile: parseAddFileCommand,
  removeFile: parseRemoveFileCommand,
  recheck: parseRecheckCommand,
} satisfies Record<
  CommandPayload["type"],
  (value: JsonObject) => CommandPayload | undefined
>;

/** Validates known command fields before preserving the complete accepted command. */
function parseKnownCommandPayload(
  value: JsonValue,
): CommandPayload | undefined {
  if (!isJsonObject(value) || !isJsonString(value.type)) return undefined;
  if (!isCommandType(value.type)) return undefined;
  return COMMAND_PARSERS[value.type](value);
}

/** Narrows a wire tag to the closed command vocabulary. */
function isCommandType(type: string): type is CommandPayload["type"] {
  return Object.hasOwn(COMMAND_PARSERS, type);
}

/** Parses scene-bound input; identifiers and data use the scene byte bounds,
 * and the command's own keys are checked like the keys inside its data. */
function parseCustomCommand(value: JsonObject): CommandPayload | undefined {
  if (
    hasPrototypeKey(value) ||
    !validSceneIdentifier(value.turnId) ||
    !validSceneIdentifier(value.sceneId) ||
    !validSceneIdentifier(value.name) ||
    !validSceneJson(value.data)
  )
    return undefined;
  return {
    type: "custom",
    turnId: value.turnId,
    sceneId: value.sceneId,
    name: value.name,
    data: value.data,
  };
}

/** Parses a local decline. It is not turn work, so a `turnId` is refused. */
function parseSceneRejectedCommand(
  value: JsonObject,
): CommandPayload | undefined {
  if (
    hasPrototypeKey(value) ||
    !validSceneIdentifier(value.sceneId) ||
    (value.reason !== "user-declined" &&
      value.reason !== "bundle-unsupported") ||
    value.turnId !== undefined
  )
    return undefined;
  return {
    type: "sceneRejected",
    sceneId: value.sceneId,
    reason: value.reason,
  };
}

/** Parses `addFile`: a valid path in the upload folder and a lowercase
 * SHA-256. It is not turn work, so a `turnId` is refused. */
function parseAddFileCommand(value: JsonObject): CommandPayload | undefined {
  if (
    !isJsonString(value.path) ||
    !validFilePath(value.path) ||
    !isUploadPath(value.path) ||
    !isJsonString(value.sha256) ||
    !isSha256Hex(value.sha256) ||
    value.turnId !== undefined
  )
    return undefined;
  return { type: "addFile", path: value.path, sha256: value.sha256 };
}

/** Parses `removeFile`: a valid path in the upload folder, and no `turnId`. */
function parseRemoveFileCommand(value: JsonObject): CommandPayload | undefined {
  if (
    !isJsonString(value.path) ||
    !validFilePath(value.path) ||
    !isUploadPath(value.path) ||
    value.turnId !== undefined
  )
    return undefined;
  return { type: "removeFile", path: value.path };
}

/** Parses `recheck`: a non-empty `blockId`, and no `turnId` (it is not turn
 * work). Whether the block is open is the engine's check. */
function parseRecheckCommand(value: JsonObject): CommandPayload | undefined {
  if (
    !isJsonString(value.blockId) ||
    value.blockId === "" ||
    value.turnId !== undefined
  )
    return undefined;
  return { type: "recheck", blockId: value.blockId };
}

/** Parses a correlated response with optional decision and content. */
function parseRespondCommand(value: JsonObject): CommandPayload | undefined {
  if (!isJsonString(value.correlationId)) return undefined;
  const content =
    value.content === undefined ? undefined : parseContent(value.content);
  const decision = optionalString(value, "decision");
  if (
    (value.content !== undefined && content === undefined) ||
    !decision.valid
  ) {
    return undefined;
  }
  const payload: CommandPayload = {
    type: "respond",
    correlationId: value.correlationId,
  };
  if (content !== undefined) payload.content = content;
  if (decision.value !== undefined) payload.decision = decision.value;
  return payload;
}

/** Parses a session-state payload shared by HTTP and SSE responses. */
export function parseSessionState(value: JsonValue): SessionState | undefined {
  if (
    !isJsonObject(value) ||
    !isJsonString(value.sessionId) ||
    !isJsonNonNegativeInteger(value.lastSequence) ||
    !isJsonBoolean(value.isStreaming)
  ) {
    return undefined;
  }
  const hydration = parseHydrationMode(value.hydration ?? null);
  const title = optionalString(value, "title");
  const createdAt = optionalString(value, "createdAt");
  if (hydration === undefined || !title.valid || !createdAt.valid) {
    return undefined;
  }
  const state: SessionState = {
    sessionId: value.sessionId,
    hydration,
    lastSequence: value.lastSequence,
    isStreaming: value.isStreaming,
  };
  if (title.value !== undefined) state.title = title.value;
  if (createdAt.value !== undefined) state.createdAt = createdAt.value;
  return state;
}

/** How a reader treats an event (Portal.md, "Scene bundles", "Old
 * `{ base64 }` entries"). */
export interface EventParseOptions {
  /** True for a reader of a stored log: a client on replay, an engine on
   * hydration or adoption. It keeps a `setScene` with an old `{ base64 }`
   * bundle entry, which a check of a new event refuses, and checks scene
   * events against the `SCENE_STORED_*` limits (Portal.md, "Scene limits",
   * "Stored logs"). Default false. */
  stored?: boolean;
}

/** Parses an event payload from the durable log or an SSE frame. */
function parseEventPayload(
  value: JsonValue,
  options: EventParseOptions = {},
): EventPayload | undefined {
  if (!isJsonObject(value) || !isJsonString(value.type)) return undefined;
  switch (value.type) {
    case "echoCommand":
      return parseEchoCommand(value);
    case "checkpoint":
      return parseCheckpoint(value);
    case "sessionState":
      return parseSessionStateEvent(value);
    case "turnStart":
      return isJsonString(value.turnId)
        ? { type: "turnStart", turnId: value.turnId }
        : undefined;
    case "turnEnd":
      return parseTurnEnd(value);
    case "messageStart":
      return parseMessageStart(value);
    case "messageEnd":
      return parseMessageEnd(value);
    case "thinkingEnd":
      return parseThinkingEnd(value);
    case "toolCall":
      return parseToolCall(value);
    case "request":
      return parseRequestEvent(value);
    case "blocked":
      return parseBlockedEvent(value);
    case "unblocked":
      return parseUnblockedEvent(value);
    case "notice":
      return parseNotice(value);
    case "errorEvent":
      return parseErrorEvent(value);
    case "textDelta":
      return parseTextDelta(value);
    case "thinkingDelta":
      return parseThinkingDelta(value);
    case "catchUp":
      return parseCatchUp(value);
    case "fileAdded":
      return parseFileAdded(value);
    case "fileRemoved":
      return isJsonString(value.path) && validFilePath(value.path)
        ? { type: "fileRemoved", path: value.path }
        : undefined;
    default:
      return parseSceneEventPayload(value, options);
  }
}

/** Parses one file version's facts: a valid path, a lowercase SHA-256, a
 * non-negative size, and a `type/subtype` media type. The shape of a
 * `fileAdded` payload and of an `UploadedFile`. */
function parseFileFacts(value: JsonObject): UploadedFile | undefined {
  if (
    !isJsonString(value.path) ||
    !validFilePath(value.path) ||
    !isJsonString(value.sha256) ||
    !isSha256Hex(value.sha256) ||
    !isJsonNonNegativeInteger(value.size) ||
    !isJsonString(value.mimeType) ||
    !isMediaType(value.mimeType)
  )
    return undefined;
  return {
    path: value.path,
    sha256: value.sha256,
    size: value.size,
    mimeType: value.mimeType,
  };
}

/** Parses a `fileAdded` payload. */
function parseFileAdded(value: JsonObject): EventPayload | undefined {
  const facts = parseFileFacts(value);
  return facts === undefined ? undefined : { type: "fileAdded", ...facts };
}

/** Parses the answer to an upload (`UploadedFile`). */
export function parseUploadedFile(value: JsonValue): UploadedFile | undefined {
  return isJsonObject(value) ? parseFileFacts(value) : undefined;
}

/** Parses one entry of a file list. */
function parseFileListEntry(value: JsonValue): FileListEntry | undefined {
  if (!isJsonObject(value)) return undefined;
  const facts = parseFileFacts(value);
  const sender =
    value.sender === undefined ? undefined : parseSender(value.sender);
  const createdAt = optionalString(value, "createdAt");
  if (
    facts === undefined ||
    !isJsonNonNegativeInteger(value.sequence) ||
    (value.sender !== undefined && sender === undefined) ||
    !createdAt.valid
  )
    return undefined;
  const entry: FileListEntry = {
    ...facts,
    sender: sender ?? { kind: "agent" },
    sequence: value.sequence,
  };
  if (createdAt.value !== undefined) entry.createdAt = createdAt.value;
  return entry;
}

/** Parses one page of `GET /sessions/{id}/files`. */
export function parseFileList(value: JsonValue): FileList | undefined {
  if (!isJsonObject(value)) return undefined;
  const files = parseArray(value.files ?? null, parseFileListEntry);
  const nextCursor = optionalString(value, "nextCursor");
  if (files === undefined || !nextCursor.valid) return undefined;
  const list: FileList = { files };
  if (nextCursor.value !== undefined) list.nextCursor = nextCursor.value;
  return list;
}

/** Validates scene source and state on both the wire and the harness emit boundary. */
export function parseSceneEventPayload(
  value: JsonValue | SceneEventPayload,
  options: EventParseOptions = {},
): SceneEventPayload | undefined {
  if (!isJsonObject(value) || !validSceneIdentifier(value.sceneId))
    return undefined;
  if (value.turnId !== undefined && !validSceneIdentifier(value.turnId))
    return undefined;
  const turn = value.turnId === undefined ? {} : { turnId: value.turnId };
  if (value.type === "removeScene")
    return { type: "removeScene", sceneId: value.sceneId, ...turn };
  if (value.type === "setSceneView") {
    if (!isSceneView(value.view)) return undefined;
    return {
      type: "setSceneView",
      sceneId: value.sceneId,
      view: value.view,
      ...turn,
    };
  }
  if (value.type === "custom") {
    if (!validSceneIdentifier(value.name) || !validSceneJson(value.data))
      return undefined;
    return {
      type: "custom",
      sceneId: value.sceneId,
      name: value.name,
      data: value.data,
      ...turn,
    };
  }
  return parseSetScene(value, value.sceneId, turn, options);
}

/** Validates immutable document source and its optional initial state. */
function parseSetScene(
  value: JsonObject,
  sceneId: string,
  turn: { turnId?: string },
  options: EventParseOptions,
): SceneEventPayload | undefined {
  if (value.type !== "setScene") return undefined;
  const source = parseSceneSource(value, options);
  if (source === undefined) return undefined;
  if (
    value.title !== undefined &&
    !validSceneString(value.title, SCENE_IDENTIFIER_MAX_BYTES, true)
  )
    return undefined;
  if (value.initialState !== undefined && !validSceneJson(value.initialState))
    return undefined;
  if (value.view !== undefined && !isSceneView(value.view)) return undefined;
  const csp = value.csp === undefined ? undefined : parseSceneCsp(value.csp);
  if (value.csp !== undefined && csp === undefined) return undefined;
  const fileAccess =
    value.fileAccess === undefined
      ? undefined
      : parseSceneFileAccess(value.fileAccess);
  if (value.fileAccess !== undefined && fileAccess === undefined)
    return undefined;
  if (bundleNamesUploads(source) && !sceneFileAccessIncludesUploads(fileAccess))
    return undefined;
  const event: SceneEventPayload = {
    type: "setScene",
    sceneId,
    ...source,
    ...turn,
  };
  if (value.title !== undefined) event.title = value.title;
  if (value.initialState !== undefined) event.initialState = value.initialState;
  if (value.view !== undefined) event.view = value.view;
  if (csp !== undefined) event.csp = csp;
  if (fileAccess !== undefined) event.fileAccess = fileAccess;
  return event;
}

/** True when a bundle has a `file` entry under `uploads/`, which needs
 * `uploads/` in the event's `fileAccess` (Portal.md, "Scene bundles"). */
function bundleNamesUploads(source: SceneSource): boolean {
  return Object.values(source.files ?? {}).some((file) => {
    const reference =
      file.file === undefined ? undefined : parseFileReference(file.file);
    return reference !== undefined && isUploadPath(reference.path);
  });
}

/** Reads exactly one source arm: a document, or a valid bundle. */
function parseSceneSource(
  value: JsonObject,
  options: EventParseOptions,
): SceneSource | undefined {
  const bundle = value.entry !== undefined || value.files !== undefined;
  if (value.html !== undefined) {
    return !bundle && validSceneHtml(value.html, options)
      ? { html: value.html }
      : undefined;
  }
  if (!isJsonString(value.entry)) return undefined;
  const files = parseSceneBundle(value.entry, value.files, options);
  return files === undefined ? undefined : { entry: value.entry, files };
}

/** True for one of the closed v1 scene views. */
function isSceneView(value: JsonValue | undefined): value is SceneView {
  return value === "scene" || value === "chat";
}

/** Validates an accepted command while preserving all nested extension fields. */
function parseEchoCommand(value: JsonObject): EventPayload | undefined {
  const command = parseCommandPayload(value.command ?? null);
  if (command === undefined || !isJsonObject(value.command)) return undefined;
  return {
    ...value,
    type: "echoCommand",
    command: Object.defineProperties(
      command,
      Object.getOwnPropertyDescriptors(value.command),
    ),
  };
}

/** Wraps a validated session state as an event. */
function parseSessionStateEvent(value: JsonObject): EventPayload | undefined {
  const state = parseSessionState(value.state ?? null);
  return state === undefined ? undefined : { type: "sessionState", state };
}

/** Parses the identity of a newly opened assistant message. */
function parseMessageStart(value: JsonObject): EventPayload | undefined {
  if (!isJsonString(value.turnId) || !isJsonString(value.messageId))
    return undefined;
  return {
    type: "messageStart",
    turnId: value.turnId,
    messageId: value.messageId,
  };
}

/** Validates checkpoint strings: well-formed Unicode (every string has a
 * UTF-8 encoding) and no U+0000, which common JSON stores refuse, so any relay
 * can persist the event (Portal.md, "Checkpoints"). */
function validCheckpointString(
  value: JsonValue | undefined,
  maxBytes: number,
): value is string {
  return (
    isJsonString(value) &&
    isWellFormedUnicode(value) &&
    !value.includes("\0") &&
    new TextEncoder().encode(value).length <= maxBytes
  );
}

/** Parses bounded checkpoint state without interpreting harness data. */
function parseCheckpoint(value: JsonObject): CheckpointEvent | undefined {
  const data = optionalString(value, "data");
  const sourceDigest = optionalString(value, "sourceDigest");
  if (
    !sourceDigest.valid ||
    (sourceDigest.value !== undefined &&
      (sourceDigest.value.length === 0 ||
        !validCheckpointString(
          sourceDigest.value,
          CHECKPOINT_SOURCE_DIGEST_MAX_BYTES,
        ))) ||
    !validCheckpointString(value.checkpointId, Number.MAX_SAFE_INTEGER) ||
    value.checkpointId.length === 0 ||
    !isJsonNonNegativeInteger(value.throughSequence) ||
    value.throughSequence === 0 ||
    !validCheckpointString(value.summary, CHECKPOINT_SUMMARY_MAX_BYTES) ||
    isBlankText(value.summary) ||
    !data.valid ||
    (data.value !== undefined &&
      !validCheckpointString(data.value, CHECKPOINT_DATA_MAX_BYTES))
  )
    return undefined;
  const checkpoint: CheckpointEvent = {
    type: "checkpoint",
    checkpointId: value.checkpointId,
    throughSequence: value.throughSequence,
    summary: value.summary,
  };
  if (data.value !== undefined) checkpoint.data = data.value;
  if (sourceDigest.value !== undefined)
    checkpoint.sourceDigest = sourceDigest.value;
  return checkpoint;
}

/** Parses a terminal turn event. */
function parseTurnEnd(value: JsonObject): EventPayload | undefined {
  if (!isJsonString(value.turnId) || !isJsonString(value.stopReason)) {
    return undefined;
  }
  const usage = value.usage === undefined ? undefined : parseUsage(value.usage);
  const error =
    value.error === undefined ? undefined : parseErrorInfo(value.error);
  const artifacts =
    value.artifacts === undefined
      ? undefined
      : parseArray(value.artifacts, parseArtifact);
  if (
    (value.usage !== undefined && usage === undefined) ||
    (value.error !== undefined && error === undefined) ||
    (value.artifacts !== undefined && artifacts === undefined)
  ) {
    return undefined;
  }
  const event: EventPayload = {
    type: "turnEnd",
    turnId: value.turnId,
    stopReason: value.stopReason,
  };
  if (usage !== undefined) event.usage = usage;
  if (error !== undefined) event.error = error;
  if (artifacts !== undefined) event.artifacts = artifacts;
  return event;
}

/** Parses a terminal message event. */
function parseMessageEnd(value: JsonObject): EventPayload | undefined {
  if (!isJsonString(value.turnId) || !isJsonString(value.messageId)) {
    return undefined;
  }
  const content = parseContent(value.content ?? null);
  if (content === undefined) return undefined;
  return {
    type: "messageEnd",
    turnId: value.turnId,
    messageId: value.messageId,
    content,
  };
}

/** Parses a tool-call lifecycle event. */
function parseToolCall(value: JsonObject): EventPayload | undefined {
  if (
    !isJsonString(value.turnId) ||
    !isJsonString(value.toolCallId) ||
    !isJsonString(value.toolName) ||
    !isJsonString(value.status)
  ) {
    return undefined;
  }
  const title = optionalString(value, "title");
  const isError = optionalBoolean(value, "isError");
  const input = optionalObject(value, "input");
  const output = optionalObject(value, "output");
  const content =
    value.content === undefined ? undefined : parseContent(value.content);
  if (
    !title.valid ||
    !isError.valid ||
    !input.valid ||
    !output.valid ||
    (value.content !== undefined && content === undefined)
  ) {
    return undefined;
  }
  const event: EventPayload = {
    type: "toolCall",
    turnId: value.turnId,
    toolCallId: value.toolCallId,
    toolName: value.toolName,
    status: value.status,
  };
  if (title.value !== undefined) event.title = title.value;
  if (input.value !== undefined) event.input = input.value;
  if (output.value !== undefined) event.output = output.value;
  if (content !== undefined) event.content = content;
  if (isError.value !== undefined) event.isError = isError.value;
  return event;
}

/** Parses an elicitation request event. */
function parseRequestEvent(value: JsonObject): EventPayload | undefined {
  if (!isJsonString(value.turnId) || !isJsonString(value.kind)) {
    return undefined;
  }
  if (value.payload !== undefined && !isJsonObject(value.payload)) {
    return undefined;
  }
  const event: EventPayload = {
    type: "request",
    turnId: value.turnId,
    kind: value.kind,
  };
  if (value.payload !== undefined && isJsonObject(value.payload)) {
    event.payload = value.payload;
  }
  return event;
}

/** Parses a `blocked` event: a non-empty `blockId`, a `kind`, and the
 * optional turn, call, and payload. */
function parseBlockedEvent(value: JsonObject): EventPayload | undefined {
  if (
    !isJsonString(value.blockId) ||
    value.blockId === "" ||
    !isJsonString(value.kind)
  )
    return undefined;
  const turnId = optionalString(value, "turnId");
  const toolCallId = optionalString(value, "toolCallId");
  const toolName = optionalString(value, "toolName");
  const payload = optionalObject(value, "payload");
  if (!turnId.valid || !toolCallId.valid || !toolName.valid || !payload.valid)
    return undefined;
  const event: EventPayload = {
    type: "blocked",
    blockId: value.blockId,
    kind: value.kind,
  };
  if (turnId.value !== undefined) event.turnId = turnId.value;
  if (toolCallId.value !== undefined) event.toolCallId = toolCallId.value;
  if (toolName.value !== undefined) event.toolName = toolName.value;
  if (payload.value !== undefined) event.payload = payload.value;
  return event;
}

/** Parses an `unblocked` event: the block, its kind and outcome, the
 * optional call, and the optional result (the fields of a terminal call). */
function parseUnblockedEvent(value: JsonObject): EventPayload | undefined {
  if (
    !isJsonString(value.blockId) ||
    value.blockId === "" ||
    !isJsonString(value.kind) ||
    !isJsonString(value.outcome)
  )
    return undefined;
  const toolCallId = optionalString(value, "toolCallId");
  const toolName = optionalString(value, "toolName");
  if (!toolCallId.valid || !toolName.valid) return undefined;
  const event: EventPayload = {
    type: "unblocked",
    blockId: value.blockId,
    kind: value.kind,
    outcome: value.outcome,
  };
  if (toolCallId.value !== undefined) event.toolCallId = toolCallId.value;
  if (toolName.value !== undefined) event.toolName = toolName.value;
  if (value.result !== undefined) {
    if (!isJsonObject(value.result)) return undefined;
    const output = optionalObject(value.result, "output");
    const isError = optionalBoolean(value.result, "isError");
    const content =
      value.result.content === undefined
        ? undefined
        : parseContent(value.result.content);
    if (
      !output.valid ||
      !isError.valid ||
      (value.result.content !== undefined && content === undefined)
    )
      return undefined;
    const result: BlockResult = {};
    if (output.value !== undefined) result.output = output.value;
    if (content !== undefined) result.content = content;
    if (isError.value !== undefined) result.isError = isError.value;
    event.result = result;
  }
  return event;
}

/** Parses a notice event. */
function parseNotice(value: JsonObject): EventPayload | undefined {
  if (
    !isJsonString(value.kind) ||
    !isJsonString(value.message) ||
    (value.level !== "info" &&
      value.level !== "warning" &&
      value.level !== "error")
  ) {
    return undefined;
  }
  if (value.details !== undefined && !isJsonObject(value.details)) {
    return undefined;
  }
  const event: EventPayload = {
    type: "notice",
    kind: value.kind,
    level: value.level,
    message: value.message,
  };
  if (value.details !== undefined && isJsonObject(value.details)) {
    event.details = value.details;
  }
  return event;
}

/** Parses an asynchronous protocol error event. */
function parseErrorEvent(value: JsonObject): EventPayload | undefined {
  if (!isJsonString(value.code) || !isJsonString(value.message)) {
    return undefined;
  }
  const recoverable = optionalBoolean(value, "recoverable");
  const turnId = optionalString(value, "turnId");
  const details = optionalObject(value, "details");
  if (!recoverable.valid || !turnId.valid || !details.valid) return undefined;
  const event: EventPayload = {
    type: "errorEvent",
    code: value.code,
    message: value.message,
  };
  if (recoverable.value !== undefined) event.recoverable = recoverable.value;
  if (turnId.value !== undefined) event.turnId = turnId.value;
  if (details.value !== undefined) event.details = details.value;
  return event;
}

/** Parses a transient text delta. */
function parseTextDelta(value: JsonObject): EventPayload | undefined {
  if (
    !isJsonString(value.turnId) ||
    !isJsonString(value.messageId) ||
    !isJsonNonNegativeInt32(value.contentIndex) ||
    !isJsonString(value.text)
  ) {
    return undefined;
  }
  return {
    type: "textDelta",
    turnId: value.turnId,
    messageId: value.messageId,
    contentIndex: value.contentIndex,
    text: value.text,
  };
}

/** Parses a transient thinking delta. */
function parseThinkingDelta(value: JsonObject): EventPayload | undefined {
  if (
    !isJsonString(value.turnId) ||
    !isJsonString(value.messageId) ||
    !isJsonString(value.text)
  ) {
    return undefined;
  }
  return {
    type: "thinkingDelta",
    turnId: value.turnId,
    messageId: value.messageId,
    text: value.text,
  };
}

/** Parses the durable thinkingEnd: the same shape as a thinking delta, but
 * it carries the message's complete trace and is sequenced. */
function parseThinkingEnd(value: JsonObject): EventPayload | undefined {
  if (
    !isJsonString(value.turnId) ||
    !isJsonString(value.messageId) ||
    !isJsonString(value.text)
  ) {
    return undefined;
  }
  return {
    type: "thinkingEnd",
    turnId: value.turnId,
    messageId: value.messageId,
    text: value.text,
  };
}

/** Parses one catch-up message buffer. */
function parseCatchUpMessage(
  value: JsonValue,
): { messageId: string; contentIndex: number; text: string } | undefined {
  if (
    !isJsonObject(value) ||
    !isJsonString(value.messageId) ||
    !isJsonNonNegativeInt32(value.contentIndex) ||
    !isJsonString(value.text)
  ) {
    return undefined;
  }
  return {
    messageId: value.messageId,
    contentIndex: value.contentIndex,
    text: value.text,
  };
}

/** Parses a catch-up event. */
function parseCatchUp(value: JsonObject): EventPayload | undefined {
  if (!isJsonString(value.turnId)) return undefined;
  const messages = parseArray(value.messages ?? null, parseCatchUpMessage);
  if (messages === undefined) return undefined;
  return { type: "catchUp", turnId: value.turnId, messages };
}

/** Parses one complete Portal event envelope. By default it checks the
 * event as a new one; pass `{ stored: true }` to read a stored log. */
export function parseAgentEvent(
  value: JsonValue,
  options: EventParseOptions = {},
): AgentEvent | undefined {
  return parseCanonicalAgentEvent(
    convertLegacyAgentEvent(value, options) ?? null,
    options,
  );
}

/** Decodes the canonical wire contract without invoking legacy conversion. */
function parseCanonicalAgentEvent(
  value: JsonValue,
  options: EventParseOptions = {},
): AgentEvent | undefined {
  if (!isJsonObject(value) || !isJsonString(value.sessionId)) {
    return undefined;
  }
  const payload = parseEventPayload(value.payload ?? null, options);
  const sequence = optionalNonNegativeInteger(value, "sequence");
  const createdAt = optionalString(value, "createdAt");
  const correlationId = optionalString(value, "correlationId");
  const commandId = optionalString(value, "commandId");
  const sender =
    value.sender === undefined ? undefined : parseSender(value.sender);
  if (
    payload === undefined ||
    !sequence.valid ||
    !createdAt.valid ||
    !correlationId.valid ||
    !commandId.valid ||
    (value.sender !== undefined && sender === undefined)
  ) {
    return undefined;
  }
  if (
    !validDurablePayload(
      value,
      payload,
      sequence.value,
      commandId.value,
      options,
    )
  )
    return undefined;
  const event: AgentEvent = { ...value, sessionId: value.sessionId, payload };
  if (sequence.value !== undefined) event.sequence = sequence.value;
  if (createdAt.value !== undefined) event.createdAt = createdAt.value;
  if (correlationId.value !== undefined) {
    event.correlationId = correlationId.value;
  }
  if (commandId.value !== undefined) event.commandId = commandId.value;
  if (sender !== undefined) event.sender = sender;
  return event;
}

/** The durable scene output payload types: lifecycle, view, and state. */
const SCENE_OUTPUT_TYPES: readonly string[] = [
  "setScene",
  "custom",
  "setSceneView",
  "removeScene",
];

/** True for the payloads whose serialized event the scene wire bound covers:
 * scene lifecycle and output, and the echo of a scene command. */
function sceneBound(payload: EventPayload): boolean {
  if (SCENE_OUTPUT_TYPES.includes(payload.type)) return true;
  return (
    payload.type === "echoCommand" &&
    (payload.command.type === "custom" ||
      payload.command.type === "sceneRejected")
  );
}

/** Validates durable-only payload relationships against their envelope, and
 * bounds a scene event as a whole: the envelope keeps unknown fields, so the
 * raw object is what is measured. A stored log is bounded by
 * `SCENE_STORED_EVENT_MAX_WIRE_BYTES`. */
function validDurablePayload(
  value: JsonObject,
  payload: EventPayload,
  sequence: number | undefined,
  commandId: string | undefined,
  options: EventParseOptions,
): boolean {
  if (sceneBound(payload) && !validSceneWireBytes(value, options)) return false;
  if (
    SCENE_OUTPUT_TYPES.includes(payload.type) ||
    payload.type === "fileAdded" ||
    payload.type === "fileRemoved"
  )
    return sequence !== undefined && sequence > 0 && commandId === undefined;
  if (payload.type === "checkpoint")
    return sequence !== undefined && payload.throughSequence < sequence;
  if (payload.type === "echoCommand")
    return validEchoEnvelope(payload.command, sequence, commandId);
  return true;
}

/** An accepted command is durable and carries its command ID. A scene command's
 * ID keeps the same byte bound in an adopted log as at live ingress. */
function validEchoEnvelope(
  command: CommandPayload,
  sequence: number | undefined,
  commandId: string | undefined,
): boolean {
  if (sequence === undefined || sequence <= 0) return false;
  if (commandId === undefined || commandId.length === 0) return false;
  if (command.type !== "custom" && command.type !== "sceneRejected")
    return true;
  return validSceneIdentifier(commandId);
}

/** Parses an array of Portal events of a stored log (a seed). */
function parseAgentEvents(value: JsonValue): AgentEvent[] | undefined {
  return parseArray(value, (item) => parseAgentEvent(item, { stored: true }));
}

/** Parses one command request envelope. */
export function parseCommandRequest(
  value: JsonValue,
): CommandRequest | undefined {
  if (!isJsonObject(value) || !isJsonString(value.commandId)) {
    return undefined;
  }
  const expiresAt = optionalString(value, "expiresAt");
  const sender =
    value.sender === undefined ? undefined : parseSender(value.sender);
  const payload = parseCommandPayload(value.payload ?? null);
  if (
    !expiresAt.valid ||
    (value.sender !== undefined && sender === undefined) ||
    payload === undefined ||
    !rawContentKnown(value.payload) ||
    !commandContentValid(payload)
  ) {
    return undefined;
  }
  if (
    (payload.type === "custom" || payload.type === "sceneRejected") &&
    (!validSceneIdentifier(value.commandId) || !validSceneWireBytes(value))
  )
    return undefined;
  const command: CommandRequest = {
    commandId: value.commandId,
    payload,
  };
  if (expiresAt.value !== undefined) command.expiresAt = expiresAt.value;
  if (sender !== undefined) command.sender = sender;
  return command;
}

/** Parses optional client identity fields independently of session adoption. */
function parseClientInfo(value: JsonValue): CreateSessionRequest["clientInfo"] {
  if (!isJsonObject(value)) return undefined;
  const platform = optionalString(value, "platform");
  const uuid = optionalString(value, "uuid");
  if (!platform.valid || !uuid.valid) return undefined;
  const info: NonNullable<CreateSessionRequest["clientInfo"]> = {};
  if (platform.value !== undefined) info.platform = platform.value;
  if (uuid.value !== undefined) info.uuid = uuid.value;
  return info;
}

/** Parses a create-session request body. */
export function parseCreateSessionRequest(
  value: JsonValue,
): CreateSessionRequest | undefined {
  if (!isJsonObject(value)) return undefined;
  const clientInfo =
    value.clientInfo === undefined
      ? undefined
      : parseClientInfo(value.clientInfo);
  if (value.clientInfo !== undefined && clientInfo === undefined)
    return undefined;
  const events =
    value.events === undefined ? undefined : parseAgentEvents(value.events);
  if (value.events !== undefined && events === undefined) return undefined;
  const lastSequence = optionalNonNegativeInteger(value, "lastSequence");
  if (!lastSequence.valid) return undefined;
  const request: CreateSessionRequest = {};
  if (clientInfo !== undefined) request.clientInfo = clientInfo;
  if (events !== undefined) request.events = events;
  if (lastSequence.value !== undefined) {
    request.lastSequence = lastSequence.value;
  }
  return request;
}

/** Parses a hydrate-session request body. */
export function parseHydrateSessionRequest(
  value: JsonValue,
): HydrateSessionRequest | undefined {
  if (!isJsonObject(value)) return undefined;
  const events =
    value.events === undefined ? undefined : parseAgentEvents(value.events);
  if (value.events !== undefined && events === undefined) return undefined;
  const lastSequence = optionalNonNegativeInteger(value, "lastSequence");
  if (!lastSequence.valid) return undefined;
  const request: HydrateSessionRequest = {};
  if (value.suppressOpening !== undefined) {
    if (!isJsonBoolean(value.suppressOpening)) return undefined;
    request.suppressOpening = value.suppressOpening;
  }
  if (events !== undefined) request.events = events;
  if (lastSequence.value !== undefined) {
    request.lastSequence = lastSequence.value;
  }
  if (value.coveredPrefix !== undefined) {
    if (value.coveredPrefix !== "omitted") return undefined;
    request.coveredPrefix = "omitted";
  }
  return request;
}

/** Parses a command acknowledgement. */
export function parseCommandAck(value: JsonValue): CommandAck | undefined {
  if (
    !isJsonObject(value) ||
    !isJsonString(value.commandId) ||
    !isJsonNonNegativeInteger(value.sequence)
  ) {
    return undefined;
  }
  return { commandId: value.commandId, sequence: value.sequence };
}

/** Parses a typed protocol error response. */
export function parseProtocolErrorBody(
  value: JsonValue,
): ProtocolErrorBody | undefined {
  if (!isJsonObject(value) || !isJsonObject(value.error)) return undefined;
  if (!isJsonString(value.error.code) || !isJsonString(value.error.message)) {
    return undefined;
  }
  const serverTime = optionalString(value.error, "serverTime");
  const idFloor = optionalString(value.error, "idFloor");
  if (!serverTime.valid || !idFloor.valid) return undefined;
  const error: ProtocolErrorBody["error"] = {
    code: value.error.code,
    message: value.error.message,
  };
  if (serverTime.value !== undefined) error.serverTime = serverTime.value;
  if (idFloor.value !== undefined) error.idFloor = idFloor.value;
  return { error };
}

/** Parses the payload of an `authorization` request, or undefined when it is
 * malformed. Unknown fields are dropped. */
export function parseAuthorizationRequest(
  value: JsonValue | undefined,
): AuthorizationRequestPayload | undefined {
  if (!isJsonObject(value)) return undefined;
  const { scope } = value;
  const reason = optionalString(value, "reason");
  if (!isJsonString(scope) || !isScopeString(scope) || !reason.valid) {
    return undefined;
  }
  const payload: AuthorizationRequestPayload = { scope };
  if (reason.value !== undefined) payload.reason = reason.value;
  return payload;
}

/**
 * Wraps a legacy flat command echo (`{ type: "prompt", ... }` as the event
 * payload) in `echoCommand`, keeping the envelope and every unknown field. A
 * compatibility helper for logs written before the wrapped echo, not part of
 * the protocol (portal/specs/CHANGELOG.md, "The wrapped command echo").
 * `parseAgentEvent` applies it to every event it reads, with its `options`,
 * so a stored echo is checked against the stored limits.
 */
export function convertLegacyAgentEvent(
  value: JsonValue,
  options: EventParseOptions = {},
): JsonObject | undefined {
  if (!isJsonObject(value)) return undefined;
  const payload = value.payload;
  if (!isJsonObject(payload) || String(payload.type) !== payload.type)
    return undefined;
  const envelope = parseCanonicalAgentEvent({
    ...value,
    payload: { type: "notice", kind: "validation", level: "info", message: "" },
  });
  if (envelope === undefined) return undefined;
  if (["prompt", "steer", "cancel", "respond"].includes(payload.type)) {
    if (
      parseCommandPayload(payload) === undefined ||
      String(value.commandId) !== value.commandId ||
      value.commandId.length === 0 ||
      envelope.sequence === undefined ||
      envelope.sequence <= 0
    )
      return undefined;
    return { ...value, payload: { type: "echoCommand", command: payload } };
  }
  if (
    (payload.type === "echoCommand" || payload.type === "checkpoint") &&
    parseCanonicalAgentEvent(value, options) === undefined
  )
    return undefined;
  return value;
}
