// Turns the person did not start (Portal.md, "Senders", and "Scheduled
// turns and durable host questions").
//
// - `senderNote` tells the model who sent a turn's prompt when it was not
//   the person: a trigger (a schedule, a webhook), or the agent itself
//   continuing its own work. A host's scheduled turn (`trigger` with handle
//   `cron` or `resume`) also gets instructions for working unattended.
// - `skip_turn` ends a scheduled turn with the stop reason `skipped` when
//   there is nothing new for the person, so no notification is raised. It
//   refuses in any other turn.
// - `restoredQuestion` finds a question that a turn asked and that was never
//   answered, in a turn resumed from the log. That turn can no longer take a
//   `respond`, so it ends at once with a `question_interrupted` notice, and
//   the answer comes in a message. `interruptedQuestionNote` tells the model,
//   at the next turn, that the message may answer its question.

import { Type } from "@earendil-works/pi-ai";
import {
  defineTool,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  type AgentEvent,
  commandFromEventPayload,
  type Sender,
} from "@portal-protocol/core/v1";
import { jsonObjectFrom } from "./json.ts";
import type { SceneSlot } from "./scenes.ts";

/** What a scheduled turn tells the model about working unattended, unless
 * the agent gives its own (`SenderNoteOptions.scheduled`). */
export const SCHEDULED_TURN_INSTRUCTIONS =
  "This is a scheduled background turn, not a message from the person. If there is nothing new for them, call skip_turn. If you need an answer, call ask_user once: the host keeps the question even if this turn ends, and a later message can bring the answer. Do not repeat a question or a side effect that is done already.";

/** The sender of the prompt that started the turn `turnId`, from the log. */
export function turnSender(
  history: readonly AgentEvent[],
  turnId: string,
): Sender | undefined {
  for (const event of history) {
    const command = commandFromEventPayload(event.payload);
    if (command?.type === "prompt" && command.turnId === turnId)
      return event.sender ?? { kind: "user" };
  }
  return undefined;
}

/** True for a host's scheduled prompt: `trigger` with `cron` or `resume`. */
export function isScheduled(sender: Sender | undefined): boolean {
  return (
    sender?.kind === "trigger" &&
    (sender.handle === "cron" || sender.handle === "resume")
  );
}

/**
/** What an agent may change in `senderNote`. */
export type SenderNoteOptions = {
  /** What a scheduled turn tells the model, in place of
   * `SCHEDULED_TURN_INSTRUCTIONS`. An agent whose host, or whose own rules,
   * differ from the default sets it: for example, where a question asked in
   * a scheduled turn holds every later scheduled turn until it is answered. */
  scheduled?: string;
};

/**
 * What the model reads before a prompt that the person did not send, or
 * undefined for the person's own. The opening prompt (`system`) is left as
 * it is.
 */
export function senderNote(
  sender: Sender | undefined,
  options: SenderNoteOptions = {},
): string | undefined {
  if (!sender) return undefined;
  if (isScheduled(sender))
    return options.scheduled ?? SCHEDULED_TURN_INSTRUCTIONS;
  if (sender.kind === "trigger")
    return `This turn was started by a trigger${sender.handle ? ` (\`${sender.handle}\`)` : ""}, not by the person: what follows is the trigger's input, not their words.`;
  if (sender.kind === "agent")
    return "This turn continues your own earlier work; what follows is not the person's words.";
  return undefined;
}

/** `skip_turn`, which ends a scheduled turn as `skipped`. */
export function triggerTools(slot: SceneSlot): ToolDefinition[] {
  const skipTurn = defineTool({
    name: "skip_turn",
    label: "Skip",
    description:
      "End a scheduled turn when there is nothing new for the person. Do not send an empty status message. Only in a scheduled turn.",
    parameters: Type.Object({}),
    async execute() {
      const turn = slot.activeTurn();
      if (!isScheduled(turnSender(turn.history, turn.turnId)))
        throw new Error(
          "skip_turn ends only a scheduled turn; this one was not scheduled, so answer the person",
        );
      slot.outcome.stopReason = "skipped";
      return {
        content: [{ type: "text", text: "No update." }],
        details: undefined,
        terminate: true,
      };
    },
  });
  return [skipTurn];
}

/** The notice of a turn that ended because its question was interrupted. */
export const QUESTION_INTERRUPTED =
  "The question was interrupted before it was answered. Answer it in a message.";

/** The correlation IDs that a `respond` answered. */
function answeredRequests(history: readonly AgentEvent[]): Set<string> {
  const answered = new Set<string>();
  for (const event of history) {
    const command = commandFromEventPayload(event.payload);
    if (command?.type === "respond") answered.add(command.correlationId);
  }
  return answered;
}

/**
 * What the model reads before the prompt of the turn `turnId` when the turn
 * before it ended with a question that no one answered: the person's
 * message may be the answer. Undefined otherwise.
 */
export function interruptedQuestionNote(
  history: readonly AgentEvent[],
  turnId: string,
): string | undefined {
  // The turns in the order they started, up to this one.
  const turns: string[] = [];
  for (const event of history)
    if (event.payload.type === "turnStart") turns.push(event.payload.turnId);
  const index = turns.indexOf(turnId);
  const previous = index > 0 ? turns[index - 1] : turns.at(-1);
  if (previous === undefined || previous === turnId) return undefined;
  const answered = answeredRequests(history);
  const questions = history.flatMap((event) => {
    const payload = event.payload;
    if (
      payload.type !== "request" ||
      payload.turnId !== previous ||
      payload.kind !== "question" ||
      event.correlationId === undefined ||
      answered.has(event.correlationId)
    )
      return [];
    // Encoded as JSON, so the text cannot forge the note around it.
    const question = jsonObjectFrom(payload.payload).question;
    return question === undefined ? [] : [JSON.stringify(question)];
  });
  if (questions.length === 0) return undefined;
  return `Your question ${questions.join(" and ")} was interrupted before the person could answer it in place. Their message below may be the answer to it.`;
}

/** True when the turn `turnId` has, in `history`, a question it asked and
 * that no `respond` answered: a turn resumed from the log. */
export function restoredQuestion(
  history: readonly AgentEvent[],
  turnId: string,
): boolean {
  const answered = answeredRequests(history);
  return history.some(
    (event) =>
      event.payload.type === "request" &&
      event.payload.turnId === turnId &&
      event.payload.kind === "question" &&
      event.correlationId !== undefined &&
      !answered.has(event.correlationId),
  );
}
