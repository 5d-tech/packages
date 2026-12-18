// The open blocks of a session (Portal.md, "Blocks").
//
// A block is a wait for something outside the conversation. The log is the
// record: the open blocks are the `blocked` events with no `unblocked`
// event, and every `blocked` event uses up its `blockId` for the session's
// lifetime. The server folds each durable event it writes or adopts into a
// `BlockState`, and a checkpoint carries the blocks open at its boundary
// (`openBlocks`), so a cut seed that leaves the covered prefix out still
// knows them.
//
// `approvalBlockPayload` reads the payload of a block of kind `approval`,
// with its card when the card is well-formed. The shared vectors in
// portal/specs/block-vectors.json pin it.
//
// Adoption is lenient on purpose: an adopted log is the caller's claim, so
// an `unblocked` event that names no open block removes nothing, and a
// repeated `blocked` ID opens the block again. Only live writes are strict.

import type {
  ApprovalBlockPayload,
  ApprovalCard,
  EventPayload,
  JsonObject,
  JsonValue,
} from "./types.ts";
import { isJsonObject, isJsonString } from "./wire.ts";

/** The block kind of a decision on the host (Portal.md, "Blocks"). */
export const APPROVAL_BLOCK_KIND = "approval";

/** One open block, as the server keeps it and a checkpoint stores it: the
 * fields of its `blocked` event and, for a blocked call, the call's
 * `toolName`, so an `unblocked` event can repeat them. */
export interface OpenBlock {
  blockId: string;
  kind: string;
  turnId?: string;
  toolCallId?: string;
  toolName?: string;
  payload?: JsonObject;
}

/** What a session knows of its blocks. */
export interface BlockState {
  /** The open blocks, by `blockId`, in the order they opened. */
  open: Map<string, OpenBlock>;
  /** Every `blockId` this server saw in the session, open or closed. */
  used: Set<string>;
}

/** The block state of a session that starts from `base`: the blocks a
 * checkpoint recorded for a cut seed, or none. */
export function emptyBlockState(base: readonly OpenBlock[] = []): BlockState {
  const state: BlockState = { open: new Map(), used: new Set() };
  for (const block of base) {
    state.open.set(block.blockId, structuredClone(block));
    state.used.add(block.blockId);
  }
  return state;
}

/** Folds the block events of a log into a state that starts from `base`. */
export function blockStateIn(
  events: readonly { payload: EventPayload }[],
  base: readonly OpenBlock[] = [],
): BlockState {
  const state = emptyBlockState(base);
  for (const event of events) applyBlockEvent(state, event.payload);
  return state;
}

/** Applies one durable event to the state: a `blocked` event opens a block,
 * and an `unblocked` event closes it. Every other event changes nothing. */
export function applyBlockEvent(
  state: BlockState,
  payload: EventPayload,
): void {
  switch (payload.type) {
    case "blocked": {
      const block: OpenBlock = {
        blockId: payload.blockId,
        kind: payload.kind,
      };
      if (payload.turnId !== undefined) block.turnId = payload.turnId;
      if (payload.toolCallId !== undefined)
        block.toolCallId = payload.toolCallId;
      if (payload.toolName !== undefined) block.toolName = payload.toolName;
      if (payload.payload !== undefined)
        block.payload = structuredClone(payload.payload);
      state.open.set(block.blockId, block);
      state.used.add(block.blockId);
      return;
    }
    case "unblocked":
      state.open.delete(payload.blockId);
      return;
    default:
      return;
  }
}

/**
 * The approval that a `blocked` event names: its payload when the block is
 * of kind `approval` and the payload has a non-empty `approvalId` (and a
 * string `url`, when present). The card is kept only when it is an object
 * with a non-empty string `title` and, when present, a string `text`; a
 * malformed card is dropped and the rest is read as if it had none. Other
 * payload members are not part of the result. Undefined when the event does
 * not name an approval.
 *
 * The card is the agent's claim: see `ApprovalBlockPayload.card`.
 */
export function approvalBlockPayload(
  payload: EventPayload,
): ApprovalBlockPayload | undefined {
  if (payload.type !== "blocked" || payload.kind !== APPROVAL_BLOCK_KIND)
    return undefined;
  const body = payload.payload;
  if (body === undefined) return undefined;
  const { approvalId, url } = body;
  if (!isJsonString(approvalId) || approvalId === "") return undefined;
  if (url !== undefined && !isJsonString(url)) return undefined;
  const approval: ApprovalBlockPayload = { approvalId };
  if (url !== undefined) approval.url = url;
  const card = approvalCard(body.card);
  if (card !== undefined) approval.card = card;
  return approval;
}

/** A well-formed approval card, copied, or undefined. */
function approvalCard(value: JsonValue | undefined): ApprovalCard | undefined {
  if (!isJsonObject(value)) return undefined;
  const { title, text } = value;
  if (!isJsonString(title) || title === "") return undefined;
  if (text !== undefined && !isJsonString(text)) return undefined;
  return { ...structuredClone(value), title };
}
