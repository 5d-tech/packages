// Local SDK restoration state; this structure is not part of the Portal wire contract.
//
// The state does not list the commands and IDs that a checkpoint covers. It
// keeps the ID floor (the highest UUIDv7 timestamp the checkpoint covers, see
// ids.ts), the current scene, the scene rejections whose callbacks had not
// finished, and every session file version that a later reference can
// resolve to (Portal.md, "Cut seeds" and "Resolution": an engine that holds
// only a cut seed resolves file references against them). A restored engine refuses a first receipt of any ID at or
// below the floor, so a covered ID cannot be used again. Without files, the
// state has a constant size.
import { applyBlockEvent, emptyBlockState, type OpenBlock } from "./blocks.ts";
import { commandDigest, commandFromEventPayload } from "./checkpoint.ts";
import {
  compareFilePaths,
  isSha256Hex,
  referableFileVersions,
  validFilePath,
} from "./files.ts";
import { raiseIdFloor } from "./ids.ts";
import type {
  AgentEvent,
  CheckpointEvent,
  CommandAck,
  CommandPayload,
  EventPayload,
  FileListEntry,
  JsonObject,
  JsonValue,
  SceneRejectedReason,
} from "./types.ts";
import { parseCommandAck, parseJsonText } from "./wire.ts";

/** One accepted command, as checkpoint state written before the ID floor held it. */
export interface LegacyCheckpointCommand {
  commandId: string;
  digest: string;
  ack: CommandAck;
}

/** A covered `sceneRejected` whose callback had not finished. It carries the
 * command's fields, so a restore from a seed that leaves out the covered
 * prefix can still deliver it. */
export interface PendingRejection {
  commandId: string;
  sceneId: string;
  reason: SceneRejectedReason;
}

/** State needed by this engine at a completed, settled turn boundary. */
export interface EngineCheckpointState {
  /** The highest ID timestamp (Unix ms) the checkpoint covers; 0 when none. */
  idFloor: number;
  /** The installation that was current at the boundary, if any. */
  currentSceneId?: string;
  /** Covered `sceneRejected` commands whose callbacks had not finished, so a
   * restore delivers them again. Normally empty. */
  pendingRejections: PendingRejection[];
  /** Every session file version that a later reference can resolve to at
   * the boundary (Portal.md, "Resolution"): for each path with a current
   * file, one entry per `sha256` announced since the path's last removal,
   * with the facts of the last `fileAdded` that announced it. In path order,
   * then sequence order, so a path's last entry is its current version. In
   * the shape of a file list entry. Absent when the session has none. */
  files?: FileListEntry[];
  /** The blocks open at the boundary (Portal.md, "Blocks"), so a cut seed
   * still knows them. Absent when none is open. */
  openBlocks?: OpenBlock[];
  /** Pre-floor state: every covered command. Accepted on restore so old
   * checkpoints still resume; a new capture never writes it. */
  commands?: LegacyCheckpointCommand[];
  /** Pre-floor state: every covered turn ID. Same rule as `commands`. */
  usedTurnIds?: string[];
}

/** The pre-floor state shape. A restore hook may still return it, so a
 * harness written before the ID floor keeps working. */
export interface LegacyEngineCheckpointState {
  commands: LegacyCheckpointCommand[];
  usedTurnIds: string[];
}

/** The state of a session with no checkpoint. */
export function emptyEngineCheckpointState(): EngineCheckpointState {
  return { idFloor: 0, pendingRejections: [] };
}

/** Captured state must be serialized before asynchronous summarization starts. */
export interface CheckpointCapture {
  readonly throughSequence: number;
  readonly sourceDigest: string;
  /** Digest of the latest full checkpoint event, including one appended after this cut. */
  readonly previousCheckpointDigest?: string;
  readonly engineState: EngineCheckpointState;
}

/** Session identity supplied to the harness before it accepts opaque state reuse. */
export interface RestoreCheckpointContext {
  sourceSessionId: string;
  targetSessionId: string;
  isFork: boolean;
  throughSequence: number;
  /**
   * Every event at or before `throughSequence` (empty for a cut seed). This
   * is NOT what `sourceDigest` hashes for a checkpoint that records one:
   * that digest covers only the window after the previous checkpoint's
   * boundary. To recompute it, use `checkpointSourceDigest(sourceEvents,
   * throughSequence)`, never a hash of the whole list.
   */
  readonly sourceEvents: readonly AgentEvent[];
  /**
   * The binding of what the checkpoint covers: for a checkpoint with
   * `sourceDigest`, its recorded value (this SDK's window digest; see the
   * package README, "Checkpoint restoration"); for an
   * older one, the digest of the whole covered prefix.
   */
  readonly sourceDigest: string;
}

/** A candidate summary and optional state bound to a previously captured boundary. */
export type CheckpointCandidate = Pick<
  CheckpointEvent,
  "checkpointId" | "summary" | "data"
>;

/**
 * Decodes harness-provided engine state with bounds and identity validation.
 * Accepts the current form (`idFloor`, `pendingRejections`, optional
 * `currentSceneId`) and the pre-floor form (`commands`, `usedTurnIds`). A
 * pre-floor state restores with a floor raised to its own time-ordered IDs.
 */
export function parseEngineCheckpointState(
  value: JsonValue,
  throughSequence: number,
): EngineCheckpointState | undefined {
  if (!isObject(value)) return undefined;
  if (value.idFloor !== undefined)
    return parseFloorState(value, throughSequence);
  const commands = parseCheckpointCommands(
    value.commands ?? null,
    throughSequence,
  );
  const usedTurnIds = parseUsedTurnIds(value.usedTurnIds ?? null);
  if (commands === undefined || usedTurnIds === undefined) return undefined;
  let idFloor = commands.length + usedTurnIds.length > 0 ? 1 : 0;
  for (const entry of commands)
    idFloor = raiseIdFloor(idFloor, entry.commandId);
  for (const id of usedTurnIds) idFloor = raiseIdFloor(idFloor, id);
  return { idFloor, pendingRejections: [], commands, usedTurnIds };
}

/** Decodes the floor form, refusing any field it does not know. */
function parseFloorState(
  value: JsonObject,
  throughSequence: number,
): EngineCheckpointState | undefined {
  const known = new Set([
    "idFloor",
    "currentSceneId",
    "pendingRejections",
    "files",
    "openBlocks",
  ]);
  if (Object.keys(value).some((key) => !known.has(key))) return undefined;
  const { idFloor, currentSceneId } = value;
  if (
    Number(idFloor) !== idFloor ||
    !Number.isSafeInteger(idFloor) ||
    Number(idFloor) < 0
  )
    return undefined;
  if (
    currentSceneId !== undefined &&
    (!isString(currentSceneId) || currentSceneId === "")
  )
    return undefined;
  const pendingRejections = parsePendingRejections(
    value.pendingRejections ?? null,
  );
  if (pendingRejections === undefined) return undefined;
  const files =
    value.files === undefined
      ? undefined
      : parseCheckpointFiles(value.files, throughSequence);
  if (value.files !== undefined && files === undefined) return undefined;
  const openBlocks =
    value.openBlocks === undefined
      ? undefined
      : parseOpenBlocks(value.openBlocks);
  if (value.openBlocks !== undefined && openBlocks === undefined)
    return undefined;
  const state: EngineCheckpointState = {
    idFloor: Number(idFloor),
    pendingRejections,
  };
  if (currentSceneId !== undefined)
    state.currentSceneId = String(currentSceneId);
  if (files !== undefined && files.length > 0) state.files = files;
  if (openBlocks !== undefined && openBlocks.length > 0)
    state.openBlocks = openBlocks;
  return state;
}

/** Decodes the referable file versions: valid versions, each announced at
 * or before the boundary, no `sha256` twice for a path, and no two entries of
 * a path at one sequence. Returns them in path order, then sequence order. A
 * state from before this rule, with one entry per path, decodes unchanged. */
function parseCheckpointFiles(
  value: JsonValue,
  throughSequence: number,
): FileListEntry[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const files: FileListEntry[] = [];
  const keys = new Set<string>();
  for (const entry of value) {
    const file = parseCheckpointFile(entry, throughSequence);
    if (file === undefined) return undefined;
    const version = `${file.path}\u0000${file.sha256}`;
    const position = `${file.path}\u0000#${file.sequence}`;
    if (keys.has(version) || keys.has(position)) return undefined;
    keys.add(version);
    keys.add(position);
    files.push(file);
  }
  return files.sort(
    (left, right) =>
      compareFilePaths(left.path, right.path) || left.sequence - right.sequence,
  );
}

/** Decodes one file version of checkpoint state. */
function parseCheckpointFile(
  value: JsonValue,
  throughSequence: number,
): FileListEntry | undefined {
  if (!isObject(value)) return undefined;
  const { path, sha256, size, mimeType, sequence, sender, createdAt } = value;
  const known = new Set([
    "path",
    "sha256",
    "size",
    "mimeType",
    "sequence",
    "sender",
    "createdAt",
  ]);
  if (Object.keys(value).some((key) => !known.has(key))) return undefined;
  if (!isString(path) || !validFilePath(path)) return undefined;
  if (!isString(sha256) || !isSha256Hex(sha256)) return undefined;
  if (!isString(mimeType) || !isCount(size) || !isCount(sequence))
    return undefined;
  if (sequence === 0 || sequence > throughSequence) return undefined;
  const file: FileListEntry = {
    path,
    sha256,
    size,
    mimeType,
    sender: { kind: "agent" },
    sequence,
  };
  if (createdAt !== undefined) {
    if (!isString(createdAt)) return undefined;
    file.createdAt = createdAt;
  }
  if (sender === undefined) return file;
  if (!isObject(sender) || !isString(sender.kind)) return undefined;
  file.sender = isString(sender.handle)
    ? { kind: sender.kind, handle: sender.handle }
    : { kind: sender.kind };
  return file;
}

/** Narrows a non-negative safe integer at the restoration boundary. */
function isCount(value: JsonValue | undefined): value is number {
  return (
    Number(value) === value && Number.isSafeInteger(value) && Number(value) >= 0
  );
}

/** Decodes one acknowledgement without accepting an identity or coverage mismatch. */
function parseCheckpointCommand(
  value: JsonValue,
  throughSequence: number,
): LegacyCheckpointCommand | undefined {
  if (!isObject(value)) return undefined;
  const { commandId, digest } = value;
  if (!isString(commandId) || !commandId || !isString(digest)) return undefined;
  if (!/^sha256:[0-9a-f]{64}$/.test(digest)) return undefined;
  const ack = parseCommandAck(value.ack ?? null);
  if (ack === undefined || ack.commandId !== commandId) return undefined;
  if (ack.sequence <= 0 || ack.sequence > throughSequence) return undefined;
  return { commandId, digest, ack };
}

/** Rejects duplicate command identities while preserving acknowledgement order. */
function parseCheckpointCommands(
  value: JsonValue,
  throughSequence: number,
): LegacyCheckpointCommand[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const commands: LegacyCheckpointCommand[] = [];
  const ids = new Set<string>();
  for (const entry of value) {
    const command = parseCheckpointCommand(entry, throughSequence);
    if (command === undefined || ids.has(command.commandId)) return undefined;
    ids.add(command.commandId);
    commands.push(command);
  }
  return commands;
}

/** Decodes pending rejections with unique command IDs and known reasons. */
function parsePendingRejections(
  value: JsonValue,
): PendingRejection[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const pending: PendingRejection[] = [];
  const ids = new Set<string>();
  for (const entry of value) {
    if (!isObject(entry) || Object.keys(entry).length !== 3) return undefined;
    const { commandId, sceneId, reason } = entry;
    if (!isString(commandId) || commandId === "" || ids.has(commandId))
      return undefined;
    if (!isString(sceneId) || sceneId === "") return undefined;
    if (reason !== "user-declined" && reason !== "bundle-unsupported")
      return undefined;
    ids.add(commandId);
    pending.push({ commandId, sceneId, reason });
  }
  return pending;
}

/** Decodes a set of unique, non-empty identifiers. */
function parseUsedTurnIds(value: JsonValue): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const ids = new Set<string>();
  for (const id of value) {
    if (String(id) !== id || id === "" || ids.has(String(id))) return undefined;
    ids.add(String(id));
  }
  return [...ids];
}

/** Work that must settle before a source prefix can become a checkpoint. */
interface OpenCheckpointWork {
  turns: Set<string>;
  requests: Set<string>;
  tools: Set<string>;
  messages: Set<string>;
}

/**
 * Captures a settled prefix. `events` are the events after `baseline`'s
 * boundary, up to and including the new boundary. The floor rises to every
 * command, turn, and scene ID in them. `isPending` says which accepted
 * rejections still have an unfinished callback: those in `events`, and those
 * the baseline already carried, become `pendingRejections`. Unanswered
 * requests prevent retirement even after turnEnd.
 */
export function captureEngineCheckpointState(
  events: readonly AgentEvent[],
  baseline: EngineCheckpointState = emptyEngineCheckpointState(),
  isPending: (commandId: string) => boolean = () => false,
): EngineCheckpointState {
  const pendingRejections = new Map<string, PendingRejection>();
  for (const entry of baseline.pendingRejections)
    if (isPending(entry.commandId))
      pendingRejections.set(entry.commandId, entry);
  let idFloor = legacyBaselineFloor(baseline);
  let currentSceneId = baseline.currentSceneId;
  const blocks = emptyBlockState(baseline.openBlocks);
  const work: OpenCheckpointWork = {
    turns: new Set(),
    requests: new Set(),
    tools: new Set(),
    messages: new Set(),
  };
  for (const event of events) {
    const command = commandFromEventPayload(event.payload);
    if (command?.type === "custom") work.turns.add(command.turnId);
    const payload = command ?? event.payload;
    idFloor = eventFloor(idFloor, event, command, payload);
    const rejection = pendingRejectionOf(event, payload, isPending);
    if (rejection !== undefined)
      pendingRejections.set(rejection.commandId, rejection);
    currentSceneId = sceneAfter(currentSceneId, payload);
    applyBlockEvent(blocks, event.payload);
    updateOpenWork(work, payload, event.correlationId);
  }
  assertSettledBoundary(work, events);
  const state: EngineCheckpointState = {
    idFloor,
    pendingRejections: [...pendingRejections.values()],
  };
  if (currentSceneId !== undefined) state.currentSceneId = currentSceneId;
  const files = referableFileVersions(events, baseline.files).map(
    checkpointFile,
  );
  if (files.length > 0) state.files = files;
  if (blocks.open.size > 0) state.openBlocks = [...blocks.open.values()];
  return state;
}

/** One file version as checkpoint state keeps it: the known fields only,
 * so an extension field of an event's sender stays out of the state. */
function checkpointFile(version: FileListEntry): FileListEntry {
  const file: FileListEntry = {
    path: version.path,
    sha256: version.sha256,
    size: version.size,
    mimeType: version.mimeType,
    sender:
      version.sender.handle === undefined
        ? { kind: version.sender.kind }
        : { kind: version.sender.kind, handle: version.sender.handle },
    sequence: version.sequence,
  };
  if (version.createdAt !== undefined) file.createdAt = version.createdAt;
  return file;
}

/**
 * The floor a baseline gives: its own floor, raised to every ID a legacy
 * baseline still lists. A legacy baseline that lists any ID needs a floor
 * above 0, so that an untimestamped ID counts as below it (ids.ts).
 */
function legacyBaselineFloor(baseline: EngineCheckpointState): number {
  const ids = [
    ...(baseline.commands ?? []).map((entry) => entry.commandId),
    ...(baseline.usedTurnIds ?? []),
  ];
  let idFloor =
    ids.length > 0 ? Math.max(baseline.idFloor, 1) : baseline.idFloor;
  for (const id of ids) idFloor = raiseIdFloor(idFloor, id);
  return idFloor;
}

/**
 * Raises the floor to the command, turn, and scene IDs of one covered event.
 * A covered ID with no timestamp still needs a floor above 0, so that an
 * untimestamped ID counts as below it (ids.ts).
 */
function eventFloor(
  idFloor: number,
  event: AgentEvent,
  command: CommandPayload | undefined,
  payload: CommandPayload | EventPayload,
): number {
  let floor = idFloor;
  if (command !== undefined || payload.type === "setScene")
    floor = Math.max(floor, 1);
  if ("turnId" in payload) floor = raiseIdFloor(floor, payload.turnId);
  if (command !== undefined) floor = raiseIdFloor(floor, event.commandId);
  if (payload.type === "setScene") floor = raiseIdFloor(floor, payload.sceneId);
  return floor;
}

/** The pending rejection one event records: an accepted, unfinished decline. */
function pendingRejectionOf(
  event: AgentEvent,
  payload: CommandPayload | EventPayload,
  isPending: (commandId: string) => boolean,
): PendingRejection | undefined {
  if (payload.type !== "sceneRejected" || event.commandId === undefined)
    return undefined;
  if (!isPending(event.commandId)) return undefined;
  return {
    commandId: event.commandId,
    sceneId: payload.sceneId,
    reason: payload.reason,
  };
}

/** The current scene after one event: installed, removed, or unchanged. */
function sceneAfter(
  currentSceneId: string | undefined,
  payload: CommandPayload | EventPayload,
): string | undefined {
  if (payload.type === "setScene") return payload.sceneId;
  if (payload.type === "removeScene" && payload.sceneId === currentSceneId)
    return undefined;
  return currentSceneId;
}

/** Refuses a prefix with open work, or one that does not end with turnEnd. */
function assertSettledBoundary(
  work: OpenCheckpointWork,
  events: readonly AgentEvent[],
): void {
  const hasOpenWork = Object.values(work).some((ids) => ids.size > 0);
  if (hasOpenWork || events.at(-1)?.payload.type !== "turnEnd")
    throw new Error("checkpoint requires a settled completed-turn boundary");
}

/** Records the accepted command identity from its durable echo. */
export function legacyCommandOf(
  event: AgentEvent,
): LegacyCheckpointCommand | undefined {
  const command = commandFromEventPayload(event.payload);
  if (
    command === undefined ||
    event.commandId === undefined ||
    event.sequence === undefined
  )
    return undefined;
  return {
    commandId: event.commandId,
    digest: commandDigest(command),
    ack: { commandId: event.commandId, sequence: event.sequence },
  };
}

/** Applies event lifecycle transitions to the outstanding work sets. */
function updateOpenWork(
  work: OpenCheckpointWork,
  payload: CommandPayload | EventPayload,
  correlationId: string | undefined,
): void {
  switch (payload.type) {
    case "prompt":
    case "turnStart":
      work.turns.add(payload.turnId);
      break;
    case "turnEnd":
      work.turns.delete(payload.turnId);
      break;
    case "request":
      if (correlationId !== undefined) work.requests.add(correlationId);
      break;
    case "respond":
      work.requests.delete(payload.correlationId);
      break;
    case "messageStart":
      work.messages.add(payload.messageId);
      break;
    case "messageEnd":
      work.messages.delete(payload.messageId);
      break;
    case "toolCall":
      if (["completed", "failed", "cancelled"].includes(payload.status))
        work.tools.delete(payload.toolCallId);
      else work.tools.add(payload.toolCallId);
      break;
    case "blocked":
      // A blocked call is settled work: its turn may end, and its block
      // lives on in `openBlocks`.
      if (payload.toolCallId !== undefined)
        work.tools.delete(payload.toolCallId);
      break;
  }
}

/** Decodes a checkpoint's `openBlocks`: objects with a non-empty `blockId`
 * (no two alike), a `kind`, optional string `turnId`, `toolCallId` and
 * `toolName`, and an optional object `payload`; no other field. Undefined
 * when any entry breaks a rule. */
function parseOpenBlocks(value: JsonValue): OpenBlock[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const known = new Set([
    "blockId",
    "kind",
    "turnId",
    "toolCallId",
    "toolName",
    "payload",
  ]);
  const seen = new Set<string>();
  const blocks: OpenBlock[] = [];
  for (const entry of value) {
    if (!isObject(entry)) return undefined;
    if (Object.keys(entry).some((key) => !known.has(key))) return undefined;
    const { blockId, kind, turnId, toolCallId, toolName, payload } = entry;
    if (!isString(blockId) || blockId === "" || seen.has(blockId))
      return undefined;
    if (!isString(kind)) return undefined;
    for (const field of [turnId, toolCallId, toolName])
      if (field !== undefined && !isString(field)) return undefined;
    if (payload !== undefined && !isObject(payload)) return undefined;
    seen.add(blockId);
    const block: OpenBlock = { blockId, kind };
    if (isString(turnId)) block.turnId = turnId;
    if (isString(toolCallId)) block.toolCallId = toolCallId;
    if (isString(toolName)) block.toolName = toolName;
    if (payload !== undefined && isObject(payload))
      block.payload = structuredClone(payload);
    blocks.push(block);
  }
  return blocks;
}

/** Narrows JSON objects at the restoration boundary. */
function isObject(value: JsonValue): value is JsonObject {
  return (
    value !== null &&
    !Array.isArray(value) &&
    Object.prototype.toString.call(value) === "[object Object]"
  );
}

/** Narrows scalar strings at the restoration boundary. */
function isString(value: JsonValue | undefined): value is string {
  return Object.prototype.toString.call(value) === "[object String]";
}

/** The name of the SDK's own checkpoint data format, written as `codec`. */
export const CHECKPOINT_CODEC = "portal.checkpoint.v1";

/** The codec name written before the protocol was renamed to Portal. Decoding
 * still accepts it, so a log captured by an earlier SDK restores. */
export const LEGACY_CHECKPOINT_CODEC = "agentrpc.checkpoint.v1";

/**
 * The SDK's checkpoint data: the engine state, bound to the source digest it
 * was captured over, plus optional harness state. With it, a harness writes
 * one call when it compacts and nothing at all to restore: an `AgentServer`
 * with no `restoreCheckpoint` hook decodes it.
 */
export interface CheckpointData {
  codec: typeof CHECKPOINT_CODEC;
  sourceDigest: string;
  engine: EngineCheckpointState;
  harness?: JsonValue;
}

/** Encodes a capture as the `data` of the checkpoint the harness appends. */
export function encodeCheckpointData(
  capture: CheckpointCapture,
  harness?: JsonValue,
): string {
  const data: CheckpointData = {
    codec: CHECKPOINT_CODEC,
    sourceDigest: capture.sourceDigest,
    engine: capture.engineState,
  };
  if (harness !== undefined) data.harness = harness;
  return JSON.stringify(data);
}

/**
 * Decodes and checks SDK checkpoint data at restore: the codec must match,
 * the recorded digest must equal the one the context carries, and a fork is
 * refused, because the default restore cannot judge whether harness state may
 * move to another session. Throws on anything else.
 */
export function decodeCheckpointData(
  checkpoint: CheckpointEvent,
  context: RestoreCheckpointContext,
): CheckpointData {
  if (context.isFork)
    throw new Error("the default checkpoint restore does not support forks");
  const value = parseJsonText(checkpoint.data ?? "");
  if (value === undefined || !isObject(value))
    throw new Error("checkpoint data is not in the SDK format");
  const known = new Set(["codec", "sourceDigest", "engine", "harness"]);
  if (
    (value.codec !== CHECKPOINT_CODEC &&
      value.codec !== LEGACY_CHECKPOINT_CODEC) ||
    Object.keys(value).some((key) => !known.has(key))
  )
    throw new Error("checkpoint data is not in the SDK format");
  if (value.sourceDigest !== context.sourceDigest)
    throw new Error("checkpoint source binding does not match");
  const engine = parseEngineCheckpointState(
    value.engine ?? null,
    checkpoint.throughSequence,
  );
  if (engine === undefined)
    throw new Error("checkpoint engine state is invalid");
  const data: CheckpointData = {
    codec: CHECKPOINT_CODEC,
    sourceDigest: context.sourceDigest,
    engine,
  };
  if (value.harness !== undefined) data.harness = value.harness;
  return data;
}
