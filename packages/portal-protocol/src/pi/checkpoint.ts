// Portal checkpoints for a Pi agent. At the start of a turn the agent can
// ask for one (`checkpoint` in createPiAgentServer): it is captured at the
// previous turn's end, where the agent's own state still matches, with the
// agent's summary and its own state (`harness`) in the SDK's data format. A
// session rebuilt later starts from the newest checkpoint instead of the
// whole log, and a host can resume it with only the events after it (a cut
// seed): the SDK turns cut seeds on when the server has no restore hook.

import {
  type AgentEvent,
  type CustomCommand,
  encodeCheckpointData,
  type JsonValue,
  OPENING_TURN_ID,
  parseJsonText,
  type TurnOutputContext,
} from "@portal-protocol/core/v1";
import { isJsonObject } from "./json.ts";

/** The newest checkpoint of a log, as a rebuild uses it. */
export type RestoredCheckpoint = {
  throughSequence: number;
  summary: string;
  /** The agent's own state at the checkpoint, as it gave it. */
  harness: JsonValue | undefined;
  /** The scene installed at the checkpoint. */
  sceneId: string | undefined;
};

/** What the agent puts in a checkpoint. */
export type CheckpointWrite = {
  /** What a model reads in place of the turns the checkpoint covers. */
  summary: string;
  /** The agent's own state now, which equals its state at the previous
   * turn's end: read back as `RestoredCheckpoint.harness`. */
  harness?: JsonValue;
  /** Cover only the turns that ended before this turn started, not all
   * that ended before the current one: for a summary of an earlier part of
   * the conversation. Nothing is written when the turn is not in the log. */
  beforeTurn?: string;
};

/** The newest checkpoint in `history`, if any. */
export function newestCheckpoint(
  history: readonly AgentEvent[],
): RestoredCheckpoint | undefined {
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const payload = history[index]?.payload;
    if (payload?.type !== "checkpoint") continue;
    const data = parseJsonText(payload.data ?? "");
    const record = isJsonObject(data) ? data : {};
    const engine = isJsonObject(record.engine) ? record.engine : {};
    const sceneId = engine.currentSceneId;
    return {
      throughSequence: payload.throughSequence,
      summary: payload.summary,
      harness: record.harness,
      sceneId: String(sceneId) === sceneId ? sceneId : undefined,
    };
  }
  return undefined;
}

/** The events a checkpoint does not cover: the ones after its boundary,
 * without checkpoint records. */
export function afterCheckpoint(
  history: readonly AgentEvent[],
  checkpoint: RestoredCheckpoint | undefined,
): AgentEvent[] {
  if (!checkpoint) return [...history];
  return history.filter(
    (event) =>
      (event.sequence ?? 0) > checkpoint.throughSequence &&
      event.payload.type !== "checkpoint",
  );
}

/** How many turns that ran the model ended since the newest checkpoint.
 * The opening turn and scene input the agent handled itself (`ownInput`)
 * are not counted: they are not conversation. */
export function turnsSinceCheckpoint(
  history: readonly AgentEvent[],
  ownInput: (input: CustomCommand) => boolean = () => false,
): number {
  const through = newestCheckpoint(history)?.throughSequence ?? 0;
  const skipped = new Set<string>([OPENING_TURN_ID]);
  for (const event of history) {
    const payload = event.payload;
    if (
      payload.type === "echoCommand" &&
      payload.command.type === "custom" &&
      ownInput(payload.command)
    )
      skipped.add(payload.command.turnId);
  }
  return history.filter(
    (event) =>
      event.payload.type === "turnEnd" &&
      (event.sequence ?? 0) > through &&
      !skipped.has(event.payload.turnId),
  ).length;
}

/**
 * Appends a checkpoint through the last turn that ended before this one.
 * Returns false when there is no such turn, or it is the boundary of the
 * newest checkpoint already.
 */
export function writeCheckpoint(
  ctx: TurnOutputContext,
  write: CheckpointWrite,
): boolean {
  let until = Number.POSITIVE_INFINITY;
  if (write.beforeTurn !== undefined) {
    const started = ctx.history.find(
      (event) =>
        event.payload.type === "turnStart" &&
        event.payload.turnId === write.beforeTurn,
    )?.sequence;
    if (started === undefined) return false;
    until = started;
  }
  const boundary = [...ctx.history]
    .reverse()
    .find(
      (event) =>
        event.payload.type === "turnEnd" &&
        event.sequence !== undefined &&
        event.sequence < until,
    )?.sequence;
  if (boundary === undefined) return false;
  if ((newestCheckpoint(ctx.history)?.throughSequence ?? 0) >= boundary)
    return false;
  const capture = ctx.captureCheckpoint(boundary);
  ctx.appendCheckpoint(capture, {
    checkpointId: `checkpoint-${boundary}`,
    summary: write.summary,
    data: encodeCheckpointData(capture, write.harness),
  });
  return true;
}
